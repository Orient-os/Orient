const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const CommandRunner =
  require('../../../../../src/core/agent/project-builder/workspace/command-runner');

const TestCommandIsolator = require('./test-command-isolator');

const WorkspacePolicy =
  require('../../../../../src/core/agent/project-builder/workspace/workspace-policy');

async function isRunning(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform !== 'linux') return true;

    // kill(pid, 0) succeeds for a terminated child until its parent reaps it.
    // The command name in /proc can contain spaces and parentheses.
    const stat = await fs.readFile('/proc/' + pid + '/stat', 'utf8');
    const state = stat[stat.lastIndexOf(')') + 2];
    assert.match(state, /^[A-Za-z]$/);
    return state !== 'Z' && state !== 'X';
  } catch (error) {
    if (error.code === 'ESRCH' || error.code === 'ENOENT') return false;
    throw error;
  }
}

test('timeout terminates the complete child process group on POSIX', {
  skip: process.platform === 'win32'
}, async t => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'orient-command-tree-')
  );
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pidFile = path.join(root, 'grandchild.pid');

  const policy = new WorkspacePolicy({
    allowedRoot: root,
    allowCommands: true,
    allowedCommands: ['node'],
    timeoutMs: 2000
  });

  const runner = new CommandRunner({ policy, isolator: new TestCommandIsolator() });

  const grandchild = "require('fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000);";
  const execution = await runner.run(process.execPath, {
    cwd: '.',
    args: [
      '-e',
      [
        "const {spawn}=require('child_process');",
        `const grandchild=${JSON.stringify(grandchild)};`,
        "spawn(process.execPath,['-e',grandchild,process.argv[1]],{stdio:'ignore'});",
        "setInterval(()=>{},1000);"
      ].join(''),
      pidFile
    ]
  }).catch(error => {
    if (/Command timed out/.test(error.message)) return { timedOut: true };
    throw error;
  });

  if (execution.code !== undefined && execution.code !== 0 &&
      /Failed RTM_NEWADDR|Operation not permitted/.test(execution.stderr || '')) {
    t.skip('host runner denies the network namespace required by the OS sandbox; no direct-execution fallback was used');
    return;
  }

  assert.equal(execution.timedOut, true, 'Expected command to time out inside the OS sandbox');

  const grandchildPid = Number(
    await fs.readFile(pidFile, 'utf8')
  );

  assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 1, 'Expected the grandchild to start');
  assert.equal(await isRunning(process.pid), true, 'The liveness probe must recognize a live process');

  const reapDeadline = performance.now() + 4_000;
  while (await isRunning(grandchildPid)) {
    if (performance.now() >= reapDeadline) {
      assert.fail('timed-out command left a descendant process running');
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
});

// Regression remains intentionally POSIX-scoped.
