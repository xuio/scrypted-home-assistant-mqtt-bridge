import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const dist = join(root, "dist");
const stage = join(dist, "package");
const zipName = `${pkg.name}-${pkg.version}.zip`;

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

cpSync(join(root, "src", "main.nodejs.js"), join(stage, "main.nodejs.js"));
cpSync(join(root, "README.md"), join(stage, "README.md"));
cpSync(join(root, "LICENSE"), join(stage, "LICENSE"));

const pluginPackage = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  license: pkg.license,
  main: "main",
  keywords: pkg.keywords,
  repository: pkg.repository,
  bugs: pkg.bugs,
  homepage: pkg.homepage,
  scrypted: pkg.scrypted,
};

writeFileSync(join(stage, "package.json"), `${JSON.stringify(pluginPackage, null, 2)}\n`);
rmSync(join(dist, zipName), { force: true });
execFileSync("zip", ["-q", "-r", join("..", zipName), "main.nodejs.js", "package.json", "README.md", "LICENSE"], {
  cwd: stage,
  stdio: "inherit",
});

console.log(`Wrote dist/${zipName}`);
