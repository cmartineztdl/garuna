// How Zure Garuna connects to each agent, shared by `init`, `setup` and `doctor`.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeSettingsPath, updateSettingsFile, withGaruna, withoutGaruna } from "@zure-garuna/adapter-claude";

const opencodePluginsDir = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "plugins");

/** OpenCode auto-discovers single-file plugins in ~/.config/opencode/plugins/. */
export function opencodePluginPath(): string {
  return join(opencodePluginsDir(), "zure-garuna.ts");
}

/** The file name used before the rename to Zure Garuna; removed on install and uninstall. */
export const legacyOpencodePluginPath = () => join(opencodePluginsDir(), "garuna.ts");

/** The plugin module the shim re-exports: the built file next to the CLI (npm install) or the workspace source. */
function opencodeEntry(): string {
  const built = fileURLToPath(new URL("./opencode-plugin.js", import.meta.url));
  return existsSync(built) ? built : fileURLToPath(import.meta.resolve("@zure-garuna/opencode"));
}

export function installOpencode(): string {
  const file = opencodePluginPath();
  mkdirSync(dirname(file), { recursive: true });
  rmSync(legacyOpencodePluginPath(), { force: true }); // never load the plugin twice
  writeFileSync(file, `// Installed by Zure Garuna. Remove with \`garuna uninstall --opencode\`.\nexport { default } from ${JSON.stringify(opencodeEntry())};\n`);
  return file;
}

export function uninstallOpencode(): void {
  rmSync(opencodePluginPath(), { force: true });
  rmSync(legacyOpencodePluginPath(), { force: true });
}

/** How Claude Code is connected: through the plugin, through hooks in settings.json, or not at all. */
export function claudeStatus(): "plugin" | "settings" | "none" {
  const p = claudeSettingsPath();
  if (!existsSync(p)) return "none";
  const text = readFileSync(p, "utf8");
  // The plugin id is zure-garuna@…; garuna@… is the id used before the rename.
  if (/"(zure-)?garuna@[^"]+"\s*:\s*true/.test(text)) return "plugin";
  return text.includes("garuna hook claude") ? "settings" : "none";
}

export function installClaude(): { path: string; backup: string | null } {
  const path = claudeSettingsPath();
  return { path, ...updateSettingsFile(path, (s) => withGaruna(s)) };
}

export function uninstallClaude(): string {
  const path = claudeSettingsPath();
  if (existsSync(path)) updateSettingsFile(path, (s) => withoutGaruna(s));
  return path;
}
