import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../core/src/testing";
import { runSetup, type SetupIO } from "./setup";

const saved = { ...process.env };
afterEach(() => {
  for (const k of ["GARUNA_CONFIG", "GARUNA_STORE", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function sandbox(found: string[], answers: Record<string, boolean> = {}, language?: string) {
  const dir = tempDir();
  Object.assign(process.env, { GARUNA_CONFIG: join(dir, "config.json"), GARUNA_STORE: join(dir, "store"), CLAUDE_CONFIG_DIR: join(dir, "claude"), XDG_CONFIG_HOME: join(dir, "xdg") });
  mkdirSync(join(dir, "claude"), { recursive: true });
  const lines: string[] = [];
  const asked: string[] = [];
  let warmed = 0;
  const io: SetupIO = {
    out: (l = "") => void lines.push(l),
    status: () => {},
    confirm: async (q, def) => {
      asked.push(q);
      const key = Object.keys(answers).find((k) => q.includes(k));
      return key ? answers[key]! : def;
    },
    ask: async (q, def) => {
      asked.push(q);
      return language ?? def;
    },
    which: (bin) => (found.includes(bin) ? `/bin/${bin}` : null),
    warmModel: async (_m, onProgress) => {
      onProgress(50);
      warmed++;
      return 1;
    },
    doctor: async ({ skipModel }) => [`doctor skipModel=${skipModel}`],
  };
  return { dir, io, lines, asked, warmed: () => warmed, settings: join(dir, "claude", "settings.json"), plugin: join(dir, "xdg", "opencode", "plugins", "zure-garuna.ts") };
}

test("connects the agents it finds, loads the model, and is safe to repeat", async () => {
  const s = sandbox(["garuna", "claude", "opencode"]);
  expect(await runSetup({}, s.io)).toBe(true);
  expect(existsSync(join(s.dir, "config.json"))).toBe(true);
  expect(existsSync(join(s.dir, "store", "notes"))).toBe(true);
  expect(readFileSync(s.settings, "utf8")).toContain("garuna hook claude user-prompt-submit");
  expect(readFileSync(s.plugin, "utf8")).toContain("export { default } from");
  expect(s.warmed()).toBe(1);
  expect(s.lines.join("\n")).toContain("doctor skipModel=false");

  await runSetup({}, s.io); // again: hooks are replaced, not duplicated
  expect(readFileSync(s.settings, "utf8").match(/user-prompt-submit/g)).toHaveLength(1);
});

test("asks only about agents that are installed, and respects a no", async () => {
  const s = sandbox(["garuna", "opencode"], { OpenCode: false, Download: false });
  await runSetup({}, s.io);
  expect(s.asked.some((q) => q.includes("Claude"))).toBe(false);
  expect(existsSync(s.settings)).toBe(false);
  expect(existsSync(s.plugin)).toBe(false);
  expect(s.warmed()).toBe(0);
  expect(s.lines.join("\n")).toContain("doctor skipModel=true");
});

test("does not add hooks when the Claude Code plugin is already enabled", async () => {
  const s = sandbox(["garuna", "claude"]);
  writeFileSync(s.settings, JSON.stringify({ enabledPlugins: { "zure-garuna@zure-garuna": true } }));
  await runSetup({ noModel: true }, s.io);
  expect(readFileSync(s.settings, "utf8")).not.toContain("garuna hook claude");
  expect(s.lines.join("\n")).toContain("already connected (plugin)");
});

test("fails clearly when garuna is not on PATH, and warns when no extractor is available", async () => {
  const s = sandbox(["opencode"]);
  expect(await runSetup({ noModel: true }, s.io)).toBe(false);
  const text = s.lines.join("\n");
  expect(text).toContain("npm install -g zure-garuna");
  expect(text).toContain('set "extractor"');
});

test("replaces the OpenCode plugin file from before the rename, so it never loads twice", async () => {
  const s = sandbox(["garuna", "opencode"]);
  const legacy = join(s.plugin, "..", "garuna.ts");
  mkdirSync(join(s.plugin, ".."), { recursive: true });
  writeFileSync(legacy, "export { default } from '/old/plugin.ts';\n");
  await runSetup({ noModel: true }, s.io);
  expect(existsSync(legacy)).toBe(false);
  expect(existsSync(s.plugin)).toBe(true);
});

test("rules are written in English unless another language is chosen", async () => {
  const s = sandbox(["garuna"]);
  await runSetup({ noModel: true }, s.io);
  expect(JSON.parse(readFileSync(join(s.dir, "config.json"), "utf8")).learn.language).toBe("English");

  const es = sandbox(["garuna"], {}, "Spanish");
  await runSetup({ noModel: true }, es.io);
  expect(JSON.parse(readFileSync(join(es.dir, "config.json"), "utf8")).learn.language).toBe("Spanish");
  expect(es.lines.join("\n")).toContain("rules in  Spanish");
});
