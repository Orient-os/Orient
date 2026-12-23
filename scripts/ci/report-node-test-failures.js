'use strict';

const path = require('node:path');

function escapeMessage(value) {
  return String(value).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function sourceLocation({ file, line, column }) {
  if (!file) return '';
  const relativePath = path.relative(process.env.GITHUB_WORKSPACE || process.cwd(), file);
  if (!relativePath || relativePath === '..' || relativePath.startsWith('..' + path.sep) ||
      path.isAbsolute(relativePath)) return '';

  const escapedFile = escapeMessage(relativePath).replaceAll(',', '%2C').replaceAll(':', '%3A');
  const properties = ['file=' + escapedFile];
  if (Number.isInteger(line) && line > 0) properties.push('line=' + line);
  if (Number.isInteger(column) && column > 0) properties.push('col=' + column);
  return ' ' + properties.join(',');
}

module.exports = async function* reportNodeTestFailures(events) {
  for await (const { type, data } of events) {
    if (type !== 'test:fail' || data.skip || data.todo) continue;
    // Node also emits a failure for the parent of a failed subtest.
    // The subtest's own event already has the relevant name and location.
    if (data.details?.error?.failureType === 'subtestsFailed') continue;
    yield '::error' + sourceLocation(data) + '::' + escapeMessage(data.name) + '\n';
  }
};
