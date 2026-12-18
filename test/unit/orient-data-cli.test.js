'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function locateRepoRoot(start) {
  let current = path.resolve(start);
  while (true) {
    if (fs.existsSync(path.join(current, 'package.json')) &&
        fs.existsSync(path.join(current, 'bin', 'orient-data.js'))) return current;
    const parent = path.dirname(current);
    if (parent === current) throw new Error('Could not locate ORIENT repository root from test directory');
    current = parent;
  }
}
const repoRoot = locateRepoRoot(__dirname);
const sourceFiles = new Map([
  'bin/orient-data.js',
  'src/core/config/index.js',
  'src/core/config/local-bind-policy.js',
  'src/core/version.js',
  'src/core/config/owner-data-root.js',
  'src/infrastructure/backup/data-export-service.js',
  'src/infrastructure/backup/maintenance-lock.js',
  'src/infrastructure/backup/restore-platform-guard.js',
  'package.json'
].map(relativePath => [relativePath, fs.readFileSync(path.join(repoRoot, relativePath))]));

function createCliSnapshot(t) {
  const snapshotRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-cli-snapshot-'));
  t.after(() => fs.rmSync(snapshotRoot, { recursive: true, force: true }));
  const snapshotBin = path.join(snapshotRoot, 'bin');
  fs.mkdirSync(snapshotBin);
  const snapshotPath = path.join(snapshotBin, 'orient-data.js');
  fs.writeFileSync(snapshotPath, sourceFiles.get('bin/orient-data.js'));
  const configDirectory = path.join(snapshotRoot, 'src', 'core', 'config');
  fs.mkdirSync(configDirectory, { recursive: true });
  fs.writeFileSync(path.join(configDirectory, 'owner-data-root.js'),
    sourceFiles.get('src/core/config/owner-data-root.js'));
  const backupDirectory = path.join(snapshotRoot, 'src', 'infrastructure', 'backup');
  fs.mkdirSync(backupDirectory, { recursive: true });
  fs.writeFileSync(path.join(backupDirectory, 'restore-platform-guard.js'),
    sourceFiles.get('src/infrastructure/backup/restore-platform-guard.js'));
  return snapshotPath;
}

test('rejects unsupported persistence before touching the caller working directory', t => {
  if (process.platform !== 'linux') return t.skip('platform guard takes precedence outside Linux');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-cli-guard-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [createCliSnapshot(t), 'export', path.join(cwd, 'out.orient')], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ORIENT_PERSISTENCE: 'sqlite' }
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /BACKUP_STORAGE_ENGINE_UNSUPPORTED/);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('rejects relative ORIENT_DATA_DIR before starting an export', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-cli-relative-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [createCliSnapshot(t), 'export', path.join(cwd, 'out.orient')], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ORIENT_PERSISTENCE: 'json', ORIENT_DATA_DIR: 'relative-owner-root' }
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /BACKUP_DATA_ROOT_RELATIVE/);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('real export child process never loads app.js or server.js and releases its lock', t => {
  if (process.platform !== 'linux') return t.skip('v1 export is Linux-only');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-cli-isolated-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copy = (from, to) => {
    const destination = path.join(root, to);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, sourceFiles.get(from));
  };
  copy('bin/orient-data.js', 'bin/orient-data.js');
  copy('src/core/config/index.js', 'src/core/config/index.js');
  copy('src/core/config/local-bind-policy.js', 'src/core/config/local-bind-policy.js');
  copy('src/core/version.js', 'src/core/version.js');
  copy('src/core/config/owner-data-root.js', 'src/core/config/owner-data-root.js');
  copy('src/infrastructure/backup/restore-platform-guard.js', 'src/infrastructure/backup/restore-platform-guard.js');
  copy('src/infrastructure/backup/data-export-service.js', 'src/infrastructure/backup/data-export-service.js');
  copy('src/infrastructure/backup/maintenance-lock.js', 'src/infrastructure/backup/maintenance-lock.js');
  copy('package.json', 'package.json');
  fs.writeFileSync(path.join(root, 'app.js'), 'throw new Error("app.js must never load");');
  fs.writeFileSync(path.join(root, 'server.js'), 'throw new Error("server.js must never load");');
  const data = path.join(root, 'data');
  const agent = path.join(data, 'agent');
  const owner = path.join(root, '.orient-data');
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(owner, { recursive: true });
  fs.writeFileSync(path.join(data, 'memories.json'), JSON.stringify([
    { id: 'm1', tenantId: 'local', scope: 'personal', text: 'memory' }
  ]) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(agent, 'memory-audit.json'), JSON.stringify([
    { tenantId: 'local', scope: 'personal', action: 'memory.created' }
  ]) + '\n', { mode: 0o600 });

  const outputDirectory = path.join(path.dirname(root), path.basename(root) + '-output');
  fs.mkdirSync(outputDirectory);
  t.after(() => fs.rmSync(outputDirectory, { recursive: true, force: true }));
  const marker = path.join(root, 'preload-result.txt');
  const preload = path.join(root, 'guard.cjs');
  fs.writeFileSync(preload, [
    "const Module = require('node:module');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const root = process.env.ORIENT_TEST_ROOT;",
    "const blocked = [path.join(root, 'app.js'), path.join(root, 'server.js')];",
    "const original = Module._load;",
    "Module._load = function(request, parent, isMain) {",
    "  let resolved; try { resolved = Module._resolveFilename(request, parent, isMain); } catch {}",
    "  if (blocked.includes(resolved)) throw new Error('forbidden application entrypoint load: ' + resolved);",
    "  return original.apply(this, arguments);",
    "};",
    "process.on('exit', () => fs.writeFileSync(process.env.ORIENT_TEST_MARKER,",
    "  blocked.some(file => require.cache[file]) ? 'loaded' : 'not-loaded'));"
  ].join('\n'));
  const unrelatedCwd = path.join(root, 'unrelated-cwd');
  fs.mkdirSync(unrelatedCwd);
  fs.writeFileSync(path.join(unrelatedCwd, 'owner-chat-conversation.json'), JSON.stringify({
    version: 1, messages: [{
      id: 'legacy-cwd', role: 'user', content: 'must not be exported from CWD',
      createdAt: '2026-11-29T10:00:00.000Z', taskId: 'cwd-task'
    }]
  }));
  fs.writeFileSync(path.join(unrelatedCwd, 'owner-work-profile.json'), JSON.stringify({
    version: 1, mode: 'standard', workingPreferences: 'legacy CWD profile', updatedAt: null
  }));
  fs.writeFileSync(path.join(owner, 'owner-chat-conversation.json'), JSON.stringify({
    version: 1, messages: [{
      id: 'authoritative-root', role: 'user', content: 'authoritative owner data root',
      createdAt: '2026-11-29T10:00:00.000Z', taskId: 'root-task'
    }]
  }));
  fs.writeFileSync(path.join(owner, 'owner-work-profile.json'), JSON.stringify({
    version: 1, mode: 'plan-only', workingPreferences: 'authoritative owner root', updatedAt: null
  }));
  const archive = path.join(outputDirectory, 'user-data.orient');
  const result = spawnSync(process.execPath, [path.join(root, 'bin/orient-data.js'), 'export', archive], {
    cwd: unrelatedCwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      ORIENT_PERSISTENCE: 'json',
      ORIENT_TENANT_ID: 'local',
      ORIENT_DATA_DIR: owner,
      ORIENT_TEST_ROOT: root,
      ORIENT_TEST_MARKER: marker,
      NODE_OPTIONS: '--require ' + preload
    }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(archive), true);
  const archiveBytes = fs.readFileSync(archive);
  const manifestLength = archiveBytes.readUInt32BE(Buffer.byteLength('ORIENTUE1'));
  const manifestStart = Buffer.byteLength('ORIENTUE1') + 4;
  const manifest = JSON.parse(archiveBytes.subarray(manifestStart, manifestStart + manifestLength).toString('utf8'));
  let payloadOffset = manifestStart + manifestLength;
  const payloads = new Map();
  for (const entry of manifest.entries) {
    payloads.set(entry.name, JSON.parse(archiveBytes.subarray(payloadOffset, payloadOffset + entry.size).toString('utf8')));
    payloadOffset += entry.size;
  }
  assert.equal(payloads.get('owner-chat-conversation.json').messages[0].taskId, 'root-task');
  assert.equal(payloads.get('owner-work-profile.json').mode, 'plan-only');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'not-loaded');
  assert.equal(fs.existsSync(path.join(agent, '.orient-maintenance.lock')), false);
});

test('simulated non-Linux export rejects before filesystem effects', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-cli-nonlinux-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const script = [
    "Object.defineProperty(process, 'platform', { value: 'win32' });",
    "const { main } = require(process.argv[1]);",
    "try { main(['export', process.argv[2]]); process.exit(0); }",
    "catch (error) { process.stderr.write(error.code || error.message); process.exit(4); }"
  ].join('\n');
  const child = spawnSync(process.execPath, ['-e', script, createCliSnapshot(t), path.join(cwd, 'out.orient')], {
    cwd,
    encoding: 'utf8',
    env: process.env
  });
  assert.equal(child.status, 4);
  assert.match(child.stderr, /BACKUP_PLATFORM_UNSUPPORTED/);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('Runtime and standalone website reject relative owner paths before creating data roots', t => {
  if (process.platform !== 'linux') return t.skip('startup path-order test runs on Linux CI');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-startup-relative-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const entry of ['app.js', 'server.js']) {
    const result = spawnSync(process.execPath, [path.join(repoRoot, entry)], {
      cwd,
      encoding: 'utf8',
      timeout: 15000,
      env: {
        ...process.env,
        ORIENT_DATA_DIR: 'relative-owner-root',
        ORIENT_PERSISTENCE: 'postgres',
        ORIENT_DATABASE_URL: 'postgres://127.0.0.1:1/orient'
      }
    });
    assert.notEqual(result.status, 0, entry + ' should reject relative owner data path');
    assert.match(result.stderr, /ORIENT_DATA_DIR must be an absolute path/, entry + ': ' + result.stderr);
    assert.equal(fs.existsSync(path.join(cwd, 'relative-owner-root')), false);
  }
});


test('restore CLI rejects password-like extra arguments', () => {
  const { parseArgs } = require(path.join(repoRoot, 'bin', 'orient-data.js'));
  assert.throws(() => parseArgs(['restore', '/tmp/archive.orient', 'secret']), {
    code: 'BACKUP_USAGE'
  });
  assert.throws(() => parseArgs(['restore', '/tmp/archive.orient', '--password=secret']), {
    code: 'BACKUP_USAGE'
  });
});

test('restore CLI rejects piped stdin before touching the working directory', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-restore-no-tty-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const cliPath = path.join(repoRoot, 'bin', 'orient-data.js');
  const script = [
    "Object.defineProperty(process.stdin, 'isTTY', { value: false });",
    "const cli = require(process.argv[1]);",
    "try { cli.assertRestoreSupportedBeforeIo(); process.exit(0); }",
    "catch (error) { process.stderr.write(error.code); process.exit(4); }"
  ].join('\n');
  const result = spawnSync(process.execPath, ['-e', script, cliPath], {
    cwd, encoding: 'utf8', env: { ...process.env, ORIENT_PERSISTENCE: 'json' }
  });
  assert.equal(result.status, 4);
  assert.match(result.stderr, /BACKUP_OWNER_PASSWORD_TTY_REQUIRED/);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('restore CLI rejects Termux and proot environments before TTY or filesystem work', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-restore-platform-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const cliPath = path.join(repoRoot, 'bin', 'orient-data.js');
  const script = [
    "const cli = require(process.argv[1]);",
    "try { cli.assertRestoreSupportedBeforeIo(); process.exit(0); }",
    "catch (error) { process.stderr.write(error.code); process.exit(4); }"
  ].join('\n');
  const result = spawnSync(process.execPath, ['-e', script, cliPath], {
    cwd, encoding: 'utf8',
    env: { ...process.env, PREFIX: '/data/data/com.termux/files/usr', PROOT_ROOT: '/tmp/proot-root', ORIENT_PERSISTENCE: 'json' }
  });
  assert.equal(result.status, 4);
  assert.match(result.stderr, /BACKUP_PLATFORM_UNSUPPORTED/);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('hidden owner password input uses a real TTY and does not echo the secret', t => {
  const cliPath = path.join(repoRoot, 'bin', 'orient-data.js');
  const python = [
    'import os, pty, select, subprocess, sys, time',
    'master, slave = pty.openpty()',
    'script = "const cli=require(process.argv[1]); cli.readHiddenPassword().then(p=>process.stdout.write(\'OK:\'+p)).catch(e=>{process.stderr.write(e.message);process.exitCode=1})"',
    'proc = subprocess.Popen([sys.argv[1], "-e", script, sys.argv[2]], stdin=slave, stdout=slave, stderr=slave, close_fds=True)',
    'os.close(slave)',
    'time.sleep(0.25)',
    'os.write(master, b"CurrentOwnerPassword123!\\n")',
    'output = bytearray()',
    'while proc.poll() is None:',
    '    ready, _, _ = select.select([master], [], [], 0.2)',
    '    if ready:',
    '        try: output.extend(os.read(master, 4096))',
    '        except OSError: break',
    'while True:',
    '    ready, _, _ = select.select([master], [], [], 0.1)',
    '    if not ready: break',
    '    try: output.extend(os.read(master, 4096))',
    '    except OSError: break',
    'os.close(master)',
    'sys.stdout.buffer.write(output)',
    'sys.exit(proc.returncode)'
  ].join('\n');
  const result = spawnSync('python3', ['-c', python, process.execPath, cliPath], {
    encoding: 'utf8', timeout: 10000
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /OK:CurrentOwnerPassword123!/);
  assert.doesNotMatch(result.stdout, /Current owner password.*CurrentOwnerPassword123!/);
  assert.doesNotMatch(result.stdout, /\\r?\\nCurrentOwnerPassword123!/);
});


test('restore inspect command accepts only the explicit read-only JSON form', () => {
  const { parseArgs } = require(path.join(repoRoot, 'bin', 'orient-data.js'));
  assert.deepEqual(parseArgs(['restore', 'inspect', '--json']), { command: 'restore-inspect' });
  assert.throws(() => parseArgs(['restore', 'inspect']), { code: 'BACKUP_USAGE' });
  assert.throws(() => parseArgs(['restore', 'inspect', '--json', 'extra']), { code: 'BACKUP_USAGE' });
});

test('deletion inspection inventories each database mode without reading or creating live data', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-deletion-inspection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = path.join(repoRoot, 'bin', 'orient-data.js');
  const ownerRoot = path.join(root, 'owner');
  const marker = 'unreadable private database configuration';
  for (const [mode, expected, other] of [
    ['json', 'executions.json', 'tenant_quota_reservations'],
    ['sqlite', 'memory_audit', 'executions.json'],
    ['postgres', 'tenant_quota_reservations', 'executions.json']
  ]) {
    const result = spawnSync(process.execPath, [cli, 'delete', 'inspect', '--tenant', 'tenant-a'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ORIENT_DATA_DIR: ownerRoot, ORIENT_PERSISTENCE: mode, ORIENT_DATABASE_URL: marker }
    });
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout);
    assert.deepEqual(plan.scope, { kind: 'tenant', tenantId: 'tenant-a' });
    assert.equal(plan.persistence, mode);
    assert.ok(plan.stores.some(({ name }) => name === expected));
    assert.ok(!plan.stores.some(({ name }) => name === other));
    assert.ok(plan.stores.some(({ name, handling }) => name === 'Existing backup archives' && handling === 'preserve'));
    assert.ok(plan.stores.some(({ name, handling }) => name === 'users.json' && handling === 'requires-ownership'));
    assert.ok(!result.stdout.includes(marker));
  }
  assert.deepEqual(fs.readdirSync(root), []);
});

test('deletion inspection requires exactly one scope and leaves all data untouched', () => {
  const cli = path.join(repoRoot, 'bin', 'orient-data.js');
  const run = (...args) => spawnSync(process.execPath, [cli, 'delete', 'inspect', ...args], {
    encoding: 'utf8',
    env: { ...process.env, ORIENT_PERSISTENCE: 'json' }
  });
  assert.notEqual(run().status, 0);
  assert.notEqual(run('--all', '--tenant', 'tenant-a').status, 0);
  assert.notEqual(run('--tenant', '../tenant-a').status, 0);
  const result = run('--all');
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.deepEqual(plan.scope, { kind: 'all' });
  assert.ok(plan.stores.some(({ name, handling }) => name === 'Agent action ledger' && handling === 'preserve'));
  assert.ok(plan.stores.some(({ name, handling }) => name === 'Runtime and website sessions' && handling === 'revoke'));
});

test('a pending deletion blocks all four maintenance mutations before opening a password prompt', t => {
  const cli = createCliSnapshot(t);
  const agent = path.join(path.dirname(path.dirname(cli)), 'data', 'agent');
  fs.mkdirSync(agent, { recursive: true });
  fs.writeFileSync(path.join(agent, 'deletion-journal.json'), '{}');
  for (const args of [
    ['restore', 'backup.orient'],
    ['export', 'backup.orient'],
    ['reassign', 'executions', '/tmp/fixture.json', 'id', 'tenant', '--confirm', 'REASSIGN:id:tenant', '--reason', 'fixture'],
    ['memory-journal', 'recover', '--confirm-recovery', 'RECOVER-ORIENT-MEMORY-JOURNAL', '--reason', 'fixture']
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 5000 });
    assert.match(result.stderr, /DATA_DELETE_RESUME_REQUIRED/, args[0]);
  }
});

test('the delete abort command requires the explicit confirmation phrase', () => {
  const { parseArgs } = require('../../bin/orient-data');
  assert.deepEqual(parseArgs(['delete', 'abort', '--confirm', 'ABORT:DELETE']), {
    command: 'delete-abort', confirmation: 'ABORT:DELETE'
  });
  assert.throws(() => parseArgs(['delete', 'abort']), { code: 'BACKUP_USAGE' });
});

test('Windows and macOS deletion errors explain the Linux-only boundary', t => {
  const cli = createCliSnapshot(t);
  for (const platform of ['win32', 'darwin']) {
    const script = `Object.defineProperty(process,'platform',{value:process.argv[2]});
    try { require(process.argv[1]).main(['delete','apply','--all','--confirm','DELETE:ALL']); }
    catch (error) { process.stderr.write(error.code+' '+error.message); process.exitCode=1; }`;
    const result = spawnSync(process.execPath, ['-e', script, cli, platform], { encoding: 'utf8' });
    assert.match(result.stderr, /DATA_DELETE_PLATFORM_UNSUPPORTED.*Linux.*Windows.*macOS/);
  }
});
