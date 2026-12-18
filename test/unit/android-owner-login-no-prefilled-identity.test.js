"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "../..");
const mainActivityPath = path.join(
  root,
  "android/app/src/main/java/com/orientone/companion/MainActivity.kt"
);
const ownerConsoleDocPath = path.join(root, "docs/security/owner-console.md");

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const NEUTRAL_EXAMPLE_DOMAIN = /@example\.(com|org|net)$/i;

function emailsIn(text) {
  return text.match(EMAIL_PATTERN) || [];
}

test("Android owner login screen does not prefill a personal owner identity", () => {
  const source = fs.readFileSync(mainActivityPath, "utf8");

  const hardcoded = emailsIn(source);
  assert.deepEqual(
    hardcoded,
    [],
    `Android login screen must not embed an owner email address; found: ${hardcoded.join(", ")}`
  );

  const initializer = /var\s+ownerEmail\s+by\s+remember\s*\{\s*mutableStateOf\(\s*"([^"]*)"\s*\)\s*\}/.exec(
    source
  );
  assert.ok(initializer, "ownerEmail state initializer was not found in MainActivity.kt");
  assert.equal(
    initializer[1],
    "",
    `Android login screen must start with an empty identifier field; found default: ${JSON.stringify(initializer[1])}`
  );
});

test("owner console documentation uses a neutral example identity", () => {
  const doc = fs.readFileSync(ownerConsoleDocPath, "utf8");

  const nonNeutral = emailsIn(doc).filter(address => !NEUTRAL_EXAMPLE_DOMAIN.test(address));
  assert.deepEqual(
    nonNeutral,
    [],
    `owner console docs must not embed a personal email address; found: ${nonNeutral.join(", ")}`
  );
});


test("owner composition, identity defaults, and Android fixtures use only neutral email addresses", () => {
  const files = [
    "app.js",
    "src/core/security/owner-identity-service.js",
    "android/app/src/test/java/com/orientone/companion/OwnerSessionClientTest.kt"
  ];
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    const nonNeutral = emailsIn(source).filter(address => !NEUTRAL_EXAMPLE_DOMAIN.test(address));
    assert.equal(nonNeutral.length, 0, `${file} must not contain a personal email address`);
  }
});
