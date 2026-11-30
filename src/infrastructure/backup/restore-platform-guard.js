'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const PROC_FILES = Object.freeze(['sys/kernel/ostype', 'version', 'self/mountinfo', '1/mountinfo']);
const ENV_MARKERS = Object.freeze([
  'ANDROID_ROOT', 'ANDROID_DATA', 'ANDROID_ART_ROOT', 'ANDROID_I18N_ROOT',
  'ANDROID_RUNTIME_ROOT', 'TERMUX_VERSION', 'PROOT_ROOT', 'PROOT_TMP_DIR',
  'PROOT_LOADER', 'PROOT_LOADER_PATH', 'PROOT_LOADER_32', 'PROOT_LOADER_64',
  'PROOT_NO_SECCOMP'
]);
const PATH_MARKERS = Object.freeze([
  'system', 'apex', 'data/data/com.termux', 'data/user/0/com.termux',
  'usr/bin/proot', 'usr/bin/proot-distro', 'bin/proot', 'usr/local/bin/proot'
]);
const MAX_PROC_BYTES = 128 * 1024;

function unsupported(reason) {
  return { supported: false, reason };
}

function readProcFile(fsImpl, procRoot, relativePath) {
  const filePath = path.join(procRoot, relativePath);
  const constants = fsImpl.constants || fs.constants;
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let descriptor;
  try {
    descriptor = fsImpl.openSync(filePath, flags);
    const stat = fsImpl.fstatSync(descriptor);
    if (!stat.isFile()) throw new Error('proc metadata is not a regular file');
    // procfs commonly reports st_size === 0 even when the file yields content.
    // Read at most MAX_PROC_BYTES + 1 without trusting st_size or reopening the path.
    const chunks = [];
    let total = 0;
    while (total <= MAX_PROC_BYTES) {
      const chunk = Buffer.alloc(Math.min(16 * 1024, MAX_PROC_BYTES + 1 - total));
      const count = fsImpl.readSync(descriptor, chunk, 0, chunk.length, null);
      if (count === 0) break;
      chunks.push(chunk.subarray(0, count));
      total += count;
    }
    if (!total || total > MAX_PROC_BYTES) throw new Error('proc metadata is empty or exceeds its fixed bound');
    const value = Buffer.concat(chunks, total).toString('utf8').trim();
    if (!value) throw new Error('proc metadata is empty');
    return value;
  } finally {
    if (descriptor !== undefined) fsImpl.closeSync(descriptor);
  }
}

function inspectRestorePlatform({
  platform = process.platform,
  env = process.env,
  rootPath = '/',
  fsImpl = fs,
  kernelRelease = os.release()
} = {}) {
  if (platform !== 'linux') return unsupported('non-linux-platform');

  for (const name of ENV_MARKERS) {
    if (typeof env[name] === 'string' && env[name].trim()) {
      return unsupported('android-termux-or-proot-environment-marker');
    }
  }
  const prefix = typeof env.PREFIX === 'string' ? env.PREFIX.toLowerCase() : '';
  if (prefix.includes('/com.termux') || prefix.includes('/termux/')) {
    return unsupported('termux-prefix-marker');
  }
  const preload = typeof env.LD_PRELOAD === 'string' ? env.LD_PRELOAD.toLowerCase() : '';
  if (preload.includes('proot') || preload.includes('termux')) {
    return unsupported('runtime-preload-marker');
  }

  const procRoot = path.join(rootPath, 'proc');
  let proc;
  try {
    proc = Object.create(null);
    for (const relativePath of PROC_FILES) {
      proc[relativePath] = readProcFile(fsImpl, procRoot, relativePath);
    }
  } catch {
    return unsupported('proc-metadata-missing-or-unsafe');
  }

  if (proc['sys/kernel/ostype'] !== 'Linux' ||
      typeof kernelRelease !== 'string' || !kernelRelease.trim() ||
      !proc.version.toLowerCase().includes(kernelRelease.toLowerCase())) {
    return unsupported('kernel-metadata-inconsistent');
  }

  const evidence = [proc.version, proc['self/mountinfo'], proc['1/mountinfo']].join('\n').toLowerCase();
  if (/(android|termux|proot|\/apex(?:\/|\s)|\/system(?:\/|\s)|\/data\/data\/com\.termux|\/data\/user\/0\/com\.termux)/i.test(evidence)) {
    return unsupported('android-termux-or-proot-proc-marker');
  }

  for (const relativePath of ['self/mountinfo', '1/mountinfo']) {
    const hasRootMount = proc[relativePath].split('\n').some(line => {
      const fields = line.split(' ');
      return fields.length > 5 && fields[4] === '/';
    });
    if (!hasRootMount) return unsupported('proc-mount-namespace-ambiguous');
  }

  for (const relativePath of PATH_MARKERS) {
    try {
      fsImpl.lstatSync(path.join(rootPath, relativePath));
      return unsupported('android-or-proot-filesystem-marker');
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        return unsupported('filesystem-marker-inspection-ambiguous');
      }
    }
  }

  return { supported: true, reason: 'linux-kernel-and-proc-evidence-consistent' };
}

function assertRestorePlatformSupported(options) {
  const result = inspectRestorePlatform(options);
  if (!result.supported) {
    const error = new Error(
      'User Data Restore v1 supports native Linux only. Conservative environment detection rejected this runtime (' +
      result.reason + '). This detection is not proof against spoofing. No files were read or changed.'
    );
    error.code = 'BACKUP_PLATFORM_UNSUPPORTED';
    throw error;
  }
}

module.exports = { inspectRestorePlatform, assertRestorePlatformSupported };
