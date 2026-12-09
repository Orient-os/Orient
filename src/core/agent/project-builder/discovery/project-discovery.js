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
    const files = [];
    const instructionSkips = [];
    let gitType = null;

    for (const entry of entries) {
      let stats;
      try {
        stats = fs.lstatSync(path.join(projectRoot, entry.name));
      } catch {
        if (entry.name === 'AGENT.md') {
          instructionSkips.push({
            path: entry.name,
            code: 'WORKSPACE_INSTRUCTION_UNAVAILABLE',
            reason: 'Project instruction metadata could not be inspected safely.'
          });
        }
        continue;
      }

      if (stats.isFile() && !stats.isSymbolicLink()) {
        files.push(entry.name);
        if (candidateNames.has(entry.name)) regularFiles.push(entry);
      } else if (entry.name === 'AGENT.md') {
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

      if (entry.name === '.git') {
        if (stats.isSymbolicLink()) gitType = 'symlink';
        else if (stats.isDirectory()) gitType = 'directory';
        else if (stats.isFile()) gitType = 'file';
      }
    }

    const manifest = detectManifest(regularFiles);
    const instructions = regularFiles.some(entry => entry.name === 'AGENT.md')
      ? ['AGENT.md']
      : [];
    files.sort();

    return {
      projectRoot,
      manifest,
      detectedStack: manifest.stack,
      files,
      instructions,
      instructionSkips,
      git: {
        detected: gitType !== null,
        type: gitType
      }
    };
  }
}

module.exports = ProjectDiscovery;
