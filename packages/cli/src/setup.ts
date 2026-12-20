// `garuna setup`: one guided command that takes a fresh install to a working one.
// Every step is safe to repeat. Without a terminal, or with --yes, it takes the defaults.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { configPath, loadConfig, LocalEmbedder, writeDefaultConfig } from "@zure-garuna/core";
import { claudeStatus, installClaude, installOpencode } from "./agents";

export interface SetupOptions {
  yes?: boolean;
  /** Skip the model download (it then happens on first use). */
  noModel?: boolean;
}

export interface SetupIO {
  out(line?: string): void;
  /** Rewrites the current line (progress); falls back to nothing when not a terminal. */
  status(text: string): void;
  confirm(question: string, def: boolean): Promise<boolean>;
  /** A free-text answer; the default when nothing is typed, with --yes, or without a terminal. */
  ask(question: string, def: string): Promise<string>;
  which(bin: string): string | null;
  /** Loads the embedding model, reporting download progress 0–100. */
  warmModel(model: string, onProgress: (pct: number) => void): Promise<number>;
  doctor(opts: { skipModel: boolean }): Promise<string[]>;
}

export function terminalIO(opts: SetupOptions, doctor: SetupIO["doctor"]): SetupIO {
  const tty = !!process.stdin.isTTY && !!process.stdout.isTTY;
  return {
    out: (l = "") => void process.stdout.write(l + "\n"),
    status: (t) => void (tty && process.stdout.write(`\r\x1b[2K${t}`)),
    async confirm(question, def) {
      if (opts.yes || !tty) return def;
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const a = (await rl.question(`     ${question} ${def ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
        return a === "" ? def : a.startsWith("y");
      } finally {
        rl.close();
      }
    },
    async ask(question, def) {
      if (opts.yes || !tty) return def;
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return (await rl.question(`     ${question} [${def}] `)).trim() || def;
      } finally {
        rl.close();
      }
    },
    which: (bin) => Bun.which(bin),
    async warmModel(model, onProgress) {
      const t = performance.now();
      const e = new LocalEmbedder(model);
      e.onProgress = onProgress;
      await e.embed(["warm up"], "query");
      return Math.round(performance.now() - t);
    },
    doctor,
  };
}

/** Returns false when something the user must fix is left (garuna not on PATH). */
export async function runSetup(opts: SetupOptions, io: SetupIO): Promise<boolean> {
  const { out } = io;
  out("◖◗ Zure Garuna setup");
  out();

  // 1. Config and store
  const created = writeDefaultConfig();
  const cfg = loadConfig();
  mkdirSync(join(cfg.storePath, "notes"), { recursive: true });
  out("1/4  Memory");
  out(`     settings  ${configPath()}${created ? " (created)" : ""}`);
  out(`     notes     ${join(cfg.storePath, "notes")}`);
  // One language for every rule, whatever language you talk to the agent in: mixed memories get messy.
  const language = (await io.ask('Language to write rules in ("auto": the one you used in each session)', cfg.learn.language)).slice(0, 40);
  if (language.length >= 2 && language !== cfg.learn.language) {
    try {
      const raw = JSON.parse(readFileSync(configPath(), "utf8")) as { learn?: Record<string, unknown> };
      raw.learn = { ...raw.learn, language };
      writeFileSync(configPath(), JSON.stringify(raw, null, 2) + "\n");
    } catch (e) {
      out(`     could not save the language: ${(e as Error).message}`);
    }
  }
  out(`     rules in  ${loadConfig().learn.language}`);
  out();

  // 2. Agents
  out("2/4  Agents");
  const onPath = io.which("garuna");
  const claude = io.which("claude");
  const opencode = io.which("opencode");
  if (!claude && !opencode) out("     Neither Claude Code nor OpenCode was found on PATH. Run `garuna setup` again after installing one.");
  if (claude) {
    const status = claudeStatus();
    if (status === "plugin") out("     Claude Code  already connected (plugin)");
    else if (await io.confirm(status === "settings" ? "Claude Code is connected. Refresh its hooks?" : "Claude Code found. Connect it?", true)) {
      const { path, backup } = installClaude();
      out(`     Claude Code  connected: hooks in ${path}${backup ? ` (backup: ${backup})` : ""}`);
    } else out("     Claude Code  skipped");
  }
  if (opencode) {
    if (await io.confirm("OpenCode found. Connect it?", true)) out(`     OpenCode     connected: ${installOpencode()}`);
    else out("     OpenCode     skipped");
  }
  if (cfg.extractor.provider === "claude-cli" && !io.which(cfg.extractor.bin)) {
    out("     Learning reads finished sessions with a model. The default uses the `claude` command, which is missing:");
    out(`     set "extractor" in ${configPath()} to anthropic, ollama or openai-compatible (see the README).`);
  }
  out();

  // 3. Model
  out("3/4  Model");
  let modelReady = false;
  if (opts.noModel) out("     skipped: it downloads on first use (about 120 MB)");
  else if (await io.confirm(`Download ${cfg.embedding.model} now (about 120 MB, once)? It runs on this machine.`, true)) {
    try {
      const ms = await io.warmModel(cfg.embedding.model, (pct) => io.status(`     downloading… ${String(Math.round(pct)).padStart(3)}%`));
      io.status("");
      modelReady = true;
      out(`     ready (${ms} ms)`);
    } catch (e) {
      io.status("");
      out(`     could not load the model: ${(e as Error).message}`);
      out("     It will be tried again on first use. `garuna doctor` shows the state.");
    }
  } else out("     skipped: it downloads on first use");
  out();

  // 4. Check
  out("4/4  Check");
  for (const l of await io.doctor({ skipModel: !modelReady })) out(`     ${l}`);
  out();
  if (!onPath) {
    out("One thing left: `garuna` is not on your PATH, and the agents call it by name.");
    out("Install it globally (`npm install -g zure-garuna`), then run `garuna setup` again.");
    return false;
  }
  out("Done. Work as usual: Zure Garuna learns from your corrections after each session.");
  out('Try it now:  garuna add "Use bun test, not jest." --scope project   then   garuna preview "run the tests with jest"');
  out("Look in:     garuna inbox · garuna ui · garuna stats");
  return true;
}
