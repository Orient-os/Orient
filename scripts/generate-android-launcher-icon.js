#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const sourcePath = path.join(root, "android/icon-source/launcher-icon.json");
const source = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
const outputPaths = {
  foreground: path.join(root, "android/app/src/main/res/drawable/ic_launcher_foreground.xml"),
  monochrome: path.join(root, "android/app/src/main/res/drawable/ic_launcher_monochrome.xml")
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
  const { canvas, center, orbitRadius, square, count, startAngleDegrees, stepAngleDegrees, highlightedIndex, colors } = source;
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
    '    android:width="108dp"',
    '    android:height="108dp"',
    '    android:viewportWidth="' + canvas + '"',
    '    android:viewportHeight="' + canvas + '">',
    paths,
    '</vector>',
    ''
  ].join("\n");
}

function validateGeometry() {
  const { orbitRadius, square, expectedOuterRadius } = source;
  const actualOuterRadius = orbitRadius + Math.SQRT2 * (square.side / 2 - square.cornerRadius) + square.cornerRadius;
  if (Math.abs(actualOuterRadius - expectedOuterRadius) > 0.01) {
    throw new Error("Launcher geometry outer radius mismatch: " + actualOuterRadius);
  }
  if (source.count !== 8 || source.square.side !== 140 || source.square.cornerRadius !== 24 ||
      source.canvas !== 1024 || source.center.x !== 512 || source.center.y !== 512 ||
      source.highlightedIndex !== 1 || source.startAngleDegrees !== -90 || source.stepAngleDegrees !== 45) {
    throw new Error("Launcher source does not match the approved icon contract");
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
