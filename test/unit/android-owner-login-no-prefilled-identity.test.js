"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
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


test("tracked repository files do not contain the retired owner identity", () => {
  const retiredIdentities = new Set([
    "c285e6d09a7f33c957e0cf57b9c561172fe549bf6ee56bb831437ab2e2330e46",
    "d295bb15f795d6cd8b2b4c5286e9cd6f02857fdfe381fe6b2047f06485d82121",
    "3bb229632c249ff333f00d034f1a89d3034954aa84e24ca69cd2ba8e571b4f6d"
  ]);
  const tracked = execFileSync("git", ["ls-files", "--stage", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024
  }).split("\0").flatMap(entry => {
    const match = /^100(?:644|755) ([0-9a-f]+) 0\t([\s\S]+)$/.exec(entry);
    return match ? [{ blob: match[1], file: match[2] }] : [];
  });
  assert.ok(tracked.length > 0, "The repository scan must inspect tracked files");

  const offending = [];
  for (const { blob, file } of tracked) {
    const source = execFileSync("git", ["cat-file", "blob", blob], {
      cwd: root,
      maxBuffer: 64 * 1024 * 1024
    });
    if (source.includes(0)) continue;
    const candidates = new Set(source.toString("utf8").toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+|[a-z0-9_-]+/g) || []);
    for (const candidate of [...candidates]) {
      if (candidate.includes("@")) candidates.add(candidate.split("@", 1)[0]);
    }
    if ([...candidates].some(candidate =>
      retiredIdentities.has(createHash("sha256").update(candidate).digest("hex")))) offending.push(file);
  }
  assert.deepEqual(offending, [], "The retired owner identity must be absent from tracked text");
});
