// Fails when package, plugin and marketplace versions drift (lockstep versioning, see release skill).
import { readFileSync } from "node:fs";
import { Glob } from "bun";

const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const versions: Record<string, string> = {};
for (const p of new Glob("packages/*/package.json").scanSync(".")) versions[p] = read(p).version;
versions[".claude-plugin/marketplace.json"] = read(".claude-plugin/marketplace.json").plugins[0].version;
versions["packages/adapter-claude/.claude-plugin/plugin.json"] = read("packages/adapter-claude/.claude-plugin/plugin.json").version;
const unique = new Set(Object.values(versions));
if (unique.size !== 1) {
  console.error("version drift:\n" + Object.entries(versions).map(([f, v]) => `  ${v}  ${f}`).join("\n"));
  process.exit(1);
}
console.log(`all versions ${[...unique][0]}`);
