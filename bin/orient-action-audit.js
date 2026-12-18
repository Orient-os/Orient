#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { resolveOwnerDataRoot } = require('../src/core/config/owner-data-root');
const ActionAuditLedger = require('../src/infrastructure/security/action-audit-ledger');

async function main() {
  const [command, file, extra] = process.argv.slice(2);
  if (extra || !['verify', 'export'].includes(command)) {
    process.stderr.write('Usage: npm run orient-action-audit -- <verify|export> [agent-actions.jsonl]\n');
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
  const result = await ledger.verify();
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!result.ok) process.exitCode = 1;
}

main().catch(() => {
  process.stderr.write('Action audit could not be read or verified.\n');
  process.exitCode = 1;
});
