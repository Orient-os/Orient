'use strict';

// Optional Linux diagnostic for #554. Use an ext4 TMPDIR to exercise the
// native lookup window. No timings or failure rates are CI assertions.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const SqliteDatabase = require('../src/infrastructure/persistence/sqlite/sqlite-database');

const rounds = 3000;
const writer = String.raw`
  const { DatabaseSync } = require('node:sqlite');
  let db;
  process.on('message', command => {
    if (command === 'open') {
      db = new DatabaseSync(process.argv[1]);
      db.prepare('SELECT MAX(version) FROM schema_migrations').get();
      process.send('open');
    } else {
      db.close();
      process.send('closed');
    }
  });
`;

function run() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-close-probe-'));
  const file = path.join(directory, 'local.db');
  let child;
  try {
    // Run only the pre-open filesystem check. A live second connection
    // would prevent the last writer from removing its sidecars.
    const checker = new SqliteDatabase(file);
    checker.close();
    child = spawn(process.execPath, ['-e', writer, file], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    let completed = 0, checks = 0, disappearances = 0, failure;
    const watchdog = setTimeout(() => child.kill(), 60000);
    watchdog.unref();
    child.on('error', error => {
      failure = error;
      if (!child.pid) {
        clearTimeout(watchdog);
        fs.rmSync(directory, { recursive: true, force: true });
        throw error;
      }
    });
    child.on('message', message => {
      if (failure) return;
      try {
        if (message === 'open') {
          // Do not allow a second open until all checks on this close end.
          child.send('close');
          for (let count = 0; count < 24; count++) {
            checks++;
            try { checker.assertSidecarsSecure(); }
            catch (error) {
              if (error.code !== 'SQLITE_SIDECAR_DISAPPEARED') throw error;
              disappearances++;
            }
          }
        } else if (message === 'closed') {
          if (++completed < rounds) child.send('open');
          else child.disconnect();
        }
      } catch (error) {
        failure = error;
        child.kill();
      }
    });
    child.on('exit', code => {
      clearTimeout(watchdog);
      fs.rmSync(directory, { recursive: true, force: true });
      console.log(JSON.stringify({ completed, checks, disappearances }));
      if (failure) throw failure;
      if (code !== 0 || completed !== rounds || disappearances) process.exitCode = 1;
    });
    child.send('open');
  } finally {
    if (!child) fs.rmSync(directory, { recursive: true, force: true });
  }
}

run();
