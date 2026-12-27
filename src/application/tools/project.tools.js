const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const WorkspaceMutationLock = require('../../infrastructure/execution/workspace-mutation-lock');
const ToolInterface = require('../../core/tools/tool.interface');
const ProjectBuilderAgent = require('../../core/agent/project-builder/project-builder-agent');
const ProjectImprovementAnalyzer = require('../../core/agent/project-builder/change-proposal/project-improvement-analyzer');
const CommandRunner = require('../../core/agent/project-builder/workspace/command-runner');
const CommandVerification = require('../../core/agent/project-builder/verification/command-verification');
const { outcomeFromReceipt, withProjectOutcome, markReceiptAmbiguity } = require('../../core/execution/project-outcome');

const MAX_PROJECT_CHANGES = 10;
const MAX_PROJECT_CHANGE_BYTES = 256 * 1024;
const MAX_PROJECT_CHANGE_SET_BYTES = 512 * 1024;
const MAX_PROJECT_HASH_BYTES = 256 * 1024 * 1024;

function createProjectTools({ projectRoot, policy = {}, operationReceiptStore = null } = {}) {
  if (!projectRoot || typeof projectRoot !== 'string') throw new TypeError('projectRoot is required');
  const readOnlyPolicy = { ...policy, allowRead: true, allowWrite: false, allowCommands: false, allowGit: false };
  const audit = new ToolInterface({
    name: 'project.audit', description: 'فحص مشروع محلي قراءة فقط واستخراج حالته الهندسية والفجوات',
    capabilities: ['workspace.read'], risk: 'low',
    sandbox: { required: true, profile: { network: false, filesystem: 'workspace-read-only' } },
    effects: 'read_only',
    idempotency: 'idempotent',
    execute: async () => new ProjectBuilderAgent({ projectRoot, policy: readOnlyPolicy }).audit()
  });
  const proposeChanges = new ToolInterface({
    name: 'project.propose_changes', description: 'تحليل مشروع قراءة فقط واكتشاف مشكلة فعلية ثم إنتاج Change Proposal آمن بدون تنفيذ',
    capabilities: ['workspace.read'], risk: 'low',
    sandbox: { required: true, profile: { network: false, filesystem: 'workspace-read-only' } },
    effects: 'read_only',
    idempotency: 'idempotent',
    execute: async () => {
      const agent = new ProjectBuilderAgent({ projectRoot, policy: readOnlyPolicy });
      const analyzer = new ProjectImprovementAnalyzer({ workspace: agent.workspace, discovery: agent.discovery });
      return analyzer.analyze();
    }
  });
  const executeChange = new ToolInterface({
    name: 'project.execute_change',
    description: 'تنفيذ Change Proposal معتمد داخل مساحة العمل المقيدة ثم التحقق والرجوع تلقائيًا عند فشل التحقق',
    capabilities: ['workspace.write'],
    risk: 'high',
    sandbox: { required: true, profile: { filesystem: { allowRead: [projectRoot], allowWrite: [projectRoot] }, network: { allowedDomains: [] }, unixSockets: { allowed: [] } } },
    effects: 'local_mutation',
    idempotency: 'reconcilable',
    execute: async (input = {}, context = {}) => {
      const proposalResult = input && typeof input === 'object' ? input : {};
      const proposals = Array.isArray(proposalResult.proposals) ? proposalResult.proposals : [];
      if (proposals.length === 0) throw new Error('No approved change proposals were supplied');
      if (proposals.length > MAX_PROJECT_CHANGES) {
        const error = new Error('Project change set exceeds the maximum number of files');
        error.code = 'PROJECT_CHANGE_SET_TOO_LARGE';
        throw error;
      }
      let totalChangeBytes = 0;
      for (const proposal of proposals) {
        if (!proposal || typeof proposal !== 'object' ||
            typeof proposal.path !== 'string' || proposal.path.length > 512 ||
            typeof proposal.content !== 'string') {
          const error = new Error('Project change proposal exceeds the permitted shape');
          error.code = 'PROJECT_CHANGE_PROPOSAL_INVALID';
          throw error;
        }
        const bytes = Buffer.byteLength(proposal.content, 'utf8');
        if (bytes > MAX_PROJECT_CHANGE_BYTES) {
          const error = new Error('Project change content exceeds the per-file limit');
          error.code = 'PROJECT_CHANGE_CONTENT_TOO_LARGE';
          throw error;
        }
        totalChangeBytes += bytes;
      }
      if (totalChangeBytes > MAX_PROJECT_CHANGE_SET_BYTES) {
        const error = new Error('Project change set exceeds the total content limit');
        error.code = 'PROJECT_CHANGE_SET_TOO_LARGE';
        throw error;
      }

      const operationId = typeof context.operationId === 'string' ? context.operationId : '';
      const tenantId = typeof context.tenantId === 'string' ? context.tenantId : '';
      if (operationReceiptStore && (!operationId || !tenantId)) {
        const error = new Error('Durable operation identity is required before project mutation');
        error.code = 'PROJECT_OPERATION_IDENTITY_REQUIRED';
        throw error;
      }
      if (!operationReceiptStore || typeof operationReceiptStore.directory !== 'string' ||
          !operationReceiptStore.directory.trim()) {
        const error = new Error('A private durable operation-receipt directory is required for workspace mutation locks');
        error.code = 'PROJECT_WORKSPACE_LOCK_DIRECTORY_REQUIRED';
        throw error;
      }
      const lockDirectory = path.join(operationReceiptStore.directory, 'workspace-locks');
      const mutationLock = new WorkspaceMutationLock({
        workspaceRoot: projectRoot,
        lockDirectory,
        operationId: operationId && tenantId ? operationId : '',
        tenantId: operationId && tenantId ? tenantId : ''
      });
      const workspaceLease = await mutationLock.acquire();
      let retainWorkspaceLock = false;
      let intentCreated = false;
      try {
      if (fs.realpathSync.native(path.resolve(projectRoot)) !== mutationLock.workspaceRoot) {
        const error = new Error('Project workspace identity changed while acquiring its mutation lock');
        error.code = 'PROJECT_WORKSPACE_IDENTITY_CHANGED';
        throw error;
      }
      const workspaceId = mutationLock.workspaceId;
      const changeSetHash = crypto.createHash('sha256').update(JSON.stringify(proposals.map(({ action, path: proposalPath, content, expectedContentSha256 }) => ({
        action, path: proposalPath, content, ...(expectedContentSha256 ? { expectedContentSha256 } : {})
      }))), 'utf8').digest('hex');

      // A previously receipted operation must never be executed again. First
      // validate its tenant-scoped identity, then verify the current workspace
      // still matches the recorded post-state. Any uncertainty is a hard stop.
      if (operationReceiptStore) {
        const priorReceipt = operationReceiptStore.read({ operationId, tenantId });
        if (priorReceipt) {
          if (priorReceipt.workspaceId !== workspaceId || priorReceipt.changeSetHash !== changeSetHash) {
            const error = new Error('Operation ID is already bound to a different project change');
            error.code = 'PROJECT_OPERATION_RECEIPT_IDENTITY_CONFLICT';
            throw error;
          }
          const recovered = await executeChange.reconcile(input, context);
          if (recovered.status === 'completed') return recovered.result;
          const error = new Error('Previously receipted operation no longer matches the verified workspace state');
          error.code = 'PROJECT_OPERATION_REPLAY_CONFLICT';
          error.reconciliation = recovered;
          throw error;
        }

        const pendingIntent = operationReceiptStore.readIntent({ operationId, tenantId });
        if (pendingIntent) {
          if (pendingIntent.workspaceId !== workspaceId || pendingIntent.changeSetHash !== changeSetHash) {
            const error = new Error('Operation identity is already bound to a different pending project change');
            error.code = 'PROJECT_OPERATION_INTENT_IDENTITY_CONFLICT';
            throw error;
          }
          const error = new Error('A prior project operation has no terminal receipt; its outcome is unknown');
          error.code = 'PROJECT_OPERATION_OUTCOME_UNKNOWN';
          throw error;
        }
      }

      const agent = new ProjectBuilderAgent({
        projectRoot,
        policy: {
          ...policy,
          allowRead: true,
          allowWrite: true,
          // Never elevate command execution beyond the caller's explicit policy.
          // Project-controlled tests remain disabled unless outer policy allows them.
          allowCommands: policy.allowCommands === true,
          allowGit: false,
          allowedCommands: Array.isArray(policy.allowedCommands) ? policy.allowedCommands : [],
          timeoutMs: policy.timeoutMs || 120000
        }
      });

      const commandRunner = new CommandRunner({ policy: agent.policy });
      const commandVerification = new CommandVerification({ commandRunner });
      const checks = proposals.map((proposal, index) => ({
        id: 'proposal-applied-' + index,
        run: async ({ workspace }) => ({
          passed: await workspace.exists(proposal.path) && (await workspace.readText(proposal.path, { maxBytes: MAX_PROJECT_CHANGE_BYTES })) === proposal.content
        })
      }));

      const canRunNodeTests = agent.policy.allowCommands === true &&
        agent.policy.allowedCommands.has('node');
      const hasTests = canRunNodeTests && await agent.workspace.exists('test');
      if (hasTests) checks.push(commandVerification.createCheck({ id: 'node-test-suite', executable: 'node', args: ['--test'] }));

      const result = await agent.execute({
        plan: { mission: 'PROJECT_CHANGE_EXECUTION' },
        changeSet: { changes: proposals },
        definitionOfDone: { allProposalsApplied: true, verificationPassed: true, rollbackOnFailure: true },
        checks,
        // Proposal validation runs while the workspace lock is held. Only then
        // do we persist the intent immediately before the first possible write.
        beforeExecution: async ({ snapshots, changes }) => {
          if (!operationReceiptStore) return;
          if (!Array.isArray(snapshots) || !Array.isArray(changes) ||
              snapshots.length !== changes.length || changes.length !== proposals.length) {
            const error = new Error('Project mutation before-image journal is incomplete');
            error.code = 'PROJECT_OPERATION_INTENT_INVALID';
            throw error;
          }
          const journalChanges = changes.map((change, index) => {
            const snapshot = snapshots[index];
            const beforeContent = snapshot.existed ? snapshot.content : null;
            return {
              action: change.action,
              path: change.path,
              beforeExists: snapshot.existed,
              beforeType: snapshot.existed ? (snapshot.type || 'regular') : 'absent',
              beforeMode: snapshot.existed ? (snapshot.mode ?? 0o600) : null,
              beforeContent,
              beforeContentSha256: snapshot.existed
                ? crypto.createHash('sha256').update(beforeContent).digest('hex')
                : null,
              afterContentSha256: crypto.createHash('sha256').update(change.content).digest('hex')
            };
          });
          const reservation = operationReceiptStore.beginIntent({
            operationId, tenantId, workspaceId, changeSetHash, changes: journalChanges
          });
          intentCreated = reservation.created;
          if (!reservation.created) {
            const error = new Error('A prior project operation has no verified receipt; outcome is unknown');
            error.code = 'PROJECT_OPERATION_OUTCOME_UNKNOWN';
            throw error;
          }
        }
      });
      const serialized = typeof result?.toJSON === 'function' ? result.toJSON() : result;
      const verifiedOutcome = serialized?.status === 'verified' &&
        serialized?.verification?.status === 'passed' && serialized?.verification?.failed === 0;
      const rolledBackOutcome = serialized?.status === 'failed' &&
        serialized?.rollback?.rolledBack === true && Array.isArray(serialized?.rollback?.restored);
      let terminalReceipt = null;
      if (operationReceiptStore && (verifiedOutcome || rolledBackOutcome)) {
        try {
          operationReceiptStore.write({ operationId, tenantId, workspaceId, changeSetHash, result: serialized, requireIntentJournal: true });
          terminalReceipt = operationReceiptStore.read({ operationId, tenantId });
          if (!terminalReceipt || terminalReceipt.workspaceId !== workspaceId || terminalReceipt.changeSetHash !== changeSetHash) {
            const error = new Error('Durable project receipt could not be verified');
            error.code = 'PROJECT_OPERATION_OUTCOME_UNKNOWN';
            throw error;
          }
        } catch (error) {
          retainWorkspaceLock = true;
          if (intentCreated) markReceiptAmbiguity(error);
          throw error;
        }
        // Keep the durable intent as an audit marker. A terminal receipt takes
        // precedence during reconciliation; pathname deletion is avoided because
        // checking identity and unlinking are not atomic.
      }
      if (intentCreated && !verifiedOutcome && !rolledBackOutcome) {
        // Mutation outcome is not proven safe. Keep the durable workspace lock
        // until an operator inspects the pending intent and recovers explicitly.
        retainWorkspaceLock = true;
      }
      return withProjectOutcome(serialized, outcomeFromReceipt(terminalReceipt, tenantId, operationId));
      } catch (error) {
        if (intentCreated) retainWorkspaceLock = true;
        throw error;
      } finally {
        if (!retainWorkspaceLock) await workspaceLease.release();
      }
    },
    reconcile: async (input = {}, context = {}) => {
      const proposals = Array.isArray(input.proposals) ? input.proposals : [];
      if (proposals.length === 0) return { status: 'conflict', reason: 'no_change_proposals' };
      const operationId = typeof context.operationId === 'string' ? context.operationId : '';
      const tenantId = typeof context.tenantId === 'string' ? context.tenantId : '';
      const workspaceId = crypto.createHash('sha256').update(fs.realpathSync.native(path.resolve(projectRoot)), 'utf8').digest('hex');
      const changeSetHash = crypto.createHash('sha256').update(JSON.stringify(proposals.map(({ action, path: proposalPath, content, expectedContentSha256 }) => ({
        action, path: proposalPath, content, ...(expectedContentSha256 ? { expectedContentSha256 } : {})
      }))), 'utf8').digest('hex');
      let receipt = null;
      if (operationReceiptStore && operationId && tenantId) {
        try {
          receipt = operationReceiptStore.read({ operationId, tenantId });
          if (!receipt) {
            const pendingIntent = operationReceiptStore.readIntent({ operationId, tenantId });
            if (pendingIntent) {
              if (pendingIntent.workspaceId !== workspaceId || pendingIntent.changeSetHash !== changeSetHash) {
                return { status: 'conflict', reason: 'operation_intent_identity_conflict' };
              }
              return {
                status: 'conflict',
                reason: 'operation_outcome_unknown',
                intent: {
                  version: pendingIntent.version,
                  status: pendingIntent.status,
                  operationId: pendingIntent.operationId,
                  tenantId: pendingIntent.tenantId,
                  workspaceId: pendingIntent.workspaceId,
                  changeSetHash: pendingIntent.changeSetHash,
                  changes: Array.isArray(pendingIntent.changes) ? pendingIntent.changes.map(change => ({
                    action: change.action,
                    path: change.path,
                    beforeExists: change.beforeExists,
                    beforeContentSha256: change.beforeContentSha256,
                    afterContentSha256: change.afterContentSha256
                  })) : null
                }
              };
            }
          }
        } catch (error) {
          return { status: 'conflict', reason: error.code || 'operation_receipt_invalid' };
        }
        if (receipt && (receipt.workspaceId !== workspaceId || receipt.changeSetHash !== changeSetHash)) {
          return { status: 'conflict', reason: 'operation_receipt_identity_conflict' };
        }
      }

      const workspaceAgent = new ProjectBuilderAgent({
        projectRoot,
        policy: { ...policy, allowRead: true, allowWrite: false, allowCommands: false, allowGit: false }
      });

      if (receipt?.outcome === 'rolled_back') {
        const restoredObservations = [];
        let restoredStateMatches = true;
        for (const expected of receipt.result.rollback.restored) {
          const exists = await workspaceAgent.workspace.exists(expected.path);
          let restored = !expected.existed && !exists;
          if (expected.existed && exists) {
            const actualHash = typeof workspaceAgent.workspace.hashFile === 'function'
              ? await workspaceAgent.workspace.hashFile(expected.path, { maxBytes: MAX_PROJECT_HASH_BYTES })
              : crypto.createHash('sha256').update(await workspaceAgent.workspace.readText(expected.path, { maxBytes: MAX_PROJECT_HASH_BYTES })).digest('hex');
            restored = actualHash === expected.contentSha256;
          }
          restoredObservations.push({ path: expected.path, restored });
          if (!restored) restoredStateMatches = false;
        }
        if (restoredStateMatches) {
          return { status: 'completed', result: withProjectOutcome(receipt.result, outcomeFromReceipt(receipt, tenantId, operationId)) };
        }
        return {
          status: 'conflict',
          reason: 'rolled_back_workspace_state_conflict',
          observations: restoredObservations
        };
      }

      const observations = [];
      let allApplied = true;

      for (const proposal of proposals) {
        const exists = await workspaceAgent.workspace.exists(proposal.path);
        const actual = exists ? await workspaceAgent.workspace.readText(proposal.path, { maxBytes: MAX_PROJECT_CHANGE_BYTES }) : null;
        const applied = exists && actual === proposal.content;
        observations.push({ path: proposal.path, applied });
        if (!applied) allApplied = false;
      }

      // Observed matching files do not prove this operation applied them.
      // Without a durable operation receipt, fail closed rather than claim success.
      if (allApplied) {
        if (!receipt) {
          return {
            status: 'conflict',
            reason: 'operation_receipt_missing',
            observations
          };
        }
        return {
          status: 'completed',
          result: withProjectOutcome(receipt.result, outcomeFromReceipt(receipt, tenantId, operationId))
        };
      }

      return {
        status: 'conflict',
        reason: 'external_state_does_not_match_expected_post_state',
        observations
      };
    }
  });

  return [audit, proposeChanges, executeChange];
}
module.exports = createProjectTools;
