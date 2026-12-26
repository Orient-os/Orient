'use strict';

// Search is a read-only, explicit action over the verified account's snapshot.
// File contents are data. No prompt, generated answer, or retained search index.
const MAX_EXCERPT = 320;
const stop = new Set(
  (
    'the a an and of do did is at in on are my our for to from this that when what where who how which ' +
    'ما هو هي من في عن هل الي لي كيف كان عند فين اين امتي متي كم اي ايه يا ده دي هذا هذه انا علي لو سمحت'
  ).split(' ')
);
const words = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
function term(value) {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0640\u064b-\u065f\u0670]/gu, '')
    .replace(/[ى]/g, 'ي')
    .replace(/[٠-٩۰-۹]/gu, (c) => String(c.charCodeAt(0) & 15))
    .replace(/^ال(?=\p{Script=Arabic}{3})/u, '');
}

// Track only the last occurrence of each query word. All terms must occur
// together in a single quotable passage. Prefer tighter matches.
function passage(line, terms, best) {
  const latest = new Map();
  let result = null;
  for (const token of line.matchAll(words)) {
    const key = term(token[0]);
    if (!terms.has(key)) continue;
    latest.delete(key);
    latest.set(key, token.index);
    if (latest.size !== terms.size) continue;
    const start = latest.values().next().value;
    const end = token.index + token[0].length;
    const width = end - start;
    if (width > MAX_EXCERPT || width >= best) continue;
    best = width;
    result = { start, end, width };
    if (terms.size === 1) break;
  }
  return result;
}
function excerpt(line, match) {
  let start = Math.max(
    0,
    Math.min(line.length - MAX_EXCERPT, match.start - Math.floor((MAX_EXCERPT - match.width) / 2))
  );
  let end = Math.min(line.length, start + MAX_EXCERPT);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(line[start])) start++;
  if (end < line.length && /[\uDC00-\uDFFF]/.test(line[end])) end--;
  return { excerpt: line.slice(start, end), offset: start, clipped: start > 0 || end < line.length };
}

function searchFiles(items, input) {
  const terms = new Set((input.match(words) || []).map(term).filter((w) => w && !stop.has(w)));
  if (!terms.size) return [];
  const results = [];
  for (const item of items) {
    let best;
    const lines = item.input.split(/\r\n?|\n/u);
    for (let i = 0; i < lines.length; i++) {
      const match = passage(lines[i], terms, best?.width ?? Infinity);
      if (!match) continue;
      best = {
        width: match.width,
        hit: {
          id: item.id,
          title: item.title,
          revision: item.revision,
          line: i + 1,
          ...excerpt(lines[i], match)
        }
      };
      if (terms.size === 1) break;
    }
    if (best) results.push(best);
  }
  return results
    .sort((a, b) => a.width - b.width)
    .slice(0, 3)
    .map((candidate) => candidate.hit);
}
module.exports = { searchFiles };
