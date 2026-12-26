'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WorkspacePolicy = require('../../src/core/agent/project-builder/workspace/workspace-policy');
const CommandRunner = require('../../src/core/agent/project-builder/workspace/command-runner');

const SANDBOX_NAMESPACE_UNAVAILABLE = /Failed RTM_NEWADDR|Operation not permitted|Creating new namespace failed/;

function classifySandboxProbeError(error) {
  if (error?.code === 'RESOURCE_LIMITS_UNAVAILABLE') {
    return {
      code: 'RESOURCE_LIMITS_UNAVAILABLE',
      reason: 'required cgroup v2 systemd resource enforcement is unavailable'
    };
  }
  if (error?.code === 'ORIENT_E_NO_SANDBOX') {
    return {
      code: 'ORIENT_E_NO_SANDBOX',
      reason: 'OS-isolated command execution is not supported on this host'
    };
  }
  return null;
}

function classifySandboxProbeResult(result) {
  if (result?.code === 0) return null;
  if (result?.failureCode === 'RESOURCE_LIMITS_UNAVAILABLE') {
    return {
      code: 'RESOURCE_LIMITS_UNAVAILABLE',
      reason: 'required cgroup v2 systemd resource enforcement is unavailable'
    };
  }
  if (SANDBOX_NAMESPACE_UNAVAILABLE.test(result?.stderr || '')) {
    return {
      code: 'SANDBOX_NAMESPACE_UNAVAILABLE',
      reason: 'host kernel cannot create the sandbox network namespace'
    };
  }
  return null;
}

function isCiEnvironment(env = process.env) {
  return Boolean(env.CI || env.GITHUB_ACTIONS);
}

async function probeOsSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-os-sandbox-probe-'));
  try {
    const policy = new WorkspacePolicy({
      allowedRoot: root,
      allowCommands: true,
      allowedCommands: ['node'],
      timeoutMs: 5000
    });
    let result;
    try {
      result = await new CommandRunner({ policy }).run('node', { args: ['--version'] });
    } catch (error) {
      return classifySandboxProbeError(error);
    }
    return classifySandboxProbeResult(result);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function skipIfOsSandboxUnavailable(t, { probe = probeOsSandbox, env = process.env } = {}) {
  const unavailable = await probe();
  if (!unavailable) return false;
  if (isCiEnvironment(env)) {
    assert.fail(`OS sandbox capability unavailable in CI (${unavailable.code}): ${unavailable.reason}; refusing to skip`);
  }
  t.skip(`OS sandbox capability unavailable (${unavailable.code}): ${unavailable.reason}; execution fails closed`);
  return true;
}

module.exports = {
  classifySandboxProbeError,
  classifySandboxProbeResult,
  isCiEnvironment,
  probeOsSandbox,
  skipIfOsSandboxUnavailable
};
