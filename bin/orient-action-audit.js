#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { resolveOwnerDataRoot } = require('../src/core/config/owner-data-root');
const ActionAuditLedger = require('../src/infrastructure/security/action-audit-ledger');

async function main() {
  const [command, ...options] = process.argv.slice(2);
  const file = options[0] && !options[0].startsWith('--') ? options.shift() : null;
  const [flag, checkpointFile] = options;
  if (!['verify', 'export', 'checkpoint'].includes(command) ||
      (options.length && (command !== 'verify' || options.length !== 2 || flag !== '--checkpoint' || !checkpointFile))) {
    process.stderr.write('Usage: npm run orient-action-audit -- <verify|export|checkpoint> [agent-actions.jsonl] [--checkpoint checkpoint.json]\n');
    process.exitCode = 2;
    return;
  }

  const projectRoot = path.resolve(__dirname, '..');
  const ledger = new ActionAuditLedger(file || ActionAuditLedger.runtimeFile({
    projectRoot, ownerDataRoot: resolveOwnerDataRoot({ repoRoot: projectRoot })
  }));
  if (command === 'export') {
    process.stdout.write(await ledger.export());
    return;
  }
  if (command === 'checkpoint') {
    process.stdout.write(JSON.stringify(await ledger.checkpoint()) + '\n');
    return;
  }
  const checkpoint = checkpointFile && JSON.parse(await fs.readFile(checkpointFile, 'utf8'));
  if (checkpointFile && (!checkpoint || typeof checkpoint !== 'object')) {
    throw new Error('Invalid checkpoint');
  }
  const result = await ledger.verify(checkpoint);
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!result.ok) process.exitCode = 1;
}

main().catch(() => {
  process.stderr.write('Action audit could not be read or verified.\n');
  process.exitCode = 1;
});
