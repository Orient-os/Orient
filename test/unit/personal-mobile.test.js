'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs');
const root = 'android/app/src/main/java/com/orient/companion/';
test('Android opens the user assistant without preselecting owner, with local-only transport', () => {
  const read = (f) => fs.readFileSync(root + f + '.kt', 'utf8');
  assert.match(read('MainActivity'), /PersonalAssistant\(/);
  const client = read('PersonalClient');
  assert.match(client, /127\.0\.0\.1/);
  assert.match(client, /instanceFollowRedirects\s*=\s*false/);
  assert.doesNotMatch(client, /\/owner\/|\/api\/v1\/tasks|orient_owner_session|SharedPreferences/);
  assert.match(client, /\/api\/v1\/user\/chat/);
  assert.match(read('PersonalAssistant'), /مساحة عملي/);
});
