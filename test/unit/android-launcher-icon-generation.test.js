"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "../..");

test("Android launcher vector layers are generated from the single approved source", () => {
  const result = spawnSync(process.execPath, [
    path.join(root, "scripts/generate-android-launcher-icon.js"),
    "--check"
  ], { cwd: root, encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr || result.stdout);
});
