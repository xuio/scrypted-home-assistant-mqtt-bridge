import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const ignoredDirectories = new Set([".git", "dist", "node_modules"]);
const ignoredFiles = new Set(["package-lock.json", "scripts/scan-local-config.mjs"]);

const checks = [
  [/\/Users\/[A-Za-z0-9._-]+/g, "absolute macOS user path"],
  [/\b192\.168\.\d{1,3}\.\d{1,3}\b/g, "private IPv4 address"],
  [/\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, "private IPv4 address"],
  [/\b172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}\b/g, "private IPv4 address"],
  [/\b(access[_-]?token|refresh[_-]?token|auth[_-]?token|gho_[A-Za-z0-9_]+)/gi, "token-like string"],
  [/\b(password|passwd|secret)\s*[:=]\s*['"][^'"]+['"]/gi, "inline secret assignment"],
  [/\b[a-z0-9-]+\.localdomain\b/gi, "installation-specific local hostname"],
];

function walk(directory, files = []) {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const rel = relative(root, path);
    if (ignoredFiles.has(name) || ignoredFiles.has(rel))
      continue;
    const stats = statSync(path);
    if (stats.isDirectory()) {
      if (!ignoredDirectories.has(name))
        walk(path, files);
      continue;
    }
    if (stats.isFile())
      files.push(rel);
  }
  return files;
}

const failures = [];
for (const file of walk(root)) {
  const path = join(root, file);
  const text = readFileSync(path, "utf8");
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    for (const [pattern, reason] of checks) {
      pattern.lastIndex = 0;
      if (pattern.test(lines[index]))
        failures.push(`${file}:${index + 1}: ${reason}`);
    }
  }
}

if (failures.length) {
  console.error("Local configuration/secrets scan failed:");
  for (const failure of failures)
    console.error(`- ${failure}`);
  process.exit(1);
}

console.log("Local configuration/secrets scan passed.");
