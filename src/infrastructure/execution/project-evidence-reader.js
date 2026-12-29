'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { openEvidence } = require('./project-evidence-files');
const { validStamp } = require('./project-reservation-stamp');
const { inspect, report, agreesWithScope } = require('./project-evidence-documents');

const denied = Object.freeze({ kind: 'identity_denied' });
const noIdentity = Object.freeze({ kind: 'identity_unavailable' });
const unavailable = Object.freeze({ kind: 'reader_unavailable' });
const sha = value => createHash('sha256').update(value, 'utf8').digest('hex');
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const positive = value => Number.isSafeInteger(value) && value > 0;

function changeDigest(proposals) {
  if (!Array.isArray(proposals) || !proposals.length || proposals.length > 10) return null;
  const normalized = [];
  let total = 0;
  for (const item of proposals) {
    const { action, path: file, content, expectedContentSha256 } = item || {};
    if (!['create', 'update'].includes(action) || !nonempty(file) || file.length > 512 ||
        typeof content !== 'string') return null;
    const bytes = Buffer.byteLength(content);
    total += bytes;
    if (bytes > 256 * 1024 || total > 512 * 1024) return null;
    normalized.push({ action, path: file, content, ...(expectedContentSha256 ? { expectedContentSha256 } : {}) });
  }
  return sha(JSON.stringify(normalized));
}

// A request-bound, read-only service port supplies an authenticated session,
// an owned execution, a verified resolved plan step and its persisted attempt.
// workspaceRoot is the trusted canonical binding, never a path to open here.
function bind(context) {
  const { session, execution, plan, attempt } = context || {};
  if (session?.authorized !== true || !execution || !plan || !attempt) return null;
  const { userId, tenantId, executionId, planRevision } = execution;
  const { step, tool, workspaceRoot, input } = plan;
  if (![userId, tenantId, executionId, workspaceRoot].every(nonempty) ||
      tenantId.length > 128 || tenantId.includes('\0') ||
      !path.isAbsolute(workspaceRoot) || path.resolve(workspaceRoot) !== workspaceRoot ||
      session.userId !== userId || session.tenantId !== tenantId ||
      !positive(step) || !positive(planRevision) || tool !== 'project.execute_change' ||
      plan.executionId !== executionId || plan.planRevision !== planRevision ||
      attempt.executionId !== executionId || attempt.planRevision !== planRevision ||
      attempt.tool !== tool || attempt.step !== step ||
      !input || JSON.stringify(input) !== JSON.stringify(attempt.resolvedInput)) return null;

  // Preserve the field order used by AgentLoop and project.tools.
  const operationId = sha(JSON.stringify({ tenantId, executionId, planRevision, step, tool, input }));
  const changeSetHash = changeDigest(input.proposals);
  if (!changeSetHash || operationId !== attempt.operationId) return null;
  const scope = Object.freeze({ tenantId, userId, executionId, planRevision, step, tool,
    operationId, changeSetHash, workspaceId: sha(workspaceRoot) });
  return agreesWithScope(plan, scope) && agreesWithScope(attempt, scope) ? scope : null;
}

async function authorize(readContext, readDurableReservation) {
  if (typeof readContext !== 'function' || typeof readDurableReservation !== 'function') return noIdentity;
  try {
    const context = await readContext();
    const scope = bind(context);
    if (!scope) return denied;
    const approved = structuredClone(context.plan.input.proposals);
    const { tenantId, operationId } = scope;
    // Only a pre-existing durable lookup is admissible. Its stamp identifies
    // this reservation revision. Null means missing. Technical failures throw.
    const row = await readDurableReservation(Object.freeze({ tenantId, operationId }));
    if (!row || row.key !== operationId || !validStamp(row.stamp) || !agreesWithScope(row, scope) ||
        ['tenantId', 'operationId', 'executionId', 'planRevision', 'step', 'tool']
          .some(field => row[field] !== scope[field])) return denied;
    return { scope, stamp: row.stamp, approved, root: context.plan.workspaceRoot };
  } catch {
    return noIdentity;
  }
}

// No production wiring. Both ports must be bound by the trusted service,
// never passed through from a tool invocation or an HTTP request.
async function inspectEvidence({ directory, readContext, readDurableReservation } = {}, resolution = false) {
  const initial = await authorize(readContext, readDurableReservation);
  if (initial.kind) return initial;
  const files = openEvidence();
  let result = unavailable;
  try {
    files.pin(directory);
    result = await readPair(files, initial, readContext, readDurableReservation, resolution);
  } catch {
    result = unavailable;
  } finally {
    if (!files.close() && result.kind === 'evidence_report') result = unavailable;
  }
  return result;
}

async function readPair(files, initial, readContext, readDurableReservation, resolution) {
  const { scope } = initial;
  const base = sha(scope.tenantId + '\0' + scope.operationId) + '.json';
  const receipt = inspect('receipt', files.read(base, 1024 * 1024), scope);
  if (receipt === null) return denied;
  const intent = inspect('intent', files.read(base + '.intent.json', 2 * 1024 * 1024), scope);
  if (intent === null) return denied;

  const candidate = report(receipt, intent, resolution ? initial.approved : undefined);
  const inspectWorkspace = resolution && candidate.relation === 'matched' &&
    candidate.receipt.record === 'verified' && candidate.intent.version === 3;
  const matches = () => require('./project-workspace-recovery').matchesWorkspace(initial.root, intent.changes);
  const after = inspectWorkspace && matches();
  const current = await authorize(readContext, readDurableReservation);
  if (current.kind) return current;
  if (current.stamp !== initial.stamp ||
      Object.keys(scope).some(key => scope[key] !== current.scope[key])) return denied;
  const confirmed = after && matches();
  files.verify();
  return confirmed ? Object.freeze({ ...candidate, workspace: 'after' }) : candidate;
}

module.exports = ports => inspectEvidence(ports);
module.exports.inspectForResolution = ports => inspectEvidence(ports, true);
module.exports.bindProjectScope = bind;
