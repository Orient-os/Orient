'use strict';

// Fixed identifiers emitted by ProjectAuditor. Raw findings, file names,
// paths, recommendations, scores and instruction contents never cross this
// projection. "Not detected" deliberately does not imply a missing file.
const OBSERVATIONS = Object.freeze({
  sourcePath: ['source-directory', 'missing-source-directory'],
  testPath: ['test-directory', 'missing-test-directory'],
  instructions: ['engineering-instructions', 'missing-agent-instructions'],
  git: ['git', 'missing-git'],
  manifest: ['manifest', 'missing-project-manifest']
});

function projectResult(result) {
  if (result?.audit?.validWorkspace !== true ||
      result.audit.modificationAllowed !== false ||
      result.audit.commandExecutionAllowed !== false ||
      !Array.isArray(result.strengths) || !Array.isArray(result.gaps)) return null;

  const summary = {};
  for (const [field, [present, absent]] of Object.entries(OBSERVATIONS)) {
    const strengthCount = result.strengths.filter(item => item?.id === present).length;
    const gapCount = result.gaps.filter(item => item?.id === absent).length;
    if (strengthCount + gapCount !== 1 ||
        result.strengths.some(item => item?.id === absent) ||
        result.gaps.some(item => item?.id === present)) return null;
    summary[field] = strengthCount === 1 ? 'detected' : 'not_detected';
  }
  return summary;
}

function projectAuditProjection(execution) {
  if (execution?.status !== 'completed' || execution.tool !== 'project.audit' ||
      execution.currentStep !== 1 || execution.plan?.intent !== 'project.audit' ||
      execution.plan.tool !== 'project.audit' || !Array.isArray(execution.plan.steps) ||
      execution.plan.steps.length !== 1 || execution.plan.steps[0]?.step !== 1 ||
      execution.plan.steps[0]?.tool !== 'project.audit' || !Array.isArray(execution.steps) ||
      execution.steps.length !== 1) return null;

  const step = execution.steps[0];
  if (step?.step !== 1 || step.tool !== 'project.audit' || step.status !== 'completed' ||
      step.planRevision !== (execution.metadata?.planRevision ?? 1)) return null;

  const summary = projectResult(step.result);
  const finalSummary = projectResult(execution.result);
  if (!summary || !finalSummary ||
      Object.keys(OBSERVATIONS).some(field => summary[field] !== finalSummary[field])) {
    return { projectAudit: true };
  }
  return { projectAudit: true, projectAuditSummary: summary };
}

module.exports = projectAuditProjection;
