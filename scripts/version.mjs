#!/usr/bin/env node
// Keeps the application version in sync. tauri.conf.json is the source of truth.
//   node scripts/version.mjs check        verify every file matches
//   node scripts/version.mjs set X.Y.Z    update every file
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = (path) => join(root, path);
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const readJson = (path) => JSON.parse(readFileSync(file(path), "utf8"));
const readText = (path) => readFileSync(file(path), "utf8");
const writeText = (path, text) => writeFileSync(file(path), text);
const unique = (values) => [...new Set(values)].join(" / ");

function editJson(path, edit) {
  const data = readJson(path);
  edit(data);
  writeText(path, `${JSON.stringify(data, null, 2)}\n`);
}

function jsonTarget(path, read, write) {
  return {
    path,
    get: () => read(readJson(path)),
    set: (version) => editJson(path, (data) => write(data, version)),
  };
}

function textTarget(path, pattern, replacement) {
  return {
    path,
    get: () => pattern.exec(readText(path))?.[1],
    set: (version) =>
      writeText(path, readText(path).replace(pattern, replacement(version))),
  };
}

// Every place the application version is recorded. The first target is the source of truth.
const targets = [
  textTarget(
    "apps/desktop/src-tauri/tauri.conf.json",
    /^ {2}"version": "([^"]+)"/m,
    (v) => `  "version": "${v}"`,
  ),
  jsonTarget(
    "package.json",
    (d) => d.version,
    (d, v) => (d.version = v),
  ),
  jsonTarget(
    "apps/desktop/package.json",
    (d) => d.version,
    (d, v) => (d.version = v),
  ),
  jsonTarget(
    "package-lock.json",
    (d) =>
      unique([
        d.version,
        d.packages[""].version,
        d.packages["apps/desktop"].version,
      ]),
    (d, v) => {
      d.version = v;
      d.packages[""].version = v;
      d.packages["apps/desktop"].version = v;
    },
  ),
  jsonTarget(
    "apps/desktop/package-lock.json",
    (d) => unique([d.version, d.packages[""].version]),
    (d, v) => {
      d.version = v;
      d.packages[""].version = v;
    },
  ),
  textTarget(
    "apps/desktop/src-tauri/Cargo.toml",
    /^version = "([^"]+)"/m,
    (v) => `version = "${v}"`,
  ),
  textTarget(
    "apps/desktop/src-tauri/Cargo.lock",
    /name = "just-compare"\r?\nversion = "([^"]+)"/,
    (v) => (match) => match.replace(/"[^"]+"$/, `"${v}"`),
  ),
];

function check() {
  const expected = targets[0].get();
  if (!SEMVER.test(expected ?? "")) {
    console.error(
      `${targets[0].path}: "${expected}" is not a major.minor.patch version.`,
    );
    return 1;
  }
  const mismatched = targets.filter((target) => target.get() !== expected);
  for (const target of mismatched)
    console.error(
      `${target.path}: found ${target.get()}, expected ${expected}`,
    );
  if (mismatched.length === 0)
    console.log(`All version files match ${expected}.`);
  return mismatched.length === 0 ? 0 : 1;
}

function set(version) {
  if (!SEMVER.test(version ?? "")) {
    console.error("Usage: node scripts/version.mjs set <major.minor.patch>");
    return 1;
  }
  for (const target of targets) target.set(version);
  console.log(`Set the application version to ${version}.`);
  return check();
}

const [command, argument] = process.argv.slice(2);
if (command === "check") process.exitCode = check();
else if (command === "set") process.exitCode = set(argument);
else {
  console.error("Usage: node scripts/version.mjs <check | set X.Y.Z>");
  process.exitCode = 1;
}
