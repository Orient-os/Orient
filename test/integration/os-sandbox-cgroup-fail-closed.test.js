'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WorkspacePolicy = require('../../src/core/agent/project-builder/workspace/workspace-policy');
const CommandRunner = require('../../src/core/agent/project-builder/workspace/command-runner');
const BubblewrapIsolator = require('../../src/core/agent/project-builder/workspace/bubblewrap-isolator');
const {
  classifySandboxProbeError,
  classifySandboxProbeResult,
  isCiEnvironment,
  skipIfOsSandboxUnavailable
} = require('../helpers/os-sandbox-availability');

async function assertRefusedWithoutExecution({ readFileSync }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-cgroup-missing-'));
  try {
    const policy = new WorkspacePolicy({
      allowedRoot: root,
      allowCommands: true,
      allowedCommands: ['node'],
      timeoutMs: 5000
    });
    let spawnCalls = 0;
    const isolator = new BubblewrapIsolator({
      platform: 'linux',
      env: {},
      readFileSync,
      spawnProcess: () => {
        spawnCalls += 1;
        throw new Error('spawn must not be called when cgroup v2 is unavailable');
      }
    });
    const runner = new CommandRunner({ policy, isolator });
    await assert.rejects(
      runner.run('node', {
        args: ['-e', 'require("node:fs").writeFileSync("sandbox-write.txt", "executed")']
      }),
      error => {
        assert.equal(error.code, 'RESOURCE_LIMITS_UNAVAILABLE');
        return true;
      }
    );
    assert.equal(spawnCalls, 0, 'no sandbox process may be spawned');
    assert.deepEqual(fs.readdirSync(root), [], 'no command side effect may reach the workspace');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('missing cgroup v2 hierarchy refuses command execution with zero spawn and zero workspace writes', async () => {
  await assertRefusedWithoutExecution({
    readFileSync: () => {
      const error = new Error('ENOENT: cgroup v2 files are unavailable');
      error.code = 'ENOENT';
      throw error;
    }
  });
});

test('missing required cgroup v2 controller refuses command execution with zero spawn and zero workspace writes', async () => {
  await assertRefusedWithoutExecution({
    readFileSync: file => {
      if (file === '/proc/self/cgroup') return '0::/user.slice\n';
      if (file === '/sys/fs/cgroup/cgroup.controllers') return 'cpu memory\n';
      throw new Error('unexpected cgroup file: ' + file);
    }
  });
});

test('guard classifies only explicit capability-unavailable failures as skips', () => {
  assert.equal(classifySandboxProbeResult({ code: 0, stderr: 'v22.0.0' }), null);
  assert.equal(classifySandboxProbeResult({ code: 1, failureCode: 'COMMAND_FAILED', stderr: 'real failure' }), null);
  assert.equal(
    classifySandboxProbeResult({
      code: 1,
      failureCode: 'COMMAND_FAILED',
      stderr: 'bwrap: Creating new namespace failed: Operation not permitted'
    }).code,
    'SANDBOX_NAMESPACE_UNAVAILABLE'
  );
  assert.equal(
    classifySandboxProbeResult({ code: 1, failureCode: 'RESOURCE_LIMITS_UNAVAILABLE', stderr: '' }).code,
    'RESOURCE_LIMITS_UNAVAILABLE'
  );
  assert.equal(
    classifySandboxProbeError(Object.assign(new Error('cgroup'), { code: 'RESOURCE_LIMITS_UNAVAILABLE' })).code,
    'RESOURCE_LIMITS_UNAVAILABLE'
  );
  assert.equal(
    classifySandboxProbeError(Object.assign(new Error('platform'), { code: 'ORIENT_E_NO_SANDBOX' })).code,
    'ORIENT_E_NO_SANDBOX'
  );
  assert.equal(
    classifySandboxProbeError(Object.assign(new Error('unexpected'), { code: 'ERR_SOMETHING_ELSE' })),
    null
  );
  assert.equal(isCiEnvironment({}), false);
  assert.equal(isCiEnvironment({ CI: '' }), false);
  assert.equal(isCiEnvironment({ CI: 'true' }), true);
  assert.equal(isCiEnvironment({ GITHUB_ACTIONS: 'true' }), true);
});

test('guard skips on a non-CI host without OS sandbox capability', async () => {
  let skipped = null;
  const handled = await skipIfOsSandboxUnavailable(
    { skip: message => { skipped = message; } },
    {
      env: {},
      probe: async () => classifySandboxProbeError(
        Object.assign(new Error('unsupported'), { code: 'ORIENT_E_NO_SANDBOX' })
      )
    }
  );
  assert.equal(handled, true);
  assert.match(skipped, /ORIENT_E_NO_SANDBOX/);
});

test('guard refuses to skip when running in CI', async () => {
  const probe = async () => classifySandboxProbeResult({
    code: 1,
    failureCode: 'RESOURCE_LIMITS_UNAVAILABLE',
    stderr: ''
  });
  for (const env of [{ CI: 'true' }, { GITHUB_ACTIONS: 'true' }]) {
    let skipped = false;
    await assert.rejects(
      skipIfOsSandboxUnavailable(
        { skip: () => { skipped = true; } },
        { env, probe }
      ),
      error => error.code === 'ERR_ASSERTION' && /unavailable in CI/.test(error.message)
    );
    assert.equal(skipped, false, 'CI must fail instead of skipping');
  }
});

test('guard does not skip unexpected probe failures', async () => {
  const handled = await skipIfOsSandboxUnavailable(
    { skip: () => { throw new Error('unexpected failure must not be skipped'); } },
    {
      env: {},
      probe: async () => classifySandboxProbeError(
        Object.assign(new Error('boom'), { code: 'ERR_OTHER' })
      )
    }
  );
  assert.equal(handled, false);
});
