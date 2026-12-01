#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const sourcePath = path.join(root, "android/icon-source/launcher-icon.json");
const source = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
const outputPaths = {
  foreground: path.join(root, "android/app/src/main/res/drawable/ic_launcher_foreground.xml"),
  monochrome: path.join(root, "android/app/src/main/res/drawable/ic_launcher_monochrome.xml"),
  website: path.join(root, "website/assets/orient-logo.svg")
};

function format(value) {
  return Number(value.toFixed(3)).toString();
}

function roundedSquarePath(left, top, side, radius) {
  const right = left + side;
  const bottom = top + side;
  return [
    "M", format(left + radius), format(top),
    "H", format(right - radius),
    "Q", format(right), format(top), format(right), format(top + radius),
    "V", format(bottom - radius),
    "Q", format(right), format(bottom), format(right - radius), format(bottom),
    "H", format(left + radius),
    "Q", format(left), format(bottom), format(left), format(bottom - radius),
    "V", format(top + radius),
    "Q", format(left), format(top), format(left + radius), format(top),
    "Z"
  ].join(" ");
}

function iconXml(monochrome) {
  const { canvas, androidDp, center, orbitRadius, square, count, startAngleDegrees, stepAngleDegrees, highlightedIndex, colors } = source;
  const fillFor = (index) => monochrome
    ? colors.monochrome
    : (index === highlightedIndex ? colors.highlight : colors.foreground);
  const paths = Array.from({ length: count }, (_, index) => {
    const angle = (startAngleDegrees + index * stepAngleDegrees) * Math.PI / 180;
    const cx = center.x + orbitRadius * Math.cos(angle);
    const cy = center.y + orbitRadius * Math.sin(angle);
    const left = cx - square.side / 2;
    const top = cy - square.side / 2;
    return '    <path android:fillColor="' + fillFor(index) + '" android:pathData="' +
      roundedSquarePath(left, top, square.side, square.cornerRadius) + '" />';
  }).join("\n");

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<vector xmlns:android="http://schemas.android.com/apk/res/android"',
    '    android:width="' + androidDp + 'dp"',
    '    android:height="' + androidDp + 'dp"',
    '    android:viewportWidth="' + canvas + '"',
    '    android:viewportHeight="' + canvas + '">',
    paths,
    '</vector>',
    ''
  ].join("\n");
}


function iconSvg() {
  const { canvas, center, orbitRadius, square, count, startAngleDegrees, stepAngleDegrees, highlightedIndex, colors } = source;
  const squares = Array.from({ length: count }, (_, index) => {
    const angle = (startAngleDegrees + index * stepAngleDegrees) * Math.PI / 180;
    const cx = center.x + orbitRadius * Math.cos(angle);
    const cy = center.y + orbitRadius * Math.sin(angle);
    const left = cx - square.side / 2;
    const top = cy - square.side / 2;
    const fill = index === highlightedIndex ? colors.highlight : colors.foreground;
    return '  <rect x="' + format(left) + '" y="' + format(top) + '" width="' +
      format(square.side) + '" height="' + format(square.side) + '" rx="' +
      format(square.cornerRadius) + '" fill="' + fill + '" />';
  }).join("\\n");

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + canvas + '" height="' + canvas +
      '" viewBox="170 170 684 684">',
    '  <rect x="0" y="0" width="' + canvas + '" height="' + canvas + '" fill="#18181B" />',
    squares,
    '</svg>',
    ''
  ].join("\\n");
}

function validateGeometry() {
  const { orbitRadius, square, expectedOuterRadius } = source;
  const actualOuterRadius = orbitRadius + Math.SQRT2 * (square.side / 2 - square.cornerRadius) + square.cornerRadius;
  if (Math.abs(actualOuterRadius - expectedOuterRadius) > 0.01) {
    throw new Error("Launcher geometry outer radius mismatch: " + actualOuterRadius);
  }
}

function writeOrCheck(filePath, expected, checkOnly) {
  if (checkOnly) {
    const actual = fs.readFileSync(filePath, "utf8");
    if (actual !== expected) {
      throw new Error(path.relative(root, filePath) + " is stale; run node scripts/generate-android-launcher-icon.js");
    }
    return;
  }
  fs.writeFileSync(filePath, expected);
}

validateGeometry();
const checkOnly = process.argv.includes("--check");
writeOrCheck(outputPaths.foreground, iconXml(false), checkOnly);
writeOrCheck(outputPaths.monochrome, iconXml(true), checkOnly);
writeOrCheck(outputPaths.website, iconSvg(), checkOnly);
