'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const JsonPersistence = require('../../src/infrastructure/persistence/json-persistence');
const { makeScope, seed, commit, checkCommitted, temporaryRoot } = require('../helpers/approval-step-start-fixture');

async function crashJson(root, fixture) {
  const persistence = new JsonPersistence({ rootDir: root });
  const save = persistence.checkpoints.save.bind(persistence.checkpoints);
  persistence.checkpoints.save = (...args) => {
    save(...args);
    process.kill(process.pid, 'SIGKILL');
  };
  await commit(persistence, fixture);
  throw new Error('The verification child did not stop inside the prepared journal');
}

if (process.argv[2] === 'crash-json') {
  crashJson(process.argv[3], JSON.parse(process.argv[4])).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  test('JSON version 2 restores both writes after the checkpoint process is killed', { timeout: 15000 }, async t => {
    const root = temporaryRoot(t);
    const persisted = new JsonPersistence({ rootDir: root });
    const fixture = await seed(persisted);
    const child = fork(__filename, ['crash-json', root, JSON.stringify(fixture)], { execArgv: [] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const [code, signal] = await once(child, 'exit');
    assert.equal(code, null);
    assert.equal(signal, 'SIGKILL');
    const journalPath = path.join(root, 'execution-aggregate-journal.json');
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    const { approvalId } = fixture.approvalConsumption;
    const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
    assert.equal(read('approvals.json')[approvalId].used, true);
    assert.ok(read('checkpoints.json')[fixture.snapshot.executionId]);

    const recovered = new JsonPersistence({ rootDir: root });
    assert.equal((await recovered.approvals.findById(approvalId, makeScope())).used, false,
      'recovery must restore the approval to unused');
    assert.equal(await recovered.checkpoints.findLatest(fixture.snapshot.executionId, makeScope()), null);
    assert.equal(journal.version, 2);
    assert.equal(journal.state, 'prepared');
    for (const name of ['approvals.json', 'checkpoints.json']) {
      assert.ok(journal.beforeImages.some(entry => entry.name === name));
    }
    assert.equal(fs.existsSync(journalPath), false);
    await commit(recovered, fixture);
    await checkCommitted(recovered, fixture);
  });
}
