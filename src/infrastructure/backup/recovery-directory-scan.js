'use strict';

const fs = require('node:fs');
const path = require('node:path');

function readRecoveryDirectoryNames(directory) {
  // Distinguish a fresh, absent directory from an existing path whose
  // enumeration fails (including a dangling link or a disappearing directory).
  let absentBeforeRead = false;
  try { fs.lstatSync(directory); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    absentBeforeRead = true;
  }
  let names;
  try { names = fs.readdirSync(directory); }
  catch (error) {
    if (error.code !== 'ENOENT' || !absentBeforeRead) throw error;
    // Confirm the missing path leads to a real existing directory, not a
    // dangling link in the path. Do not create a directory or recover/delete.
    let current = directory;
    while (true) {
      let stat;
      try { stat = fs.lstatSync(current); }
      catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
      if (stat) {
        if (current !== directory && stat.isDirectory() && !stat.isSymbolicLink()) return [];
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
