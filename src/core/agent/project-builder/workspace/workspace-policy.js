const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { StringDecoder } = require('node:string_decoder');
const { normalizeResourceLimits } = require('./resource-limit-policy');

const DEFAULT_MAX_READ_BYTES = 1024 * 1024;
const MAX_READ_CEILING = 256 * 1024 * 1024;

class WorkspacePolicy {
  constructor({
    allowedRoot,
    allowRead = true,
    allowWrite = false,
    allowCommands = false,
    allowGit = false,
    deniedCommands = [],
    allowedCommands = [],
    maxOutput = 20000,
    timeoutMs = 30000,
    environment = {},
    resourceLimits = {}
  } = {}) {
    if (!allowedRoot || typeof allowedRoot !== 'string') {
      throw new TypeError('allowedRoot is required');
    }

    this.allowedRoot = path.resolve(allowedRoot);
    fs.mkdirSync(this.allowedRoot, { recursive: true });
    this.realAllowedRoot = fs.realpathSync.native(this.allowedRoot);
    this.allowRead = allowRead === true;
    this.allowWrite = allowWrite === true;
    this.allowCommands = allowCommands === true;
    this.allowGit = allowGit === true;
    this.deniedCommands = new Set(deniedCommands.map(String));
    this.allowedCommands = new Set(allowedCommands.map(String));
    this.maxOutput = Number.isFinite(maxOutput) && maxOutput > 0
      ? maxOutput
      : 20000;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : 30000;
    this.resourceLimits = normalizeResourceLimits({
      maxOutputBytes: Math.max(1, Math.floor(this.maxOutput)),
      ...resourceLimits
    });
    this.environment = Object.freeze(
      Object.fromEntries(
        Object.entries(environment || {}).map(([key, value]) => [
          String(key),
          String(value)
        ])
      )
    );
  }

  resolve(relativePath = '.') {
    if (typeof relativePath !== 'string') {
      throw new TypeError('path must be a string');
    }

    const resolved =
      path.resolve(this.allowedRoot, relativePath);

    if (
      resolved !== this.allowedRoot &&
      !resolved.startsWith(`${this.allowedRoot}${path.sep}`)
    ) {
      throw new Error('Workspace path escapes allowed root');
    }

    let probe = resolved;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }

    const realProbe = fs.realpathSync.native(probe);
    if (
      realProbe !== this.realAllowedRoot &&
      !realProbe.startsWith(`${this.realAllowedRoot}${path.sep}`)
    ) {
      throw new Error('Workspace path escapes allowed root');
    }

    return resolved;
  }

  assertRead(relativePath = '.') {
    if (!this.allowRead) {
      throw new Error(
        'Workspace read access is denied'
      );
    }

    return this.resolve(relativePath);
  }

  readFile(relativePath, { maxBytes = DEFAULT_MAX_READ_BYTES, hashOnly = false } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new TypeError('maxBytes must be a positive safe integer');
    }
    if (maxBytes > MAX_READ_CEILING) {
      const unsupported = new Error(
        `Workspace read limit ${maxBytes} bytes exceeds the supported ceiling of ${MAX_READ_CEILING} bytes`
      );
      unsupported.code = 'WORKSPACE_READ_LIMIT_UNSUPPORTED';
      throw unsupported;
    }
    if (typeof hashOnly !== 'boolean') {
      throw new TypeError('hashOnly must be a boolean');
    }
    const resolved = this.assertRead(relativePath);
    const displayPath = path.relative(this.allowedRoot, resolved) || '.';
    let fd;

    try {
      fd = fs.openSync(
        resolved,
        fs.constants.O_RDONLY |
          fs.constants.O_NOFOLLOW |
          fs.constants.O_NONBLOCK
      );
    } catch (error) {
      if (error.code === 'ELOOP') {
        const denied = new Error('Workspace read target is a symbolic link and is denied');
        denied.code = 'WORKSPACE_SYMLINK_DENIED';
        throw denied;
      }
      if (error.code === 'ENOENT') {
        const missing = new Error('Workspace read target was not found');
        missing.code = 'WORKSPACE_READ_NOT_FOUND';
        throw missing;
      }
      if (error.code === 'EACCES') {
        const denied = new Error('Workspace read access was denied');
        denied.code = 'WORKSPACE_READ_DENIED';
        throw denied;
      }
      const failed = new Error('Workspace read could not be completed safely');
      failed.code = 'WORKSPACE_READ_FAILED';
      throw failed;
    }

    try {
      const stats = fs.fstatSync(fd);
      if (!stats.isFile()) {
        const unsupported = new Error('Workspace read target must be a regular file');
        unsupported.code = 'WORKSPACE_FILE_TYPE_UNSUPPORTED';
        throw unsupported;
      }
      if (stats.nlink !== 1) {
        const denied = new Error('Workspace read target must be a single-link regular file');
        denied.code = 'WORKSPACE_HARDLINK_DENIED';
        throw denied;
      }
      if (stats.size > maxBytes) {
        const tooLarge = new Error(
          `Workspace read target exceeds the ${maxBytes} byte limit (${stats.size} bytes): ${displayPath}`
        );
        tooLarge.code = 'WORKSPACE_FILE_TOO_LARGE';
        throw tooLarge;
      }

      if (process.platform === 'linux') {
        const openedPath = fs.readlinkSync(`/proc/self/fd/${fd}`);
        const relative = path.relative(this.realAllowedRoot, openedPath);
        if (
          relative === '..' ||
          relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative)
        ) {
          const denied = new Error('Workspace read target resolves outside the allowed root');
          denied.code = 'WORKSPACE_PATH_FORBIDDEN';
          throw denied;
        }
      }

      const hash = hashOnly ? crypto.createHash('sha256') : null;
      const decoder = hashOnly ? new StringDecoder('utf8') : null;
      const chunks = hashOnly ? null : [];
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
      let totalBytes = 0;
      let position = 0;
      let bytesRead;

      while (true) {
        const remainingWithOverflowByte = maxBytes - totalBytes + 1;
        const readLength = Math.min(buffer.length, remainingWithOverflowByte);
        bytesRead = fs.readSync(fd, buffer, 0, readLength, position);
        if (bytesRead === 0) break;

        totalBytes += bytesRead;
        if (totalBytes > maxBytes) {
          const tooLarge = new Error(
            `Workspace read target exceeds the ${maxBytes} byte limit (at least ${totalBytes} bytes): ${displayPath}`
          );
          tooLarge.code = 'WORKSPACE_FILE_TOO_LARGE';
          throw tooLarge;
        }

        const chunk = buffer.subarray(0, bytesRead);
        if (hashOnly) hash.update(decoder.write(chunk));
        else chunks.push(Buffer.from(chunk));
        position += bytesRead;
      }

      if (hashOnly) {
        hash.update(decoder.end());
        return hash.digest('hex');
      }
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  }

  _assertNoSymlinkComponents(resolved) {
    let current = this.allowedRoot;
    const relative = path.relative(this.allowedRoot, resolved);
    const parts = relative ? relative.split(path.sep) : [];

    for (const part of parts) {
      current = path.join(current, part);
      let stats;
      try {
        stats = fs.lstatSync(current);
      } catch (error) {
        if (error.code === 'ENOENT') break;
        throw error;
      }
      if (stats.isSymbolicLink()) {
        throw new Error(
          'Workspace write path contains a symbolic link and is denied'
        );
      }
    }
  }

  assertWrite(relativePath) {
    if (!this.allowWrite) {
      throw new Error(
        'Workspace write access is denied'
      );
    }

    const resolved = this.resolve(relativePath);
    this._assertNoSymlinkComponents(resolved);

    if (fs.existsSync(resolved)) {
      const stats = fs.lstatSync(resolved);
      if (stats.isSymbolicLink()) {
        throw new Error(
          'Workspace write target is a symbolic link and is denied'
        );
      }
      if (stats.isFile() && stats.nlink > 1) {
        throw new Error(
          'Workspace write target is a hardlink and is denied'
        );
      }
    }

    return resolved;
  }

  _openParentDirectory(resolved, { createMissing = false } = {}) {
    if (process.platform !== 'linux') return null;

    const rootFlags =
      fs.constants.O_RDONLY |
      fs.constants.O_DIRECTORY |
      fs.constants.O_NOFOLLOW;

    let fd = fs.openSync(this.realAllowedRoot, rootFlags);

    try {
      const relative = path.relative(this.realAllowedRoot, resolved);
      const parts = relative.split(path.sep).filter(Boolean);
      const parents = parts.slice(0, -1);

      for (const part of parents) {
        const candidate = `/proc/self/fd/${fd}/${part}`;

        if (createMissing) {
          try {
            fs.mkdirSync(candidate, { mode: 0o700 });
          } catch (error) {
            if (error.code !== 'EEXIST') throw error;
          }
        }

        const nextFd = fs.openSync(candidate, rootFlags);
        fs.closeSync(fd);
        fd = nextFd;
      }

      return {
        fd,
        path: `/proc/self/fd/${fd}`,
        basename: path.basename(resolved)
      };
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }

  _existingFileMetadata(targetPath) {
    if (process.platform === 'linux') {
      let fd;
      try {
        fd = fs.openSync(
          targetPath,
          fs.constants.O_RDONLY |
            fs.constants.O_NOFOLLOW |
            fs.constants.O_NONBLOCK
        );
        const stats = fs.fstatSync(fd);
        if (!stats.isFile() || stats.nlink !== 1) {
          const error = new Error('Workspace write target must be a single-link regular file');
          error.code = 'WORKSPACE_FILE_TYPE_UNSUPPORTED';
          throw error;
        }
        return { type: 'regular', mode: stats.mode & 0o777 };
      } catch (error) {
        if (error.code === 'ENOENT') return { type: 'absent', mode: null };
        if (error.code === 'ELOOP') {
          const invalid = new Error('Workspace write target is a symbolic link and is denied');
          invalid.code = 'WORKSPACE_SYMLINK_DENIED';
          throw invalid;
        }
        throw error;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }

    let stats;
    try {
      stats = fs.lstatSync(targetPath);
    } catch (error) {
      if (error.code === 'ENOENT') return { type: 'absent', mode: null };
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) {
      const error = new Error('Workspace write target must be a single-link regular file');
      error.code = 'WORKSPACE_FILE_TYPE_UNSUPPORTED';
      throw error;
    }
    return { type: 'regular', mode: stats.mode & 0o777 };
  }

  getFileMetadata(relativePath) {
    const resolved = this.assertWrite(relativePath);
    if (process.platform !== 'linux') {
      return this._existingFileMetadata(resolved);
    }
    const parent = this._openParentDirectory(resolved);
    try {
      return this._existingFileMetadata(parent.path + '/' + parent.basename);
    } finally {
      fs.closeSync(parent.fd);
    }
  }

  writeFile(relativePath, content) {
    if (typeof content !== 'string') {
      throw new TypeError('Workspace file content must be a string');
    }

    const resolved = this.assertWrite(relativePath);

    if (process.platform !== 'linux') {
      const metadata = this._existingFileMetadata(resolved);
      const mode = metadata.type === 'regular' ? metadata.mode : 0o600;
      const parent = path.dirname(resolved);
      fs.mkdirSync(parent, { recursive: true });
      const temp = `${resolved}.orient-tmp-${process.pid}-${Date.now()}`;
      const fd = fs.openSync(
        temp,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          fs.constants.O_NOFOLLOW,
        0o600
      );
      try {
        fs.writeFileSync(fd, content, 'utf8');
        fs.fchmodSync(fd, mode);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, resolved);
      return resolved;
    }

    const parent = this._openParentDirectory(resolved, {
      createMissing: true
    });
    const tempName =
      `.orient-write-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const tempPath = `${parent.path}/${tempName}`;
    const targetPath = `${parent.path}/${parent.basename}`;
    const metadata = this._existingFileMetadata(targetPath);
    const mode = metadata.type === 'regular' ? metadata.mode : 0o600;
    let tempFd = null;

    try {
      tempFd = fs.openSync(
        tempPath,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          fs.constants.O_NOFOLLOW,
        0o600
      );
      fs.writeFileSync(tempFd, content, 'utf8');
      fs.fchmodSync(tempFd, mode);
      fs.fsyncSync(tempFd);
      fs.closeSync(tempFd);
      tempFd = null;
      fs.renameSync(tempPath, targetPath);
      return resolved;
    } finally {
      if (tempFd !== null) fs.closeSync(tempFd);
      try {
        fs.unlinkSync(tempPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      fs.closeSync(parent.fd);
    }
  }

  removeFile(relativePath) {
    const resolved = this.assertWrite(relativePath);

    if (process.platform !== 'linux') {
      fs.unlinkSync(resolved);
      return resolved;
    }

    const parent = this._openParentDirectory(resolved);
    try {
      fs.unlinkSync(`${parent.path}/${parent.basename}`);
      return resolved;
    } finally {
      fs.closeSync(parent.fd);
    }
  }

  assertCommand(command) {
    if (!this.allowCommands) {
      throw new Error(
        'Workspace command execution is denied'
      );
    }

    const executable =
      String(command || '')
        .trim()
        .split(/\s+/)[0];

    if (!executable) {
      throw new Error('Command is required');
    }

    const executableName =
      path.basename(executable);

    if (
      this.allowedCommands.size === 0 ||
      !(
        this.allowedCommands.has(executable) ||
        this.allowedCommands.has(executableName)
      )
    ) {
      throw new Error(
        `Command "${executable}" is not allowed`
      );
    }

    if (this.deniedCommands.has(executable)) {
      throw new Error(
        `Command "${executable}" is denied`
      );
    }

    if (
      !this.allowGit &&
      (executable === 'git' ||
       executable.endsWith('/git'))
    ) {
      throw new Error(
        'Git command execution is denied'
      );
    }

    return executable;
  }
}

WorkspacePolicy.DEFAULT_MAX_READ_BYTES = DEFAULT_MAX_READ_BYTES;
WorkspacePolicy.MAX_READ_BYTES = DEFAULT_MAX_READ_BYTES;
WorkspacePolicy.MAX_READ_CEILING = MAX_READ_CEILING;

module.exports = WorkspacePolicy;
