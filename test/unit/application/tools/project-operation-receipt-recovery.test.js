'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const createProjectTools = require('../../../../src/application/tools/project.tools');
const AgentLoop = require('../../../../src/core/execution/agent-loop');
const ExecutionContext = require('../../../../src/core/execution/execution-context');
const ToolRegistry = require('../../../../src/core/tools/tool.registry');
const ProjectOperationReceiptStore = require('../../../../src/infrastructure/execution/project-operation-receipt-store');
const createHardLinkOrSkip = require('../../../helpers/hard-link-capability');

async function withFixture(run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orient-project-receipt-workspace-'));
  const receiptDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'orient-project-receipts-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    const store = new ProjectOperationReceiptStore({ directory: receiptDirectory });
    const tools = createProjectTools({
      projectRoot: root,
      policy: { allowRead: true, allowWrite: true, allowCommands: false, allowGit: false },
      operationReceiptStore: store
    });
    await run({ root, store, execute: tools.find(tool => tool.name === 'project.execute_change') });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(receiptDirectory, { recursive: true, force: true });
  }
}

function waitForChildOutput(child, marker, timeoutMs = 8000) {
  let output = '';
  let stderr = '';
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('Timed out waiting for child marker ' + marker + '; stdout=' + output + '; stderr=' + stderr));
    }, timeoutMs);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      if (output.includes(marker)) {
        clearTimeout(timeout);
        resolve({ output, stderr });
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.once('error', error => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      if (!output.includes(marker)) {
        clearTimeout(timeout);
        reject(new Error('Child exited before marker ' + marker + ' (code=' + code + ', signal=' + signal + '); stderr=' + stderr));
      }
    });
  });
}

function waitForChildExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
}

function receiptInput(operationId, tenantId = 'tenant-a') {
  return {
    operationId,
    tenantId,
    workspaceId: 'a'.repeat(64),
    changeSetHash: 'b'.repeat(64),
    result: { status: 'verified', verification: { status: 'passed', failed: 0 } }
  };
}

test('project mutation declares receipt-backed reconciliation in tool metadata', async () => {
  await withFixture(async ({ execute }) => {
    assert.equal(execute.effects, 'local_mutation');
    assert.equal(execute.idempotency, 'reconcilable');
    assert.equal(typeof execute.reconcile, 'function');
  });
});

test('pending operation intents are tenant-scoped and cannot be rebound to different changes', async () => {
  await withFixture(async ({ store }) => {
    const identity = {
      operationId: 'pending-intent-identity',
      tenantId: 'tenant-a',
      workspaceId: 'a'.repeat(64),
      changeSetHash: 'b'.repeat(64)
    };
    const first = store.beginIntent(identity);
    assert.equal(first.created, true);
    assert.equal(store.readIntent(identity).status, 'pending');

    const duplicate = store.beginIntent(identity);
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.intent.changeSetHash, identity.changeSetHash);

    assert.equal(store.readIntent({ ...identity, tenantId: 'tenant-b' }), null);
    assert.throws(
      () => store.beginIntent({ ...identity, changeSetHash: 'c'.repeat(64) }),
      error => error?.code === 'PROJECT_OPERATION_INTENT_IDENTITY_CONFLICT'
    );
  });
});

test('intent reads reject symbolic links without following them', async () => {
  await withFixture(async ({ store }) => {
    if (typeof require('node:fs').constants.O_NOFOLLOW !== 'number') {
      assert.throws(
        () => store.readIntent({ operationId: 'symlink-intent', tenantId: 'tenant-a' }),
        error => error?.code === 'PROJECT_OPERATION_INTENT_UNSAFE_FILESYSTEM'
      );
      return;
    }

    const identity = {
      operationId: 'symlink-intent',
      tenantId: 'tenant-a',
      workspaceId: 'a'.repeat(64),
      changeSetHash: 'b'.repeat(64)
    };
    const target = path.join(path.dirname(store.intentPath(identity.operationId, identity.tenantId)), 'external-intent-target.json');
    await fs.writeFile(target, JSON.stringify({
      version: 1,
      status: 'pending',
      operationId: identity.operationId,
      tenantId: identity.tenantId,
      workspaceId: identity.workspaceId,
      changeSetHash: identity.changeSetHash,
      recordedAt: new Date().toISOString()
    }));
    await fs.symlink(target, store.intentPath(identity.operationId, identity.tenantId));
    assert.throws(
      () => store.readIntent(identity),
      error => error?.code === 'PROJECT_OPERATION_INTENT_CORRUPT'
    );
  });
});

test('verified project mutation writes a tenant-scoped receipt and reconciles only from that receipt', async () => {
  await withFixture(async ({ root, store, execute }) => {
    const input = {
      proposals: [{ action: 'create', path: 'src/generated.txt', content: 'approved content\n' }]
    };
    const context = { operationId: 'operation-project-001', tenantId: 'tenant-a' };
    const result = await execute.execute(input, context);
    assert.equal(result.status, 'verified');
    assert.equal((await fs.readFile(path.join(root, 'src/generated.txt'), 'utf8')), 'approved content\n');

    const receipt = store.read(context);
    assert.equal(receipt.operationId, context.operationId);
    assert.equal(receipt.tenantId, context.tenantId);
    assert.equal(receipt.result.status, 'verified');
    assert.equal(store.readIntent(context).status, 'pending', 'the durable intent is retained as an audit marker; the verified receipt is authoritative');

    const recovered = await execute.reconcile(input, context);
    assert.equal(recovered.status, 'completed');
    assert.deepEqual(recovered.result, { ...receipt.result, projectOutcome: result.projectOutcome });
    assert.equal(result.projectOutcome.kind, 'verified');
    assert.match(result.projectOutcome.receiptRef, /^[a-f0-9]{64}$/);
  });
});

for (const [route, evidence] of [
  ['default', 'verified receipt'], ['default', 'pending intent'],
  ['override', 'verified receipt'], ['override', 'pending intent']
]) {
  test(route + ' project reconciliation restores tenant scope for a ' + evidence, async t => {
    await withFixture(async ({ store, execute }) => {
      const tenantId = 'tenant-recovery';
      const tool = execute.name;
      const input = { proposals: [{ action: 'create', path: 'src/restored.txt', content: 'once\n' }] };
      const plan = { intent: tool, steps: [{ step: 1, tool, input }] };
      const registry = new ToolRegistry();
      registry.register(execute);
      registry.seal();
      const first = new AgentLoop({ toolRegistry: registry });
      const recovery = new AgentLoop({ toolRegistry: registry });
      const context = new ExecutionContext({ requestId: 'project-recovery', input: 'fixture', tenantId });
      context.start();
      context.setPlan(plan);

      // Capture the running reservation and checkpoint before the tool writes any evidence.
      let snapshot;
      const onCheckpoint = ({ reason }) => {
        if (reason !== 'step_started') return;
        snapshot = JSON.parse(JSON.stringify(context.snapshot()));
        const record = first.idempotencyStore.get(snapshot.steps[0].operationId, tenantId);
        assert.equal(record.status, 'running');
        recovery.idempotencyStore.begin(record);
      };
      const initial = () => first.run({ plan, context, runtimeContext: { tenantId, onCheckpoint } });
      if (evidence === 'pending intent') {
        t.mock.method(store, 'write', () => { throw new Error('simulated receipt write failure'); });
        await assert.rejects(initial(), { code: 'PROJECT_EXECUTION_OUTCOME_UNKNOWN' });
      } else {
        await initial();
      }

      assert.equal(snapshot.tenantId, tenantId);
      const { operationId } = snapshot.steps[0];
      const restored = ExecutionContext.restore(snapshot);
      const dispatch = t.mock.method(registry, 'execute');
      const read = t.mock.method(store, 'read');
      const readIntent = t.mock.method(store, 'readIntent');
      // Neither recovery route receives a tenant from the caller. Restore it from the snapshot.
      const override = t.mock.fn(request => execute.reconcile(request.input, request));
      const runtimeContext = route === 'override' ? { reconcileOperation: override } : {};
      const resume = () => recovery.run({ plan, context: restored, runtimeContext });
      if (evidence === 'pending intent') {
        await assert.rejects(resume(), { code: 'IDEMPOTENCY_RECONCILIATION_CONFLICT' });
        const conflict = restored.events.find(event => event.type === 'idempotency.reconciliation_conflict');
        assert.equal(conflict.data.reason, 'operation_outcome_unknown');
        assert.equal(recovery.idempotencyStore.get(operationId, tenantId).status, 'running');
      } else {
        assert.equal((await resume()).status, 'done');
        const record = recovery.idempotencyStore.get(operationId, tenantId);
        assert.equal(record.status, 'completed');
        assert.equal(record.result.projectOutcome.kind, 'verified');
      }
      // Verified receipts also consult the intent to validate the before-image journal.
      assert.deepEqual(readIntent.mock.calls.map(call => call.arguments[0]), [{ operationId, tenantId }]);
      assert.deepEqual(read.mock.calls.map(call => call.arguments[0]), [{ operationId, tenantId }]);
      assert.equal(override.mock.callCount(), route === 'override' ? 1 : 0);
      assert.equal(dispatch.mock.callCount(), 0);
    });
  });
}

test('matching workspace bytes without a receipt remain a fail-closed conflict', async () => {
  await withFixture(async ({ root, execute }) => {
    const input = {
      proposals: [{ action: 'create', path: 'src/generated.txt', content: 'possibly external\n' }]
    };
    await fs.writeFile(path.join(root, 'src/generated.txt'), 'possibly external\n');
    const recovered = await execute.reconcile(input, {
      operationId: 'operation-without-receipt',
      tenantId: 'tenant-a'
    });
    assert.equal(recovered.status, 'conflict');
    assert.equal(recovered.reason, 'operation_receipt_missing');
  });
});

test('receipt from another tenant cannot reconcile the same operation ID', async () => {
  await withFixture(async ({ root, store, execute }) => {
    const input = {
      proposals: [{ action: 'create', path: 'src/generated.txt', content: 'approved content\n' }]
    };
    await fs.writeFile(path.join(root, 'src/generated.txt'), 'approved content\n');
    const context = { operationId: 'shared-operation', tenantId: 'tenant-a' };
    store.write({
      ...context,
      workspaceId: require('node:crypto').createHash('sha256').update(path.resolve(root), 'utf8').digest('hex'),
      changeSetHash: require('node:crypto').createHash('sha256').update(JSON.stringify(input.proposals.map(({ action, path: proposalPath, content, expectedContentSha256 }) => ({
        action, path: proposalPath, content, ...(expectedContentSha256 ? { expectedContentSha256 } : {})
      }))), 'utf8').digest('hex'),
      result: {
        status: 'verified',
        verification: { status: 'passed', failed: 0 },
        modification: { applied: true }
      }
    });
    const recovered = await execute.reconcile(input, {
      operationId: context.operationId,
      tenantId: 'tenant-b'
    });
    assert.equal(recovered.status, 'conflict');
    assert.equal(recovered.reason, 'operation_receipt_missing');
  });
});


test('receipt persistence failure after a verified mutation remains unreconciled and cannot be mistaken for success', async () => {
  await withFixture(async ({ root, store, execute }) => {
    const input = {
      proposals: [{ action: 'create', path: 'src/receipt-write-failure.txt', content: 'verified but receipt unavailable\n' }]
    };
    const context = { operationId: 'operation-receipt-write-failure', tenantId: 'tenant-a' };
    store.write = () => {
      const error = new Error('simulated durable receipt storage failure');
      error.code = 'RECEIPT_STORAGE_UNAVAILABLE';
      throw error;
    };

    await assert.rejects(execute.execute(input, context), error => {
      assert.equal(error.message, 'simulated durable receipt storage failure');
      assert.equal(error.code, 'RECEIPT_STORAGE_UNAVAILABLE');
      assert.equal(require('../../../../src/core/execution/project-outcome').isReceiptAmbiguity(error), true);
      return true;
    });
    assert.equal(
      await fs.readFile(path.join(root, 'src/receipt-write-failure.txt'), 'utf8'),
      'verified but receipt unavailable\n'
    );

    const recovered = await execute.reconcile(input, context);
    assert.equal(recovered.status, 'conflict');
    assert.equal(recovered.reason, 'operation_outcome_unknown');
    assert.ok(recovered.intent, 'pending intent preserves uncertainty after receipt persistence fails');
    await assert.rejects(
      execute.execute(input, context),
      error => error?.code === 'PROJECT_WORKSPACE_MUTATION_LOCKED'
    );
    assert.equal(
      await fs.readFile(path.join(root, 'src/receipt-write-failure.txt'), 'utf8'),
      'verified but receipt unavailable\n',
      'retry must not replay a mutation whose receipt could not be committed'
    );
  });
});


test('a receipt bound to different proposal content is a conflict, even when workspace files match the new proposal', async () => {
  await withFixture(async ({ root, store, execute }) => {
    const original = {
      proposals: [{ action: 'create', path: 'src/generated.txt', content: 'original verified content\\n' }]
    };
    const context = { operationId: 'operation-proposal-mismatch', tenantId: 'tenant-a' };
    const result = await execute.execute(original, context);
    assert.equal(result.status, 'verified');

    const changed = {
      proposals: [{ action: 'create', path: 'src/generated.txt', content: 'different content\\n' }]
    };
    await fs.writeFile(path.join(root, 'src/generated.txt'), 'different content\\n');
    const recovered = await execute.reconcile(changed, context);
    assert.equal(recovered.status, 'conflict');
    assert.equal(recovered.reason, 'operation_receipt_identity_conflict');
  });
});

test('a corrupt durable receipt fails closed instead of returning a recovered result', async () => {
  await withFixture(async ({ store, execute }) => {
    const input = {
      proposals: [{ action: 'create', path: 'src/generated.txt', content: 'verified content\\n' }]
    };
    const context = { operationId: 'operation-corrupt-receipt', tenantId: 'tenant-a' };
    const result = await execute.execute(input, context);
    assert.equal(result.status, 'verified');

    await fs.writeFile(store.receiptPath(context.operationId, context.tenantId), '{not valid json', 'utf8');
    const recovered = await execute.reconcile(input, context);
    assert.equal(recovered.status, 'conflict');
    assert.equal(recovered.reason, 'PROJECT_OPERATION_RECEIPT_CORRUPT');
  });
});

test('a durable pending intent blocks replay when a crash leaves matching workspace bytes without a receipt', async () => {
  await withFixture(async ({ root, store, execute }) => {
    const input = {
      proposals: [{ action: 'create', path: 'src/uncertain-operation.txt', content: 'possibly applied\\n' }]
    };
    const context = { operationId: 'operation-crash-window', tenantId: 'tenant-a' };
    const workspaceId = require('node:crypto').createHash('sha256')
      .update(path.resolve(root), 'utf8').digest('hex');
    const changeSetHash = require('node:crypto').createHash('sha256')
      .update(JSON.stringify(input.proposals.map(({ action, path: proposalPath, content, expectedContentSha256 }) => ({
        action, path: proposalPath, content, ...(expectedContentSha256 ? { expectedContentSha256 } : {})
      }))), 'utf8').digest('hex');

    store.beginIntent({ ...context, workspaceId, changeSetHash });
    await fs.writeFile(path.join(root, 'src/uncertain-operation.txt'), 'possibly applied\\n');

    const recovered = await execute.reconcile(input, context);
    assert.equal(recovered.status, 'conflict');
    assert.equal(recovered.reason, 'operation_outcome_unknown');

    await assert.rejects(
      execute.execute(input, context),
      error => error?.code === 'PROJECT_OPERATION_OUTCOME_UNKNOWN'
    );
    assert.equal(
      await fs.readFile(path.join(root, 'src/uncertain-operation.txt'), 'utf8'),
      'possibly applied\\n',
      'matching bytes alone must not authorize replay or claim completion'
    );
  });
});

test('a receipted operation ID is not replayed when the workspace has drifted', async () => {
  await withFixture(async ({ root, execute }) => {
    const input = {
      proposals: [{ action: 'create', path: 'src/replay-guard.txt', content: 'verified original\\n' }]
    };
    const context = { operationId: 'operation-replay-guard', tenantId: 'tenant-a' };
    const first = await execute.execute(input, context);
    assert.equal(first.status, 'verified');

    // Simulate an intervening change after the original operation completed.
    await fs.writeFile(path.join(root, 'src/replay-guard.txt'), 'external change\\n');

    await assert.rejects(
      execute.execute(input, context),
      error => error?.code === 'PROJECT_OPERATION_REPLAY_CONFLICT'
    );
    assert.equal(
      await fs.readFile(path.join(root, 'src/replay-guard.txt'), 'utf8'),
      'external change\\n',
      'a repeated operation must not overwrite workspace drift'
    );
  });
});



test('intent and receipt reads reject oversized files with bounded descriptor reads', async () => {
  await withFixture(async ({ store }) => {
    const intentIdentity = { operationId: 'oversized-intent', tenantId: 'tenant-a' };
    fsSync.writeFileSync(store.intentPath(intentIdentity.operationId, intentIdentity.tenantId), 'x'.repeat(4 * 1024 + 1), { mode: 0o600 });
    assert.throws(() => store.readIntent(intentIdentity), error => error?.code === 'PROJECT_OPERATION_INTENT_CORRUPT');

    const receiptIdentity = { operationId: 'oversized-receipt', tenantId: 'tenant-a' };
    fsSync.writeFileSync(store.receiptPath(receiptIdentity.operationId, receiptIdentity.tenantId), 'x'.repeat(1024 * 1024 + 1), { mode: 0o600 });
    assert.throws(() => store.read(receiptIdentity), error => error?.code === 'PROJECT_OPERATION_RECEIPT_CORRUPT');
  });
});

test('receipt reads reject symbolic links without following them', async () => {
  await withFixture(async ({ store }) => {
    if (typeof require('node:fs').constants.O_NOFOLLOW !== 'number') {
      assert.throws(
        () => store.read({ operationId: 'symlink-receipt', tenantId: 'tenant-a' }),
        error => error?.code === 'PROJECT_OPERATION_RECEIPT_UNSAFE_FILESYSTEM'
      );
      return;
    }

    const context = { operationId: 'symlink-receipt', tenantId: 'tenant-a' };
    const receipt = {
      version: 1,
      ...context,
      workspaceId: 'a'.repeat(64),
      changeSetHash: 'b'.repeat(64),
      recordedAt: new Date().toISOString(),
      result: { status: 'verified', verification: { status: 'passed', failed: 0 } }
    };
    const receiptPath = store.receiptPath(context.operationId, context.tenantId);
    const targetPath = receiptPath + '.target';
    await fs.writeFile(targetPath, JSON.stringify(receipt), { mode: 0o600 });
    await fs.symlink(targetPath, receiptPath);

    assert.throws(
      () => store.read(context),
      error => error?.code === 'PROJECT_OPERATION_RECEIPT_CORRUPT'
    );
  });
});

test('legacy or stale lock paths fail closed and are never renamed or removed', async () => {
  await withFixture(async ({ store }) => {
    const context = { operationId: 'stale-lock-no-reclaim', tenantId: 'tenant-a' };
    const lockPath = store.receiptPath(context.operationId, context.tenantId) + '.lock';
    const staleMetadata = JSON.stringify({
      token: 'stale-owner-token',
      pid: 2147483647,
      hostname: 'same-host',
      acquiredAt: new Date(0).toISOString()
    });
    await fs.writeFile(lockPath, staleMetadata, { mode: 0o600 });

    assert.throws(
      () => store.write({
        ...context,
        workspaceId: 'a'.repeat(64),
        changeSetHash: 'b'.repeat(64),
        result: { status: 'verified', verification: { status: 'passed', failed: 0 } }
      }),
      error => error?.code === 'PROJECT_OPERATION_RECEIPT_LOCKED'
    );
    assert.equal(await fs.readFile(lockPath, 'utf8'), staleMetadata);
    assert.deepEqual(
      (await fs.readdir(path.dirname(lockPath))).filter(name => name.includes('.stale.')),
      []
    );
  });
});

test('receipt writes reject oversized UTF-8 payloads before creating receipt files', async () => {
  await withFixture(async ({ store }) => {
    const input = receiptInput('oversized-receipt-write');
    input.result.note = 'é'.repeat(1024 * 1024);

    assert.throws(
      () => store.write(input),
      error => error?.code === 'PROJECT_OPERATION_RECEIPT_CORRUPT'
    );

    const receiptPath = store.receiptPath(input.operationId, input.tenantId);
    assert.equal(fsSync.existsSync(receiptPath), false);
    assert.deepEqual(fsSync.readdirSync(store.directory), []);
  });
});

test('receipt writes accept a payload exactly at the maximum byte limit', async () => {
  await withFixture(async ({ store }) => {
    const input = receiptInput('maximum-sized-receipt-write');
    const baseReceipt = {
      version: 1,
      operationId: input.operationId,
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      changeSetHash: input.changeSetHash,
      recordedAt: new Date().toISOString(),
      result: input.result
    };
    baseReceipt.result.note = '';
    const paddingBytes = 1024 * 1024 -
      Buffer.byteLength(JSON.stringify(baseReceipt) + '\n', 'utf8');
    input.result.note = 'x'.repeat(paddingBytes);

    const receipt = store.write(input);
    assert.equal(
      Buffer.byteLength(JSON.stringify(receipt) + '\n', 'utf8'),
      1024 * 1024
    );
    assert.deepEqual(store.read(input), receipt);
  });
});

test('successful receipt writes release only their owned directory lock', async () => {
  await withFixture(async ({ store }) => {
    const context = { operationId: 'directory-lock-release', tenantId: 'tenant-a' };
    const lockPath = store.receiptPath(context.operationId, context.tenantId) + '.lock';
    const receipt = store.write({
      ...context,
      workspaceId: 'a'.repeat(64),
      changeSetHash: 'b'.repeat(64),
      result: { status: 'verified', verification: { status: 'passed', failed: 0 } }
    });
    assert.equal(receipt.operationId, context.operationId);
    await assert.rejects(fs.stat(lockPath), error => error?.code === 'ENOENT');
  });
});


test('intent reads preserve filesystem I/O errors instead of misclassifying them as corruption', async () => {
  await withFixture(async ({ store }) => {
    const syncFs = require('node:fs');
    const context = {
      operationId: 'intent-io-error',
      tenantId: 'tenant-a',
      workspaceId: 'a'.repeat(64),
      changeSetHash: 'b'.repeat(64)
    };
    store.beginIntent(context);
    const intentPath = store.intentPath(context.operationId, context.tenantId);
    const originalOpenSync = syncFs.openSync;
    const originalReadSync = syncFs.readSync;
    const openError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    syncFs.openSync = function (filePath, ...args) {
      if (filePath === intentPath) throw openError;
      return originalOpenSync.call(this, filePath, ...args);
    };
    try {
      assert.throws(
        () => store.readIntent(context),
        error => error === openError && error.code === 'EACCES'
      );
    } finally {
      syncFs.openSync = originalOpenSync;
    }

    const readError = Object.assign(new Error('storage I/O failure'), { code: 'EIO' });
    syncFs.readSync = function (...args) {
      throw readError;
    };
    try {
      assert.throws(
        () => store.readIntent(context),
        error => error === readError && error.code === 'EIO'
      );
    } finally {
      syncFs.readSync = originalReadSync;
    }
  });
});


test('receipt reads preserve filesystem I/O errors instead of misclassifying them as corruption', async () => {
  await withFixture(async ({ store }) => {
    const syncFs = require('node:fs');
    const context = { operationId: 'receipt-io-error', tenantId: 'tenant-a' };
    const receiptPath = store.receiptPath(context.operationId, context.tenantId);
    const originalOpenSync = syncFs.openSync;
    const expected = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    syncFs.openSync = function (filePath, ...args) {
      if (filePath === receiptPath) throw expected;
      return originalOpenSync.call(this, filePath, ...args);
    };
    try {
      assert.throws(
        () => store.read(context),
        error => error === expected && error.code === 'EACCES'
      );
    } finally {
      syncFs.openSync = originalOpenSync;
    }
  });
});


test('receipt storage rejects directories and parents that allow untrusted lock-path replacement', async t => {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    t.skip('POSIX ownership and directory-mode checks are not available on this platform');
    return;
  }

  const parent = fsSync.mkdtempSync(path.join(os.tmpdir(), 'orient-receipt-directory-policy-'));
  const directory = path.join(parent, 'receipts');
  const validWrite = {
    operationId: 'private-directory-policy',
    tenantId: 'tenant-a',
    workspaceId: 'a'.repeat(64),
    changeSetHash: 'b'.repeat(64),
    result: { status: 'verified', verification: { status: 'passed', failed: 0 } }
  };

  try {
    fsSync.mkdirSync(directory, { mode: 0o700 });
    fsSync.chmodSync(directory, 0o755);
    const exposedDirectoryStore = new ProjectOperationReceiptStore({ directory });

    assert.throws(
      () => exposedDirectoryStore.write(validWrite),
      error => error.code === 'PROJECT_OPERATION_RECEIPT_DIRECTORY_PERMISSIONS_INVALID'
    );

    fsSync.chmodSync(directory, 0o700);
    fsSync.chmodSync(parent, 0o777);
    const untrustedParentStore = new ProjectOperationReceiptStore({
      directory: path.join(parent, 'other-receipts')
    });

    assert.throws(
      () => untrustedParentStore.write({ ...validWrite, operationId: 'untrusted-parent-policy' }),
      error => error.code === 'PROJECT_OPERATION_RECEIPT_PARENT_UNTRUSTED'
    );
  } finally {
    fsSync.chmodSync(parent, 0o700);
    fsSync.rmSync(parent, { recursive: true, force: true });
  }
});


test('receipt storage rejects an attacker-owned sticky ancestor', async t => {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    t.skip('POSIX ownership and directory-mode checks are not available on this platform');
    return;
  }

  const parent = fsSync.mkdtempSync(path.join(os.tmpdir(), 'orient-receipt-sticky-parent-'));
  const directory = path.join(parent, 'receipts');
  const originalLstatSync = fsSync.lstatSync;
  try {
    fsSync.chmodSync(parent, 0o1777);
    const store = new ProjectOperationReceiptStore({ directory });
    const attackerUid = BigInt(process.getuid()) + 1n;
    fsSync.lstatSync = function (target, ...args) {
      const stats = originalLstatSync.call(this, target, ...args);
      if (path.resolve(String(target)) !== parent) return stats;
      return new Proxy(stats, {
        get(value, property) {
          if (property === 'uid') return attackerUid;
          const result = Reflect.get(value, property, value);
          return typeof result === 'function' ? result.bind(value) : result;
        }
      });
    };

    assert.throws(
      () => store.ensureDirectory(),
      error => error?.code === 'PROJECT_OPERATION_RECEIPT_PARENT_UNTRUSTED'
    );
  } finally {
    fsSync.lstatSync = originalLstatSync;
    fsSync.chmodSync(parent, 0o700);
    fsSync.rmSync(parent, { recursive: true, force: true });
  }
});

test('receipt storage rejects a writable non-sticky grandparent even when its child is private', async t => {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    t.skip('POSIX ownership and directory-mode checks are not available on this platform');
    return;
  }

  const grandparent = fsSync.mkdtempSync(path.join(os.tmpdir(), 'orient-receipt-grandparent-'));
  const parent = path.join(grandparent, 'private-parent');
  const directory = path.join(parent, 'receipts');
  try {
    fsSync.mkdirSync(parent, { mode: 0o700 });
    fsSync.chmodSync(grandparent, 0o777);
    const store = new ProjectOperationReceiptStore({ directory });

    assert.throws(
      () => store.ensureDirectory(),
      error => error?.code === 'PROJECT_OPERATION_RECEIPT_PARENT_UNTRUSTED'
    );
  } finally {
    fsSync.chmodSync(grandparent, 0o700);
    fsSync.rmSync(grandparent, { recursive: true, force: true });
  }
});

test('receipt storage canonicalizes a trusted symlink ancestor before creating descendants', async t => {
  if (process.platform === 'win32') {
    t.skip('POSIX symbolic-link directory setup is required for this test');
    return;
  }

  const parent = fsSync.mkdtempSync(path.join(os.tmpdir(), 'orient-receipt-path-symlink-'));
  const realDirectory = path.join(parent, 'real');
  const linkedDirectory = path.join(parent, 'linked');
  try {
    fsSync.mkdirSync(realDirectory, { mode: 0o700 });
    fsSync.symlinkSync(realDirectory, linkedDirectory, 'dir');
    const store = new ProjectOperationReceiptStore({
      directory: path.join(linkedDirectory, 'receipts')
    });

    store.ensureDirectory();
    assert.equal(store.directory, path.join(fsSync.realpathSync(realDirectory), 'receipts'));
    assert.equal(fsSync.statSync(store.directory).isDirectory(), true);
    assert.equal(fsSync.statSync(store.directory).mode & 0o077, 0);
  } finally {
    fsSync.rmSync(parent, { recursive: true, force: true });
  }
});

test('receipt storage rejects a symlink alias whose canonical target has an untrusted ancestor', async t => {
  if (process.platform === 'win32') {
    t.skip('POSIX symbolic-link directory setup is required for this test');
    return;
  }

  const parent = fsSync.mkdtempSync(path.join(os.tmpdir(), 'orient-receipt-untrusted-alias-'));
  const untrustedParent = path.join(parent, 'untrusted');
  const realDirectory = path.join(untrustedParent, 'real');
  const linkedDirectory = path.join(parent, 'linked');
  try {
    fsSync.mkdirSync(realDirectory, { recursive: true, mode: 0o700 });
    fsSync.chmodSync(untrustedParent, 0o777);
    fsSync.symlinkSync(realDirectory, linkedDirectory, 'dir');
    const store = new ProjectOperationReceiptStore({
      directory: path.join(linkedDirectory, 'receipts')
    });

    assert.throws(
      () => store.ensureDirectory(),
      error => error?.code === 'PROJECT_OPERATION_RECEIPT_PARENT_UNTRUSTED'
    );
    assert.equal(fsSync.existsSync(path.join(realDirectory, 'receipts')), false);
  } finally {
    fsSync.chmodSync(untrustedParent, 0o700);
    fsSync.rmSync(parent, { recursive: true, force: true });
  }
});

test('filesystem root cannot be configured as receipt storage', () => {
  const root = path.parse(path.resolve(path.sep)).root;
  const store = new ProjectOperationReceiptStore({ directory: root });
  assert.throws(
    () => store.ensureDirectory(),
    error => error?.code === 'PROJECT_OPERATION_RECEIPT_DIRECTORY_INVALID'
  );
});

test('concurrent receipt writers cannot enter a lock directory already owned by another process', async t => {
  if (process.platform === 'win32') {
    t.skip('POSIX child-process lock synchronization is required for this adversarial test');
    return;
  }
  await withFixture(async ({ store }) => {
    store.ensureDirectory();
    const input = receiptInput('concurrent-writer');
    const childCode = `
      const fs = require('node:fs');
      const Store = require('./src/infrastructure/execution/project-operation-receipt-store');
      const originalWriteFileSync = fs.writeFileSync;
      let paused = false;
      fs.writeFileSync = function (target, ...args) {
        if (typeof target === 'number' && !paused) {
          paused = true;
          fs.writeSync(1, 'LOCK_HELD\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1800);
        }
        return originalWriteFileSync.call(this, target, ...args);
      };
      const store = new Store({ directory: process.argv[1] });
      store.write({
        operationId: 'concurrent-writer',
        tenantId: 'tenant-a',
        workspaceId: '${'a'.repeat(64)}',
        changeSetHash: '${'b'.repeat(64)}',
        result: { status: 'verified', verification: { status: 'passed', failed: 0 } }
      });
      fs.writeSync(1, 'CHILD_DONE\\n');
    `;
    const child = spawn(process.execPath, ['-e', childCode, store.directory], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    try {
      await waitForChildOutput(child, 'LOCK_HELD');
      assert.throws(
        () => store.write(input),
        error => error?.code === 'PROJECT_OPERATION_RECEIPT_LOCKED'
      );
      const exit = await waitForChildExit(child);
      assert.equal(exit.code, 0, 'the lock owner must complete normally');
      assert.ok(store.read(input), 'the winning process must leave a durable receipt');
      assert.doesNotThrow(() => store.write(input), 'a later writer may proceed after the owner releases the lock');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await waitForChildExit(child);
      }
    }
  });
});

test('owner-marker cleanup cannot admit a successor before the lock directory is removed', async t => {
  if (process.platform === 'win32') {
    t.skip('POSIX child-process lock synchronization is required for this adversarial test');
    return;
  }
  await withFixture(async ({ store }) => {
    store.ensureDirectory();
    const input = receiptInput('owner-cleanup-race');
    const childCode = `
      const fs = require('node:fs');
      const Store = require('./src/infrastructure/execution/project-operation-receipt-store');
      const originalUnlinkSync = fs.unlinkSync;
      let paused = false;
      fs.unlinkSync = function (target, ...args) {
        const result = originalUnlinkSync.call(this, target, ...args);
        if (!paused && /owner\\.[^/]+\\.json$/.test(String(target))) {
          paused = true;
          fs.writeSync(1, 'OWNER_MARKER_REMOVED\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1800);
        }
        return result;
      };
      const store = new Store({ directory: process.argv[1] });
      store.write({
        operationId: 'owner-cleanup-race',
        tenantId: 'tenant-a',
        workspaceId: '${'a'.repeat(64)}',
        changeSetHash: '${'b'.repeat(64)}',
        result: { status: 'verified', verification: { status: 'passed', failed: 0 } }
      });
      fs.writeSync(1, 'CHILD_DONE\\n');
    `;
    const child = spawn(process.execPath, ['-e', childCode, store.directory], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const lockPath = store.receiptPath(input.operationId, input.tenantId) + '.lock';
    try {
      await waitForChildOutput(child, 'OWNER_MARKER_REMOVED');
      assert.equal(fsSync.existsSync(lockPath), true, 'the lock directory remains the serialization primitive during cleanup');
      assert.throws(
        () => store.write(input),
        error => error?.code === 'PROJECT_OPERATION_RECEIPT_LOCKED'
      );
      const exit = await waitForChildExit(child);
      assert.equal(exit.code, 0);
      assert.equal(fsSync.existsSync(lockPath), false, 'the owner removes its directory only after marker cleanup');
      assert.doesNotThrow(() => store.write(input), 'a successor may proceed only after rmdir completes');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await waitForChildExit(child);
      }
    }
  });
});

test('a process crash after lock-directory creation but before owner-marker durability leaves a fail-closed orphan', async t => {
  if (process.platform === 'win32') {
    t.skip('POSIX child-process crash semantics are required for this adversarial test');
    return;
  }
  await withFixture(async ({ store }) => {
    store.ensureDirectory();
    const input = receiptInput('crash-before-owner-marker');
    const childCode = `
      const fs = require('node:fs');
      const Store = require('./src/infrastructure/execution/project-operation-receipt-store');
      const originalOpenSync = fs.openSync;
      fs.openSync = function (target, ...args) {
        if (/\\.lock\\/owner\\.[^/]+\\.json$/.test(String(target))) {
          fs.writeSync(1, 'LOCK_DIRECTORY_CREATED\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
        }
        return originalOpenSync.call(this, target, ...args);
      };
      const store = new Store({ directory: process.argv[1] });
      store.write({
        operationId: 'crash-before-owner-marker',
        tenantId: 'tenant-a',
        workspaceId: '${'a'.repeat(64)}',
        changeSetHash: '${'b'.repeat(64)}',
        result: { status: 'verified', verification: { status: 'passed', failed: 0 } }
      });
    `;
    const child = spawn(process.execPath, ['-e', childCode, store.directory], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    try {
      await waitForChildOutput(child, 'LOCK_DIRECTORY_CREATED');
      child.kill('SIGKILL');
      const exit = await waitForChildExit(child);
      assert.equal(exit.signal, 'SIGKILL');
      const lockPath = store.receiptPath(input.operationId, input.tenantId) + '.lock';
      assert.equal(fsSync.statSync(lockPath).isDirectory(), true);
      assert.deepEqual(fsSync.readdirSync(lockPath), [], 'the crash point leaves an empty lock directory, not a reclaimable owner');
      assert.throws(
        () => store.write(input),
        error => error?.code === 'PROJECT_OPERATION_RECEIPT_LOCKED'
      );
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await waitForChildExit(child);
      }
    }
  });
});

test('receipt write preserves a pre-existing temporary-file collision it did not create', async () => {
  await withFixture(async ({ store }) => {
    const context = { operationId: 'receipt-temp-collision', tenantId: 'tenant-a' };
    const receiptPath = store.receiptPath(context.operationId, context.tenantId);
    const originalOpenSync = fsSync.openSync;
    const originalCloseSync = fsSync.closeSync;
    let collisionPath = null;
    const collisionContents = 'owned by another writer\\n';

    fsSync.openSync = function (filePath, ...args) {
      if (typeof filePath === 'string' &&
          filePath.startsWith(receiptPath + '.tmp.') &&
          args[0] === 'wx') {
        collisionPath = filePath;
        const descriptor = originalOpenSync.call(this, filePath, 'wx', 0o600);
        originalCloseSync.call(this, descriptor);
        fsSync.writeFileSync(filePath, collisionContents, 'utf8');
        throw Object.assign(new Error('temporary receipt path already exists'), { code: 'EEXIST' });
      }
      return originalOpenSync.call(this, filePath, ...args);
    };

    try {
      assert.throws(
        () => store.write({
          ...context,
          workspaceId: 'a'.repeat(64),
          changeSetHash: 'b'.repeat(64),
          result: { status: 'verified', verification: { status: 'passed', failed: 0 } }
        }),
        error => error.code === 'EEXIST'
      );
    } finally {
      fsSync.openSync = originalOpenSync;
    }

    assert.ok(collisionPath);
    assert.equal(await fs.readFile(collisionPath, 'utf8'), collisionContents);
    await assert.rejects(fs.stat(receiptPath), error => error.code === 'ENOENT');
    await assert.rejects(fs.stat(receiptPath + '.lock'), error => error.code === 'ENOENT');
  });
});



test('receipt and intent reads do not create a missing private storage directory', t => {
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'orient-receipt-read-no-create-'));
  const missing = path.join(root, 'not-created', 'receipts');
  t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));

  const store = new ProjectOperationReceiptStore({ directory: missing });
  const identity = { operationId: 'missing-read', tenantId: 'tenant-a' };

  assert.equal(store.read(identity), null);
  assert.equal(store.readIntent(identity), null);
  assert.equal(fsSync.existsSync(missing), false);
});


test('receipt and intent reads validate the private storage directory before opening files', t => {
  if (process.platform === 'win32') {
    t.skip('POSIX symlink directory policy is required');
    return;
  }

  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'orient-receipt-read-boundary-'));
  const target = path.join(root, 'target');
  const alias = path.join(root, 'receipts-alias');
  fsSync.mkdirSync(target, { mode: 0o700 });
  fsSync.symlinkSync(target, alias, 'dir');
  t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));

  const store = new ProjectOperationReceiptStore({ directory: alias });
  const identity = { operationId: 'read-boundary-check', tenantId: 'tenant-a' };

  assert.throws(
    () => store.read(identity),
    error => error.code === 'PROJECT_OPERATION_RECEIPT_DIRECTORY_INVALID'
  );
  assert.throws(
    () => store.readIntent(identity),
    error => error.code === 'PROJECT_OPERATION_RECEIPT_DIRECTORY_INVALID'
  );
});


test('intent reads tighten permissive file permissions', async t => {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    t.skip('POSIX file ownership and mode checks are required');
    return;
  }
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'orient-intent-file-policy-'));
  const directory = path.join(root, 'receipts');
  fsSync.mkdirSync(directory, { mode: 0o700 });
  t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));
  const store = new ProjectOperationReceiptStore({ directory });
  const identity = {
    operationId: 'intent-file-policy',
    tenantId: 'tenant-a',
    workspaceId: 'a'.repeat(64),
    changeSetHash: 'b'.repeat(64)
  };
  store.beginIntent(identity);
  const intentPath = store.intentPath(identity.operationId, identity.tenantId);
  fsSync.chmodSync(intentPath, 0o644);
  assert.equal(store.readIntent(identity).status, 'pending');
  assert.equal(fsSync.statSync(intentPath).mode & 0o077, 0);
});

test('intent reads reject hard-linked intent evidence', async t => {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    t.skip('POSIX hard-link ownership checks are required');
    return;
  }
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'orient-intent-hardlink-'));
  const directory = path.join(root, 'receipts');
  fsSync.mkdirSync(directory, { mode: 0o700 });
  t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));
  const store = new ProjectOperationReceiptStore({ directory });
  const identity = {
    operationId: 'intent-hardlink-policy',
    tenantId: 'tenant-a',
    workspaceId: 'a'.repeat(64),
    changeSetHash: 'b'.repeat(64)
  };
  store.beginIntent(identity);
  const intentPath = store.intentPath(identity.operationId, identity.tenantId);
  const hardLink = path.join(root, 'intent-hardlink.json');
  if (!createHardLinkOrSkip(t, fsSync, intentPath, hardLink)) return;
  assert.throws(
    () => store.readIntent(identity),
    error => error.code === 'PROJECT_OPERATION_INTENT_CORRUPT'
  );
});

test('receipt reads tighten permissive file permissions', async t => {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    t.skip('POSIX file ownership and mode checks are required');
    return;
  }
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'orient-receipt-file-policy-'));
  const directory = path.join(root, 'receipts');
  fsSync.mkdirSync(directory, { mode: 0o700 });
  t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));
  const store = new ProjectOperationReceiptStore({ directory });
  const identity = {
    operationId: 'receipt-file-policy',
    tenantId: 'tenant-a',
    workspaceId: 'a'.repeat(64),
    changeSetHash: 'b'.repeat(64)
  };
  store.write({
    ...identity,
    result: { status: 'verified', verification: { status: 'passed', failed: 0 } }
  });
  const receiptPath = store.receiptPath(identity.operationId, identity.tenantId);
  fsSync.chmodSync(receiptPath, 0o644);
  assert.equal(store.read(identity).result.status, 'verified');
  assert.equal(fsSync.statSync(receiptPath).mode & 0o077, 0);
});

test('receipt reads reject hard-linked receipt evidence', async t => {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    t.skip('POSIX hard-link ownership checks are required');
    return;
  }
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'orient-receipt-hardlink-'));
  const directory = path.join(root, 'receipts');
  fsSync.mkdirSync(directory, { mode: 0o700 });
  t.after(() => fsSync.rmSync(root, { recursive: true, force: true }));
  const store = new ProjectOperationReceiptStore({ directory });
  const identity = {
    operationId: 'receipt-hardlink-policy',
    tenantId: 'tenant-a',
    workspaceId: 'a'.repeat(64),
    changeSetHash: 'b'.repeat(64)
  };
  store.write({
    ...identity,
    result: { status: 'verified', verification: { status: 'passed', failed: 0 } }
  });
  const receiptPath = store.receiptPath(identity.operationId, identity.tenantId);
  const hardLink = path.join(root, 'receipt-hardlink.json');
  if (!createHardLinkOrSkip(t, fsSync, receiptPath, hardLink)) return;
  assert.throws(
    () => store.read(identity),
    error => error.code === 'PROJECT_OPERATION_RECEIPT_CORRUPT'
  );
});


test('receipt commit ambiguity preserves the primary error across temporary-file and lock cleanup failures', async () => {
  await withFixture(async ({ store }) => {
    const input = receiptInput('receipt-directory-fsync-ambiguity');
    const originalFsyncSync = fsSync.fsyncSync;
    const originalUnlinkSync = fsSync.unlinkSync;
    let directorySyncCount = 0;
    let temporaryPath = null;
    const commitError = Object.assign(new Error('receipt directory sync failed'), { code: 'EIO' });
    const temporaryCleanupError = Object.assign(new Error('temporary receipt cleanup failed'), { code: 'EIO' });
    const lockCleanupError = Object.assign(new Error('lock cleanup directory sync failed'), { code: 'EIO' });

    fsSync.fsyncSync = function (fd) {
      if (fsSync.fstatSync(fd).isDirectory()) {
        directorySyncCount += 1;
        if (directorySyncCount === 2) throw commitError;
        if (directorySyncCount === 3) throw lockCleanupError;
      }
      return originalFsyncSync.call(this, fd);
    };
    fsSync.unlinkSync = function (filePath) {
      if (typeof filePath === 'string' && filePath.includes('.tmp.')) {
        temporaryPath = filePath;
        throw temporaryCleanupError;
      }
      return originalUnlinkSync.call(this, filePath);
    };

    try {
      assert.throws(
        () => store.write(input),
        error => error === commitError &&
          error.code === 'EIO' &&
          Array.isArray(error.cleanupErrors) &&
          error.cleanupErrors.includes(temporaryCleanupError) &&
          error.cleanupErrors.includes(lockCleanupError)
      );
    } finally {
      fsSync.fsyncSync = originalFsyncSync;
      fsSync.unlinkSync = originalUnlinkSync;
    }

    assert.ok(temporaryPath);
    assert.equal(fsSync.existsSync(temporaryPath), false, 'rename already moved the temporary path');
    assert.equal(store.read(input).operationId, input.operationId);
    assert.equal(directorySyncCount, 3);
    assert.doesNotThrow(() => store.write(input), 'retry must return the existing receipt');
    assert.equal(fsSync.existsSync(store.receiptPath(input.operationId, input.tenantId) + '.lock'), false);
  });
});


test('project mutation refuses to derive its lock directory from the operating-system temp directory', async () => {
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'orient-project-lock-config-'));
  fsSync.mkdirSync(path.join(root, 'src'));
  try {
    const execute = createProjectTools({
      projectRoot: root,
      policy: { allowRead: true, allowWrite: true, allowCommands: false, allowGit: false }
    }).find(tool => tool.name === 'project.execute_change');
    await assert.rejects(
      execute.execute({
        proposals: [{ action: 'create', path: 'src/must-not-exist.txt', content: 'no implicit temp lock' }]
      }),
      error => error?.code === 'PROJECT_WORKSPACE_LOCK_DIRECTORY_REQUIRED'
    );
    assert.equal(fsSync.existsSync(path.join(root, 'src/must-not-exist.txt')), false);
  } finally {
    fsSync.rmSync(root, { recursive: true, force: true });
  }
});
