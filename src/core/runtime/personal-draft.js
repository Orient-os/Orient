'use strict';
const { randomUUID } = require('node:crypto');
const { INPUT_LIMIT } = require('../conversations/conversation-aggregate');

function validDraft(body) {
  const { input, kind, lang, start } = body;
  if (
    typeof input !== 'string' ||
    !input.isWellFormed() ||
    !input.trim() ||
    input.length > INPUT_LIMIT ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(input)
  )
    return false;
  if (kind === 'calendar') {
    return (
      input.length <= 240 &&
      typeof start === 'string' &&
      /^[12]\d{3}-/.test(start) &&
      Number.isFinite(Date.parse(start)) &&
      new Date(start).toISOString() === start
    );
  }
  return ['ar', 'en'].includes(lang) && ['plan', 'summary', 'letter'].includes(kind);
}

// RFC 5545 folding counts UTF-8 octets and the leading continuation space.
function fold(line) {
  let out = '',
    size = 0;
  for (const c of line) {
    const bytes = Buffer.byteLength(c);
    if (size + bytes > 75) {
      out += '\r\n ';
      size = 1;
    }
    size += bytes;
    out += c;
  }
  return out;
}
const stamp = (date) =>
  date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
function calendar(title, start) {
  const value = title
    .replace(/\\/g, '\\\\')
    .replace(/\r\n?|\n/g, '\\n')
    .replace(/[,;]/g, '\\$&');
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//ORIENT//Personal Assistant//EN',
    'BEGIN:VEVENT',
    'UID:' + randomUUID() + '@orient.local',
    'DTSTAMP:' + stamp(new Date()),
    'DTSTART:' + stamp(new Date(start)),
    'DURATION:PT30M',
    'SUMMARY:' + value,
    'END:VEVENT',
    'END:VCALENDAR',
    ''
  ]
    .map(fold)
    .join('\r\n');
}

// Extract complete source sentences. Prefer recurring topics and explicit
// decisions, actions and deadlines. Keep their source order and avoid repeats.
function summarize(input, ar) {
  const words = (text) => text.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu) ?? [];
  const ignore = new Set(
    'and but that for the from this with are you في عن هذا على هذه إلى من وقد إلى كان التي ذلك حتى'.split(' ')
  );
  const normalize = (word) =>
    word
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u064b-\u065f\u0640]/gu, '');
  const count = words(input).length;
  const frequencies = new Map();
  const unique = new Set();
  const sentences = input
    .split(/(?<=[.!?؟])\s+|[\r\n]+/u)
    .map((v) => v.trim())
    .filter((v) => {
      if (!v || unique.has(v)) return false;
      unique.add(v);
      return true;
    })
    .map((text, index) => {
      const keywords = new Set(
        words(text)
          .map(normalize)
          .filter((w) => w.length > 2 && !ignore.has(w))
      );
      for (const word of keywords) frequencies.set(word, (frequencies.get(word) || 0) + 1);
      return { text, index, keywords };
    });
  for (const s of sentences) {
    let weight = 0;
    for (const word of s.keywords) weight += Math.log(frequencies.get(word));
    s.score = weight / Math.sqrt(Math.max(1, s.keywords.size));
    if (
      /(يجب|مطلوب|القرار|الموعد|اتفقنا|النتيجة|\b(?:deadline|decision|must|due|agreed|action)\b)/iu.test(
        s.text
      )
    )
      s.score += 1.6;
  }
  const selected = sentences
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, 3)
    .sort((a, b) => a.index - b.index);
  const lines = selected
    .map((s) => Array.from(s.text))
    .map((chars) => (chars.length > 400 ? chars.slice(0, 399).join('') + '…' : chars.join('')));
  return (
    (ar
      ? count + ' كلمة · أبرز الجمل من النص'
      : count + (count === 1 ? ' word' : ' words') + ' · Key sentences') +
    '\n' +
    lines.join('\n')
  );
}

// Purely local formatting. No dispatch, memory writes, reminders or delivery.
function prepare(body) {
  if (!validDraft(body)) throw new TypeError('CONVERSATION_INPUT_INVALID');
  const input = body.input.trim();
  const ar = body.lang === 'ar';
  switch (body.kind) {
    case 'calendar':
      return calendar(input, body.start);
    case 'letter':
      return ar ? 'مرحبًا،\n\n' + input + '\n\nمع خالص التحية.' : 'Hello,\n\n' + input + '\n\nKind regards.';
    case 'plan': {
      const items = input
        .split(/[\r\n,،;؛]+/u)
        .map((s) => s.trim())
        .filter(Boolean);
      return (items.length ? items : [input]).map((s) => '☐ ' + s).join('\n');
    }
    case 'summary':
      return summarize(input, ar);
  }
}
module.exports = { validDraft, prepare };
