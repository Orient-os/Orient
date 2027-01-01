'use strict';

const fs = require('node:fs');
const path = require('node:path');

function failUnsafeRecoveryLink(link, cause) {
  throw Object.assign(new Error(
    'A symbolic link blocks safe recovery-directory inspection. Preserve a complete copy of the repository data and owner data. Do not delete or rename the link or any recovery journal; stop ORIENT and inspect the path before retrying recovery: ' + link,
    { cause }
  ), { code: 'BACKUP_RECOVERY_DIRECTORY_UNSAFE' });
}

function readRecoveryDirectoryNames(directory) {
  // Distinguish a fresh, absent directory from an existing path whose
  // enumeration fails (including a dangling link or a disappearing directory).
  let absentBeforeRead = false;
  let before;
  try { before = fs.lstatSync(directory); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    absentBeforeRead = true;
  }
  let names;
  try { names = fs.readdirSync(directory); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (before?.isSymbolicLink()) failUnsafeRecoveryLink(directory, error);
    if (!absentBeforeRead) throw error;
    // Confirm the missing path leads to a real existing directory, not a
    // dangling link in the path. Do not create a directory or recover/delete.
    let current = directory;
    while (true) {
      let stat;
      try { stat = fs.lstatSync(current); }
      catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
      if (stat) {
        if (stat.isSymbolicLink()) failUnsafeRecoveryLink(current, error);
        if (current !== directory && stat.isDirectory()) return [];
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
  return names;
}

module.exports = { readRecoveryDirectoryNames };
