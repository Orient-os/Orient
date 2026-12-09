"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "../..");
const generatorPath = path.join(root, "scripts/generate-android-launcher-icon.js");
const sourcePath = path.join(root, "android/icon-source/launcher-icon.json");

test("website SVG logo is generated from the Android launcher source and checked for drift", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orient-logo-generation-"));
  const tempGenerator = path.join(tempRoot, "scripts/generate-android-launcher-icon.js");
  const tempSource = path.join(tempRoot, "android/icon-source/launcher-icon.json");
  const tempForeground = path.join(tempRoot, "android/app/src/main/res/drawable/ic_launcher_foreground.xml");
  const tempMonochrome = path.join(tempRoot, "android/app/src/main/res/drawable/ic_launcher_monochrome.xml");
  const tempLogo = path.join(tempRoot, "website/assets/orient-logo.svg");

  try {
    fs.mkdirSync(path.dirname(tempGenerator), { recursive: true });
    fs.mkdirSync(path.dirname(tempSource), { recursive: true });
    fs.mkdirSync(path.dirname(tempForeground), { recursive: true });
    fs.mkdirSync(path.dirname(tempLogo), { recursive: true });
    fs.copyFileSync(generatorPath, tempGenerator);
    fs.copyFileSync(sourcePath, tempSource);

    const generated = spawnSync(process.execPath, [tempGenerator], { encoding: "utf8" });
    assert.equal(generated.status, 0, generated.stderr || generated.stdout);

    const svg = fs.readFileSync(tempLogo, "utf8");
    const squares = [...svg.matchAll(/<rect\b(?=[^>]*\brx=")([^>]*)\/>/g)];
    assert.equal(squares.length, 8);
    const fills = squares.map((match) => match[1].match(/\bfill="([^"]+)"/)[1]);
    assert.equal(fills.filter((fill) => fill === "#A3E635").length, 1);
    assert.equal(fills.filter((fill) => fill === "#F4F4F5").length, 7);
    assert.match(svg, /fill="#18181B"/);

    const cleanCheck = spawnSync(process.execPath, [tempGenerator, "--check"], { encoding: "utf8" });
    assert.equal(cleanCheck.status, 0, cleanCheck.stderr || cleanCheck.stdout);

    fs.appendFileSync(tempLogo, " ");
    const tamperedCheck = spawnSync(process.execPath, [tempGenerator, "--check"], { encoding: "utf8" });
    assert.notEqual(tamperedCheck.status, 0);
    assert.match(tamperedCheck.stderr, /website\/assets\/orient-logo\.svg is stale/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
