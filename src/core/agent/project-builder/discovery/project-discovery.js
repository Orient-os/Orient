const fs = require('node:fs');
const path = require('node:path');
const {
  detectManifest,
  MANIFESTS
} = require('./project-manifest');

class ProjectDiscovery {
  constructor({ workspace }) {
    if (!workspace) {
      throw new TypeError('workspace is required');
    }

    this.workspace = workspace;
  }

  async discover() {
    const entries = await this.workspace.list('.');
    const projectRoot = this.workspace.policy.assertRead('.');
    const candidateNames = new Set([
      ...MANIFESTS.map(([name]) => name),
      'AGENT.md'
    ]);
    const regularFiles = [];
    const instructionSkips = [];

    for (const entry of entries) {
      if (!candidateNames.has(entry.name)) continue;

      let stats;
      try {
        stats = fs.lstatSync(path.join(projectRoot, entry.name));
      } catch (error) {
        if (entry.name === 'AGENT.md') {
          instructionSkips.push({
            path: entry.name,
            code: error.code === 'ENOENT' ? 'WORKSPACE_FILE_CHANGED' : 'WORKSPACE_INSTRUCTION_UNAVAILABLE',
            reason: error.message
          });
        }
        continue;
      }

      if (!entry.isFile() || !stats.isFile() || stats.isSymbolicLink()) {
        if (entry.name === 'AGENT.md') {
          const code = stats.isSymbolicLink()
            ? 'WORKSPACE_SYMLINK_DENIED'
            : 'WORKSPACE_FILE_TYPE_UNSUPPORTED';
          instructionSkips.push({
            path: entry.name,
            code,
            reason: stats.isSymbolicLink()
              ? 'Symbolic links are not accepted as project instructions.'
              : 'Project instructions must be a regular file.'
          });
        }
        continue;
      }

      regularFiles.push(entry);
    }

    const manifest = detectManifest(regularFiles);
    const instructions = regularFiles.some(entry => entry.name === 'AGENT.md')
      ? ['AGENT.md']
      : [];
    const files = entries
      .filter(entry => entry.isFile())
      .map(entry => entry.name)
      .sort();
    const gitEntry = entries.find(entry => entry.name === '.git');

    return {
      projectRoot,
      manifest,
      detectedStack: manifest.stack,
      files,
      instructions,
      instructionSkips,
      git: {
        detected: Boolean(gitEntry),
        type: gitEntry
          ? (gitEntry.isDirectory() ? 'directory' : 'file')
          : null
      }
    };
  }
}

module.exports = ProjectDiscovery;
