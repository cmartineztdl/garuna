// Builds the npm package into dist/npm: one bundle for the CLI, one for the OpenCode plugin,
// a Node launcher, and a package.json that brings its own Bun (the `bun` npm package).
// Run: bun scripts/build-npm.ts   then   (cd dist/npm && npm pack)
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const out = join(root, "dist", "npm");
const read = async (p: string) => JSON.parse(await Bun.file(join(root, p)).text());
const cli = await read("packages/cli/package.json");
const core = await read("packages/core/package.json");
const opencode = await read("packages/adapter-opencode/package.json");

// Not bundled: the model runtime has native parts, and OpenCode's plugin SDK must stay a real package.
const external = ["@huggingface/transformers", "@opencode/plugin"];

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "bin"), { recursive: true });
for (const [entry, name] of [
  ["packages/cli/src/index.ts", "garuna.js"],
  ["packages/adapter-opencode/src/plugin.ts", "opencode-plugin.js"],
] as const) {
  const res = await Bun.build({ entrypoints: [join(root, entry)], outdir: join(out, "dist"), naming: name, target: "bun", external });
  if (!res.success) {
    for (const l of res.logs) console.error(l);
    process.exit(1);
  }
}
// Files the server reads next to itself at runtime.
for (const f of ["dashboard.html", "garuna.svg"]) cpSync(join(root, "packages/web/src", f), join(out, "dist", f));
cpSync(join(root, "LICENSE"), join(out, "LICENSE"));
// The npm page can't reach files in the repo: point the icon at this package's own copy on unpkg,
// and drop the note for people building from source before the first release.
const readme = (await Bun.file(join(root, "README.md")).text())
  .replace('src="packages/web/src/garuna.svg"', `src="https://unpkg.com/${cli.name}@${cli.version}/garuna.svg"`)
  .replace(/> Not on npm yet\.[\s\S]*?\n\n/, "");
if (readme.includes("packages/web/src/garuna.svg") || readme.includes("Not on npm yet")) throw new Error("README rewrite for npm failed");
writeFileSync(join(out, "README.md"), readme);
cpSync(join(root, "packages/web/src/garuna.svg"), join(out, "garuna.svg"));

// The launcher is plain Node so `npm install -g zure-garuna` works without Bun on the machine.
writeFileSync(
  join(out, "bin", "garuna.cjs"),
  `#!/usr/bin/env node
"use strict";
// Starts the bundled CLI with the Bun that npm installed next to it (or one on PATH).
const { spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const path = require("node:path");

function findBun() {
  if (process.env.GARUNA_BUN) return process.env.GARUNA_BUN;
  try {
    const dir = path.dirname(require.resolve("bun/package.json"));
    for (const f of ["bin/bun.exe", "bin/bun"]) if (existsSync(path.join(dir, f))) return path.join(dir, f);
  } catch {}
  return "bun";
}

const r = spawnSync(findBun(), [path.join(__dirname, "..", "dist", "garuna.js"), ...process.argv.slice(2)], { stdio: "inherit" });
if (r.error) {
  // Hooks must never break the agent: stay quiet and succeed there.
  if (process.argv[2] === "hook") process.exit(0);
  console.error("garuna: could not start its runtime (Bun): " + r.error.message);
  console.error("Reinstall it (npm install -g zure-garuna), or install Bun: https://bun.sh");
  process.exit(1);
}
process.exit(r.status === null ? 1 : r.status);
`,
);
chmodSync(join(out, "bin", "garuna.cjs"), 0o755);

writeFileSync(
  join(out, "package.json"),
  JSON.stringify(
    {
      name: cli.name,
      version: cli.version,
      description: cli.description,
      license: cli.license,
      // `garuna` is the command; the package-named one makes `npx zure-garuna setup` work.
      bin: { garuna: "bin/garuna.cjs", "zure-garuna": "bin/garuna.cjs" },
      files: ["bin", "dist", "garuna.svg", "README.md", "LICENSE"],
      engines: { node: ">=18" },
      dependencies: {
        bun: "^1.3.0",
        "@huggingface/transformers": core.dependencies["@huggingface/transformers"],
        "@opencode/plugin": opencode.devDependencies["@opencode/plugin"],
      },
      keywords: ["claude-code", "opencode", "memory", "coding-agents"],
      repository: { type: "git", url: "git+https://github.com/cmartineztdl/zure-garuna.git" },
      homepage: "https://github.com/cmartineztdl/zure-garuna#readme",
      bugs: { url: "https://github.com/cmartineztdl/zure-garuna/issues" },
    },
    null,
    2,
  ) + "\n",
);
console.log(`built ${out}`);
