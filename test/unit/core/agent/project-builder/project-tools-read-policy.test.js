const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ProjectBuilderAgent = require('../../../../../src/core/agent/project-builder/project-builder-agent');
const WorkspacePolicy = require('../../../../../src/core/agent/project-builder/workspace/workspace-policy');

function createProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-project-tools-read-policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('AGENT.md symlink is excluded from discovery and audit records why it was skipped', async t => {
  const root = createProject(t);
  const outside = path.join(path.dirname(root), path.basename(root) + '-outside-agent.md');
  fs.writeFileSync(outside, 'outside instructions');
  t.after(() => fs.rmSync(outside, { force: true }));
  fs.symlinkSync(outside, path.join(root, 'AGENT.md'));

  const agent = new ProjectBuilderAgent({ projectRoot: root });
  const discovered = await agent.discover();

  assert.deepEqual(discovered.instructions, []);
  assert.ok(discovered.instructionSkips.some(skip =>
    skip.path === 'AGENT.md' && skip.code === 'WORKSPACE_SYMLINK_DENIED'));

  const audit = await agent.audit();
  assert.equal(audit.agentInstructions, null);
  assert.ok(audit.instructionSkips.some(skip =>
    skip.path === 'AGENT.md' && skip.code === 'WORKSPACE_SYMLINK_DENIED'));
  assert.equal(audit.audit.instructionFileDetected, false);
});

test('package.json symlink is not detected as a project manifest', async t => {
  const root = createProject(t);
  const outside = path.join(path.dirname(root), path.basename(root) + '-outside-package.json');
  fs.writeFileSync(outside, '{"name":"outside"}');
  t.after(() => fs.rmSync(outside, { force: true }));
  fs.symlinkSync(outside, path.join(root, 'package.json'));

  const agent = new ProjectBuilderAgent({ projectRoot: root });
  const discovered = await agent.discover();

  assert.deepEqual(discovered.manifest.files, []);
  assert.deepEqual(discovered.detectedStack, []);
});

test('workspace read rejects a 2 MiB file before reading its contents', t => {
  const root = createProject(t);
  const filePath = path.join(root, 'large.txt');
  fs.writeFileSync(filePath, Buffer.alloc(2 * 1024 * 1024, 0x61));
  const policy = new WorkspacePolicy({ allowedRoot: root, allowRead: true });
  const originalReadSync = fs.readSync;
  let contentRead = false;

  fs.readSync = function (...args) {
    contentRead = true;
    return originalReadSync.apply(this, args);
  };

  try {
    assert.throws(() => policy.readFile('large.txt'), error => {
      assert.equal(error.code, 'WORKSPACE_FILE_TOO_LARGE');
      assert.match(error.message, /large\.txt/);
      assert.match(error.message, /2097152/);
      assert.match(error.message, /1048576/);
      return true;
    });
    assert.equal(contentRead, false);
  } finally {
    fs.readSync = originalReadSync;
  }
});

test('ordinary AGENT.md remains available to discovery and audit', async t => {
  const root = createProject(t);
  fs.writeFileSync(path.join(root, 'AGENT.md'), '# Project instructions');

  const agent = new ProjectBuilderAgent({ projectRoot: root });
  const discovered = await agent.discover();
  const audit = await agent.audit();

  assert.deepEqual(discovered.instructions, ['AGENT.md']);
  assert.deepEqual(discovered.instructionSkips, []);
  assert.equal(audit.agentInstructions, '# Project instructions');
  assert.equal(audit.audit.instructionFileDetected, true);
});

test('readFile accepts an explicit larger per-call limit', t => {
  const root = createProject(t);
  const filePath = path.join(root, 'source.js');
  const source = Buffer.alloc(2 * 1024 * 1024, 0x61);
  fs.writeFileSync(filePath, source);
  const policy = new WorkspacePolicy({ allowedRoot: root, allowRead: true });

  assert.equal(policy.readFile('source.js', { maxBytes: 3 * 1024 * 1024 }).length, source.length);
});

test('readFile enforces the caller limit even when the file is below the default limit', t => {
  const root = createProject(t);
  fs.writeFileSync(path.join(root, 'small.txt'), Buffer.alloc(32, 0x61));
  const policy = new WorkspacePolicy({ allowedRoot: root, allowRead: true });

  assert.throws(
    () => policy.readFile('small.txt', { maxBytes: 16 }),
    error => error.code === 'WORKSPACE_FILE_TOO_LARGE' &&
      /32/.test(error.message) && /16/.test(error.message)
  );
});

test('hash-only reads process larger files without materializing their contents', t => {
  const crypto = require('node:crypto');
  const root = createProject(t);
  const source = Buffer.alloc(20 * 1024 * 1024, 0x61);
  fs.writeFileSync(path.join(root, 'large-source.js'), source);
  const policy = new WorkspacePolicy({ allowedRoot: root, allowRead: true });
  const originalReadSync = fs.readSync;
  let readCalls = 0;
  let maxReadLength = 0;

  fs.readSync = function (fd, buffer, offset, length, ...args) {
    readCalls += 1;
    maxReadLength = Math.max(maxReadLength, length);
    return originalReadSync.call(this, fd, buffer, offset, length, ...args);
  };

  try {
    const digest = policy.readFile('large-source.js', {
      maxBytes: 32 * 1024 * 1024,
      hashOnly: true
    });
    assert.equal(digest, crypto.createHash('sha256').update(source).digest('hex'));
    assert.ok(readCalls > 1, 'hash-only reads must consume the file through repeated descriptor reads');
    assert.ok(maxReadLength <= 64 * 1024, 'hash-only reads must remain within the fixed chunk size');
  } finally {
    fs.readSync = originalReadSync;
  }
});


test('hashFile defaults explicitly to the 256 MiB hash budget', async t => {
  const crypto = require('node:crypto');
  const FileWorkspace = require('../../../../../src/core/agent/project-builder/workspace/file-workspace');
  const root = createProject(t);
  const source = Buffer.alloc(2 * 1024 * 1024, 0x62);
  fs.writeFileSync(path.join(root, 'hash-default.bin'), source);
  let capturedOptions;
  const workspace = new FileWorkspace({
    policy: {
      readFile(relativePath, options) {
        capturedOptions = options;
        return crypto.createHash('sha256').update(source).digest('hex');
      }
    }
  });

  assert.equal(
    await workspace.hashFile('hash-default.bin'),
    crypto.createHash('sha256').update(source).digest('hex')
  );
  assert.equal(capturedOptions.maxBytes, 256 * 1024 * 1024);
  assert.equal(capturedOptions.hashOnly, true);
});

test('read policy rejects limits above the supported ceiling with a stable error', t => {
  const root = createProject(t);
  const policy = new WorkspacePolicy({ allowedRoot: root, allowRead: true });
  const unsupportedLimit = 256 * 1024 * 1024 + 1;

  assert.throws(() => policy.readFile('small.txt', { maxBytes: unsupportedLimit }), error => {
    assert.equal(error.code, 'WORKSPACE_READ_LIMIT_UNSUPPORTED');
    assert.match(error.message, new RegExp(String(unsupportedLimit)));
    assert.match(error.message, /268435456/);
    return true;
  });
});

test('oversized read errors expose only the relative workspace path', t => {
  const root = createProject(t);
  fs.writeFileSync(path.join(root, 'nested-large.txt'), Buffer.alloc(2 * 1024 * 1024, 0x61));
  const policy = new WorkspacePolicy({ allowedRoot: root, allowRead: true });

  assert.throws(() => policy.readFile('nested-large.txt'), error => {
    assert.equal(error.code, 'WORKSPACE_FILE_TOO_LARGE');
    assert.match(error.message, /nested-large\.txt/);
    assert.equal(error.message.includes(root), false);
    return true;
  });
});

test('audit records a hard-linked AGENT.md read rejection and continues', async t => {
  const root = createProject(t);
  fs.writeFileSync(path.join(root, 'AGENT.md'), '# Linked instructions');
  fs.linkSync(path.join(root, 'AGENT.md'), path.join(root, 'AGENT-copy.md'));

  const agent = new ProjectBuilderAgent({ projectRoot: root });
  const result = await agent.audit();

  assert.equal(result.agentInstructions, null);
  assert.ok(result.instructionSkips.some(skip =>
    skip.path === 'AGENT.md' &&
    skip.code === 'WORKSPACE_HARDLINK_DENIED' &&
    typeof skip.reason === 'string' &&
    skip.reason.length > 0
  ));
  assert.equal(result.audit.validWorkspace, true);
});

test('audit records an oversized AGENT.md read rejection and continues', async t => {
  const root = createProject(t);
  fs.writeFileSync(path.join(root, 'AGENT.md'), Buffer.alloc(1024 * 1024 + 1, 0x61));

  const agent = new ProjectBuilderAgent({ projectRoot: root });
  const result = await agent.audit();

  assert.equal(result.agentInstructions, null);
  assert.ok(result.instructionSkips.some(skip =>
    skip.path === 'AGENT.md' &&
    skip.code === 'WORKSPACE_FILE_TOO_LARGE' &&
    typeof skip.reason === 'string' &&
    skip.reason.length > 0
  ));
  assert.equal(result.audit.validWorkspace, true);
});

test('discovery trusts lstat regular-file metadata instead of dirent type hints', async t => {
  const ProjectDiscovery = require('../../../../../src/core/agent/project-builder/discovery/project-discovery');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-dirent-lstat-'));
  fs.writeFileSync(path.join(root, 'AGENT.md'), '# Instructions');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"lstat-project"}');
  fs.mkdirSync(path.join(root, '.git'));
  const policy = new WorkspacePolicy({ allowedRoot: root, allowRead: true });
  const workspace = {
    policy,
    list: async () => ['AGENT.md', 'package.json', '.git'].map(name => ({
      name,
      isFile: () => false,
      isDirectory: () => false,
      isSymbolicLink: () => false
    }))
  };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const discovered = await new ProjectDiscovery({ workspace }).discover();
  assert.deepEqual(discovered.instructions, ['AGENT.md']);
  assert.deepEqual(discovered.manifest.files, ['package.json']);
  assert.deepEqual(discovered.files, ['AGENT.md', 'package.json']);
  assert.deepEqual(discovered.instructionSkips, []);
  assert.equal(discovered.git.detected, true);
  assert.equal(discovered.git.type, 'directory');
});


test('modifier accepts a non-UTF-8 before-image using the canonical text hash', async t => {
  const crypto = require('node:crypto');
  const FileWorkspace = require('../../../../../src/core/agent/project-builder/workspace/file-workspace');
  const ProjectModifier = require('../../../../../src/core/agent/project-builder/modification/project-modifier');
  const root = createProject(t);
  const source = Buffer.from([0x66, 0x80, 0x6f, 0xff, 0x00, 0x74]);
  fs.writeFileSync(path.join(root, 'binary.dat'), source);
  const workspace = new FileWorkspace({
    policy: new WorkspacePolicy({ allowedRoot: root, allowRead: true, allowWrite: true })
  });
  const modifier = new ProjectModifier({ workspace });
  const expectedContentSha256 = crypto.createHash('sha256')
    .update(source.toString('utf8'))
    .digest('hex');

  const result = await modifier.apply({
    changes: [{
      action: 'update',
      path: 'binary.dat',
      content: 'updated text',
      expectedContentSha256
    }]
  });

  assert.equal(result.applied, true);
  assert.equal(await workspace.readText('binary.dat'), 'updated text');
});

test('discovery and audit never expose absolute paths from EACCES errors', async t => {
  const root = createProject(t);
  const agentPath = path.join(root, 'AGENT.md');
  fs.writeFileSync(agentPath, '# private instructions');
  const agent = new ProjectBuilderAgent({ projectRoot: root });
  const originalLstatSync = fs.lstatSync;

  fs.lstatSync = function (target, ...args) {
    if (target === agentPath) {
      const error = new Error(`EACCES: permission denied, lstat '${target}'`);
      error.code = 'EACCES';
      throw error;
    }
    return originalLstatSync.call(this, target, ...args);
  };
  try {
    const discovered = await agent.discover();
    const skip = discovered.instructionSkips.find(item => item.path === 'AGENT.md');
    assert.equal(skip.code, 'WORKSPACE_INSTRUCTION_UNAVAILABLE');
    assert.equal(skip.reason.includes(root), false);
    assert.equal(path.isAbsolute(skip.reason), false);
  } finally {
    fs.lstatSync = originalLstatSync;
  }

  const originalOpenSync = fs.openSync;
  fs.openSync = function (target, ...args) {
    if (target === agentPath) {
      const error = new Error(`EACCES: permission denied, open '${target}'`);
      error.code = 'EACCES';
      throw error;
    }
    return originalOpenSync.call(this, target, ...args);
  };
  try {
    const audited = await agent.audit();
    const skip = audited.instructionSkips.find(item => item.path === 'AGENT.md');
    assert.equal(skip.code, 'WORKSPACE_READ_DENIED');
    assert.equal(skip.reason.includes(root), false);
    assert.equal(skip.reason.includes(agentPath), false);
  } finally {
    fs.openSync = originalOpenSync;
  }
});


test('workspace read reports a stable not-found code without an absolute path', t => {
  const root = createProject(t);
  const policy = new WorkspacePolicy({ allowedRoot: root, allowRead: true });

  assert.throws(() => policy.readFile('missing.txt'), error => {
    assert.equal(error.code, 'WORKSPACE_READ_NOT_FOUND');
    assert.equal(error.message.includes(root), false);
    assert.equal(path.isAbsolute(error.message), false);
    return true;
  });
});

test('workspace read reports stable denied and generic failures without absolute paths', t => {
  const root = createProject(t);
  const filePath = path.join(root, 'private.txt');
  fs.writeFileSync(filePath, 'private');
  const policy = new WorkspacePolicy({ allowedRoot: root, allowRead: true });
  const originalOpenSync = fs.openSync;

  fs.openSync = function (target, ...args) {
    if (target === filePath) {
      const error = new Error(`EACCES: permission denied, open '${target}'`);
      error.code = 'EACCES';
      throw error;
    }
    return originalOpenSync.call(this, target, ...args);
  };

  try {
    assert.throws(() => policy.readFile('private.txt'), error => {
      assert.equal(error.code, 'WORKSPACE_READ_DENIED');
      assert.equal(error.message.includes(root), false);
      assert.equal(error.message.includes(filePath), false);
      assert.equal(path.isAbsolute(error.message), false);
      return true;
    });
  } finally {
    fs.openSync = originalOpenSync;
  }

  const notDirectoryPath = path.join(root, 'not-a-directory');
  fs.writeFileSync(notDirectoryPath, 'regular file');
  assert.throws(() => policy.readFile(path.join('not-a-directory', 'child.txt')), error => {
    assert.equal(error.code, 'WORKSPACE_READ_FAILED');
    assert.equal(error.message.includes(root), false);
    assert.equal(path.isAbsolute(error.message), false);
    return true;
  });
});

async function assertGitSymlinkIsDetectedWithoutFollowing(t, targetPath, symlinkType) {
  const root = createProject(t);
  const gitEntry = path.join(root, '.git');
  fs.symlinkSync(targetPath, gitEntry, symlinkType);
  const agent = new ProjectBuilderAgent({ projectRoot: root });
  const originalStatSync = fs.statSync;
  const originalOpenSync = fs.openSync;
  const originalReadFileSync = fs.readFileSync;
  const originalRealpathNative = fs.realpathSync.native;
  const forbiddenTargets = new Set([gitEntry, targetPath]);
  const assertNotFollowed = target => {
    if (typeof target === 'string' && forbiddenTargets.has(target)) {
      throw new Error('Project discovery must not follow or open the .git symlink');
    }
  };

  fs.statSync = function (target, ...args) {
    assertNotFollowed(target);
    return originalStatSync.call(this, target, ...args);
  };
  fs.openSync = function (target, ...args) {
    assertNotFollowed(target);
    return originalOpenSync.call(this, target, ...args);
  };
  fs.readFileSync = function (target, ...args) {
    assertNotFollowed(target);
    return originalReadFileSync.call(this, target, ...args);
  };
  fs.realpathSync.native = function (target, ...args) {
    assertNotFollowed(target);
    return originalRealpathNative.call(this, target, ...args);
  };

  try {
    const discovered = await agent.discover();
    assert.equal(discovered.git.detected, true);
    assert.equal(discovered.git.type, 'symlink');
  } finally {
    fs.statSync = originalStatSync;
    fs.openSync = originalOpenSync;
    fs.readFileSync = originalReadFileSync;
    fs.realpathSync.native = originalRealpathNative;
  }
}

test('discovery detects a valid .git symlink without following or opening it', async t => {
  const target = path.join(os.tmpdir(), `orient-git-target-${process.pid}-${Date.now()}`);
  fs.mkdirSync(target);
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  await assertGitSymlinkIsDetectedWithoutFollowing(t, target, 'dir');
});

test('discovery detects a broken .git symlink without following or opening it', async t => {
  const target = path.join(os.tmpdir(), `orient-missing-git-target-${process.pid}-${Date.now()}`);
  await assertGitSymlinkIsDetectedWithoutFollowing(t, target, 'dir');
});
