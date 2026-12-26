'use strict';

// The open text format avoids an irreversible schema migration. A list is
// a normal editable file. Renaming or deleting it removes it from its day.
const LIMIT = 250;
const titleFor = (date) => 'ORIENT · ' + date;
function validDate(s) {
  if (typeof s !== 'string' || !/^20\d\d-\d\d-\d\d$/.test(s)) return false;
  const time = Date.parse(s + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === s;
}
function parseList(input, creating = false) {
  if (typeof input !== 'string' || input.length > 8000 || input.includes('\r')) return null;
  const rows = input.split('\n');
  if (rows.length > LIMIT) return null;
  const result = [];
  for (const row of rows) {
    const mark = row.slice(0, 2);
    if (mark !== '☐ ' && (creating || mark !== '☑ ')) return null;
    const text = row.slice(2);
    if (!text.trim()) return null;
    result.push({ text, done: mark === '☑ ' });
  }
  return result;
}
function readDay(items, date) {
  const lists = [];
  let count = 0,
    truncated = false;
  for (const item of items) {
    if (item.title !== titleFor(date)) continue;
    const entries = parseList(item.input);
    if (!entries) continue;
    if (count + entries.length > LIMIT) {
      truncated = true;
      continue;
    }
    count += entries.length;
    lists.push({ id: item.id, title: item.title, revision: item.revision, entries });
  }
  return { items: lists, count, truncated };
}
function alreadyAdded(lists, input) {
  const rows = parseList(input, true);
  return lists.some(
    (list) => list.entries.length === rows.length && list.entries.every((e, i) => e.text === rows[i].text)
  );
}
function toggle(item, index, checked) {
  if (!item.title.startsWith('ORIENT · ') || !validDate(item.title.slice('ORIENT · '.length))) return null;
  const entries = parseList(item.input);
  if (!entries || index >= entries.length) return null;
  const rows = item.input.split('\n');
  rows[index] = (checked ? '☑' : '☐') + rows[index].slice(1);
  return rows.join('\n');
}
module.exports = { LIMIT, validDate, titleFor, readDay, parseList, alreadyAdded, toggle };
