'use strict';

const AppError = require('../errors/AppError');

class AgentExecutionCoordinator {
  constructor({ agentOrchestrator, agentLoop, checkpoint, planExecutionGate, maxReplans = 3, validateReplannedPlan }) {
    if (!agentOrchestrator) throw new TypeError('agentOrchestrator is required');
    if (!agentLoop) throw new TypeError('agentLoop is required');
    if (typeof checkpoint !== 'function') throw new TypeError('checkpoint is required');
    if (typeof validateReplannedPlan !== 'function') throw new TypeError('validateReplannedPlan is required');
    if (!planExecutionGate || typeof planExecutionGate.verify !== 'function') throw new TypeError('planExecutionGate is required');
    this.agentOrchestrator = agentOrchestrator;
    this.agentLoop = agentLoop;
    this.checkpoint = checkpoint;
    this.maxReplans = maxReplans;
    this.validateReplannedPlan = validateReplannedPlan;
    this.planExecutionGate = planExecutionGate;
  }

  async run({ context, plan, validation, planRevision = 1, replans = 0, previousFingerprint, approval = null, approvals = {}, requestId = context.requestId, input = context.input, tenantId, agentId = null, resumed = false, isCancellationRequested = null, cancellationReason = null, renewResumeLease = null, persistencePrincipal = null }) {
    let loopResult = null;
    let replanningDecision = null;
    let currentPlan = plan;
    let currentValidation = validation;
    let currentRevision = planRevision;
    let currentReplans = replans;
    let fingerprint = previousFingerprint;

    while (true) {
      if (!currentValidation || currentValidation.valid !== true || !Array.isArray(currentValidation.steps)) {
        context.record('plan.validation.rejected', {
          valid: currentValidation?.valid === true,
          steps: Array.isArray(currentValidation?.steps) ? currentValidation.steps.length : 0,
          planRevision: currentRevision,
          resumed
        });
        throw Object.assign(
          new Error(resumed ? 'الخطة المستعادة غير صالحة للتنفيذ' : 'الخطة غير صالحة للتنفيذ'),
          { code: resumed ? 'INVALID_RESUME_PLAN' : 'INVALID_PLAN_VALIDATION' }
        );
      }

      if (!resumed) {
        context.record('plan.generated', {
          intent: currentPlan.intent,
          confidence: currentPlan.confidence,
          planRevision: currentRevision,
          replan: currentRevision > 1
        });
        context.transitionAgentTo('validating');
        context.record('plan.validation.completed', {
          valid: currentValidation.valid,
          steps: currentValidation.steps.length,
          planRevision: currentRevision
        });
      }

      let gateResult;
      try {
        gateResult = this.planExecutionGate.verify({
          plan: currentPlan,
          validation: currentValidation,
          executionId: context.executionId,
          tenantId: context.tenantId || tenantId,
          userId: context.userId,
          workspaceId: context.workspaceId,
          agentId: currentPlan.agentId || agentId || 'ORIENT_RUNTIME',
          planRevision: currentRevision
        });
      } catch (error) {
        context.record('plan.execution_gate.rejected', {
          planRevision: currentRevision,
          resumed,
          code: error?.code || 'PLAN_GATE_REJECTED'
        });
        await this.checkpoint(context, 'update', 'plan_execution_gate_rejected:plan-' + currentRevision, persistencePrincipal);
        throw error;
      }

      currentPlan = gateResult.plan;
      currentValidation = gateResult.validation;
      if (!resumed && currentPlan.steps.length === 0) {
        if (currentRevision === 1 && currentPlan.intent === 'unknown' && !currentPlan.tool) {
          throw new AppError('No available tool can handle this task with the current settings.', 422, 'TASK_GOAL_UNSUPPORTED');
        }
        throw new AppError('The planner returned no executable steps.', 500, 'EMPTY_EXECUTION_PLAN');
      }
      context.record('plan.execution_gate.approved', {
        ...gateResult.receipt
      });
      // Persist the exact plan digest and verifier receipt before any tool can run.
      await this.checkpoint(context, 'update', 'plan_execution_gate_approved:plan-' + currentRevision, persistencePrincipal);
      context.setPlan(currentPlan);
      const lifecycle = context.getAgentLifecycle && context.getAgentLifecycle();
      if (lifecycle !== 'executing') context.transitionAgentTo('executing');
      loopResult = await this.agentLoop.run({
        plan: currentPlan,
        context,
        runtimeContext: {
          requestId,
          input,
          plan: currentPlan,
          planRevision: currentRevision,
          planSha256: gateResult.receipt.planSha256,
          planGateReceiptSha256: gateResult.receipt.receiptSha256,
          approval,
          approvals,
          tenantId,
          persistencePrincipal,
          agentId: currentPlan.agentId || agentId || 'ORIENT_RUNTIME',
          isCancellationRequested,
          cancellationReason,
          onCheckpoint: async ({ candidate = context, step, planRevision: checkpointPlanRevision, approvalConsumption, reason = resumed ? 'resume_step_completed' : 'step_completed' } = {}) => {
            if (typeof renewResumeLease === 'function') await renewResumeLease();
            candidate.metadata.planRevision = checkpointPlanRevision;
            candidate.metadata.replans = currentReplans;
            const checkpointReason = reason + ':plan-' + checkpointPlanRevision + ':step-' + step;
            return this.checkpoint(candidate, 'update', checkpointReason, persistencePrincipal, approvalConsumption);
          }
        }
      });

      if (typeof isCancellationRequested === 'function' && await isCancellationRequested()) {
        const reason = cancellationReason || 'Execution cancellation requested';
        context.requestCancellation(reason);
        throw Object.assign(new Error('Execution cancellation requested'), { code: 'EXECUTION_CANCELLATION_REQUESTED' });
      }

      if (loopResult?.status === 'failed' && context.metadata?.projectOutcome &&
          context.metadata.projectOutcome.kind !== 'verified') {
        throw require('../execution/project-outcome').projectOutcomeError(context.metadata.projectOutcome, context.executionId);
      }
      context.transitionAgentTo('observing');
      context.record('observations.collected', { count: context.observations.length, planRevision: currentRevision });
      context.transitionAgentTo('evaluating');
      replanningDecision = this.agentOrchestrator.decideReplanning({
        evaluation: loopResult.evaluation,
        replans: currentReplans,
        hasRemainingSteps: loopResult.stepsExecuted < currentPlan.steps.length,
        context
      });
      context.record('replanning.decision', { ...replanningDecision.toJSON(), planRevision: currentRevision, replans: currentReplans, ...(resumed ? { resumed: true } : {}) });

      if (replanningDecision.nextAction !== 'replan') break;
      if (currentReplans >= this.maxReplans) throw Object.assign(new Error('تم الوصول إلى الحد الأقصى لإعادة التخطيط'), { code: 'MAX_REPLANS_EXCEEDED' });

      const nextOrchestration = await this.agentOrchestrator.replan({ input, evaluation: loopResult.evaluation, previousPlan: currentPlan, context });
      if (!nextOrchestration?.plan || nextOrchestration.validation?.valid !== true) {
        throw Object.assign(new Error(resumed ? 'الخطة المستعادة لم تجتز إعادة التخطيط' : 'الخطة الجديدة لم تجتز التحقق'), { code: resumed ? 'INVALID_RESUME_REPLAN' : 'INVALID_REPLAN_VALIDATION' });
      }
      const nextPlan = nextOrchestration.plan;
      const replanValidation = this.validateReplannedPlan(nextPlan, fingerprint);
      if (!replanValidation.valid) throw Object.assign(new Error(replanValidation.reason), { code: 'INVALID_REPLAN' });

      currentReplans += 1;
      currentRevision += 1;
      context.metadata.planRevision = currentRevision;
      context.metadata.replans = currentReplans;
      if (!resumed) context.metadata.agentId = currentPlan.agentId || context.metadata.agentId || 'ORIENT_RUNTIME';
      fingerprint = replanValidation.fingerprint;
      context.record('replanning.executed', {
        replans: currentReplans,
        planRevision: currentRevision,
        previousPlanIntent: currentPlan.intent,
        nextPlanIntent: nextPlan.intent,
        ...(resumed ? { resumed: true } : {})
      });
      currentPlan = nextPlan;
      currentValidation = nextOrchestration.validation;
      context.transitionAgentTo('planning');
      resumed = false;
    }

    return { plan: currentPlan, validation: currentValidation, planRevision: currentRevision, replans: currentReplans, previousFingerprint: fingerprint, loopResult, replanningDecision };
  }
}

module.exports = AgentExecutionCoordinator;

