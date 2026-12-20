#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { claudeSettingsPath, handleHook, type HookEvent, updateSettingsFile, withGaruna, withoutGaruna } from "@garuna/adapter-claude";
import {
  configPath,
  detectContext,
  Garuna,
  computeStats,
  failSession,
  finishSession,
  loadConfig,
  readClaudeTranscript,
  scopesFor,
  serverAlive,
  STATUSES,
  type Status,
  type StoredNote,
  writeDefaultConfig,
} from "@garuna/core";

const VERSION = "0.1.0";

const HELP = `◖◗ Garuna ${VERSION} — shared, inspectable memory for coding agents
   ("garuna" is Basque for "brain")

Usage: garuna <command> [options]

Memory
  list [--status inbox|active|superseded|rejected] [--scope S]   List notes (default: active + inbox)
  inbox                                                           List notes waiting for review
  show <id>                                                       Show one note
  search <query> [--all]                                          Semantic search
  add <text> [--scope global|project|lang:x|stack:x] [--tags a,b] Add a rule by hand
  approve <id...> / reject <id...> / restore <id...>              Change status
  edit <id>                                                       Open the note in $EDITOR
  context [--cwd DIR]                                             Show detected project and scopes
  preview <prompt> [--cwd DIR]                                    Show what would be injected for a prompt
  examples                                                        Write example prompts on notes that have none (calls the extractor)
  stats [--days 30] [--json]                                      Usage: injections, learning, review, unused and ineffective notes

Interfaces
  ui [--port N] [--no-open]     Start the local server and open the dashboard
  serve [--port N] [--quiet]    Start the local server (keeps the model warm for hooks)
  tui                           Interactive terminal review

Setup
  init [--claude] [--opencode]       Create config and store; optionally install agent hooks
  uninstall [--claude] [--opencode]  Remove agent hooks (memory is kept)
  doctor                             Check the installation
  reindex                            Rebuild the search index from the notes

Internal
  hook claude <session-start|user-prompt-submit|session-end>   Claude Code hook entrypoint (stdin JSON)
  learn --agent A --session ID --cwd DIR (--transcript PATH | --turns-file PATH | stdin)
                                                              Extract lessons from a session
`;

const out = (s = ""): void => {
  process.stdout.write(s + "\n");
};
const fail = (msg: string): never => {
  process.stderr.write(`garuna: ${msg}\n`);
  process.exit(1);
};

function fmtNote(n: StoredNote, score?: number): string {
  const tag = n.meta.status === "active" ? "" : ` [${n.meta.status}]`;
  const sc = score !== undefined ? ` ${score.toFixed(3)}` : "";
  return `${n.meta.id}  ${n.meta.scope}${tag}${sc}\n    ${n.body.replace(/\s+/g, " ")}`;
}

function resolveId(g: Garuna, prefix: string): string {
  const ids = g.store.list().notes.map((n) => n.meta.id).filter((id) => id.toUpperCase().endsWith(prefix.toUpperCase()) || id.toUpperCase().startsWith(prefix.toUpperCase()));
  if (ids.length === 1) return ids[0]!;
  return fail(ids.length ? `ambiguous id "${prefix}" (${ids.length} matches)` : `no note matches "${prefix}"`);
}

function normaliseScope(scope: string, cwd: string): string {
  if (scope === "project") return `project:${detectContext(cwd).project}`;
  if (!/^(global|(lang|stack|project):\S+)$/.test(scope)) fail(`invalid scope "${scope}" (use global, project, lang:x, stack:x, project:owner/repo)`);
  return scope;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  return await new Response(Bun.stdin.stream()).text();
}

/** OpenCode auto-discovers single-file plugins in ~/.config/opencode/plugins/. */
function opencodePluginPath(): string {
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "plugins", "garuna.ts");
}

function installOpencode(): string {
  const entry = fileURLToPath(import.meta.resolve("@garuna/opencode"));
  const file = opencodePluginPath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `// Installed by \`garuna init --opencode\`. Remove with \`garuna uninstall --opencode\`.\nexport { default } from ${JSON.stringify(entry)};\n`);
  return file;
}

async function main(argv: string[]): Promise<void> {
  const cmd = argv[0];
  const rest = argv.slice(1);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return out(HELP);
  if (cmd === "--version" || cmd === "-v") return out(VERSION);

  // Hooks first: never fail, never print errors, exit 0.
  if (cmd === "hook") {
    const [agent, event] = rest;
    if (agent !== "claude" || !["session-start", "user-prompt-submit", "session-end"].includes(event ?? "")) return;
    let input = {};
    try {
      input = JSON.parse((await readStdin()) || "{}");
    } catch {}
    const res = await handleHook(event as HookEvent, input);
    if (res) out(res);
    return;
  }

  const { values: o, positionals: pos } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      status: { type: "string" },
      days: { type: "string" },
      scope: { type: "string" },
      tags: { type: "string" },
      all: { type: "boolean" },
      cwd: { type: "string" },
      port: { type: "string" },
      quiet: { type: "boolean" },
      "no-open": { type: "boolean" },
      claude: { type: "boolean" },
      opencode: { type: "boolean" },
      agent: { type: "string" },
      transcript: { type: "string" },
      "turns-file": { type: "string" },
      session: { type: "string" },
      delay: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const cwd = resolve(o.cwd ?? process.cwd());

  switch (cmd) {
    case "init": {
      const created = writeDefaultConfig();
      const cfg = loadConfig();
      mkdirSync(join(cfg.storePath, "notes"), { recursive: true });
      out(`${created ? "created" : "exists "}  config  ${configPath()}`);
      out(`ready    store   ${cfg.storePath}`);
      if (o.claude) {
        const p = claudeSettingsPath();
        const { backup } = updateSettingsFile(p, (s) => withGaruna(s));
        out(`added    Claude Code hooks → ${p}${backup ? ` (backup: ${backup})` : ""}`);
      }
      if (o.opencode) out(`added    OpenCode plugin → ${installOpencode()}`);
      if (!o.claude && !o.opencode) {
        out("\nNext: connect your agents");
        out("  Claude Code:  /plugin marketplace add <path-or-owner/repo of garuna>  then  /plugin install garuna@garuna");
        out("                (or: garuna init --claude, which edits ~/.claude/settings.json)");
        out("  OpenCode:     garuna init --opencode");
      }
      return;
    }

    case "uninstall": {
      if (!o.claude && !o.opencode) fail("pass --claude and/or --opencode");
      if (o.claude) {
        const p = claudeSettingsPath();
        if (existsSync(p)) updateSettingsFile(p, (s) => withoutGaruna(s));
        out(`removed  Claude Code hooks from ${p}`);
      }
      if (o.opencode) {
        rmSync(opencodePluginPath(), { force: true });
        out("removed  OpenCode plugin");
      }
      out("Your memory was not touched.");
      return;
    }

    case "learn": {
      if (!o.agent || !o.session) fail("--agent and --session are required");
      if (o.delay) await Bun.sleep(Number(o.delay));
      const g = Garuna.open();
      const lockKey = `lock-${o.agent}-${o.session}`;
      const lock = g.store.getState<{ at: number }>(lockKey);
      if (lock && Date.now() - lock.at < 10 * 60_000) return out("skipped: already learning from this session");
      g.store.setState(lockKey, { at: Date.now() });
      try {
        let turns;
        if (o.transcript) turns = readClaudeTranscript(o.transcript);
        else if (o["turns-file"]) {
          turns = JSON.parse(readFileSync(o["turns-file"], "utf8"));
          rmSync(o["turns-file"], { force: true });
        } else turns = JSON.parse(await readStdin());
        const res = await g.learnSession({ turns, cwd, agent: o.agent!, session: o.session! });
        finishSession(g.store, o.agent!, o.session!);
        if (res.skipped) out(`skipped: ${res.skipped}`);
        for (const { lesson, outcome } of res.lessons)
          out(outcome.kind === "created" ? `${outcome.status.padEnd(9)} ${outcome.id}  ${lesson.text}` : `duplicate ${outcome.of}  ${lesson.text}`);
      } catch (e) {
        g.store.log({ type: "learn-error", agent: o.agent, session: o.session, error: (e as Error).message });
        failSession(g.store, o.agent!, o.session!);
        throw e;
      } finally {
        g.store.deleteState(lockKey);
        g.close();
      }
      return;
    }

    case "list":
    case "inbox": {
      const g = Garuna.open({ llm: null });
      const status = cmd === "inbox" ? "inbox" : o.status;
      if (status && !STATUSES.includes(status as Status)) fail(`unknown status ${status}`);
      const notes = g.store.list().notes.filter((n) => (status ? n.meta.status === status : ["active", "inbox"].includes(n.meta.status)) && (!o.scope || n.meta.scope === o.scope));
      if (o.json) return out(JSON.stringify(notes.map(({ meta, body }) => ({ meta, body })), null, 2));
      if (!notes.length) return out(cmd === "inbox" ? "Inbox is empty." : "No notes.");
      for (const n of notes) out(fmtNote(n));
      return;
    }

    case "examples": {
      const g = Garuna.open();
      const missing = () => g.store.list().notes.filter((n) => ["active", "inbox"].includes(n.meta.status) && !n.meta.examples?.length).length;
      const before = missing();
      if (!before) return out("Every active and inbox note has example prompts.");
      out(`${before} notes without example prompts; asking the extractor…`);
      const n = await g.backfillExamples();
      g.close();
      return out(`added examples to ${n} notes${missing() ? ` (${missing()} still missing: see the log)` : ""}`);
    }

    case "stats": {
      const g = Garuna.open({ llm: null });
      const st = computeStats(g.store, Number(o.days ?? 30));
      if (o.json) return out(JSON.stringify(st, null, 2));
      const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "–");
      out(`Last ${st.days} days`);
      out(`  prompts         ${st.prompts} (${Object.entries(st.byAgent).map(([a, n]) => `${a} ${n}`).join(", ") || "none"})`);
      out(`  with memory     ${st.promptsWithHits} (${pct(st.promptsWithHits, st.prompts)}), ${st.avgHits.toFixed(2)} notes per prompt`);
      out(`  learning        ${st.learnRuns} runs, ${st.created} created, ${st.duplicates} duplicates, ${st.learnErrors} errors`);
      out(`  review          ${st.approved} approved, ${st.rejected} rejected, ${st.byStatus.inbox ?? 0} waiting`);
      if (st.conflicts) out(`  conflicts       ${st.conflicts} (project rules contradicting broader ones)`);
      out(`  notes           ${Object.entries(st.byStatus).map(([k, v]) => `${v} ${k}`).join(", ") || "none"}`);
      if (st.topNotes.length) {
        out("\nMost injected");
        for (const n of st.topNotes.slice(0, 5)) out(`  ${String(n.count).padStart(4)}  ${n.id.slice(-6)}  ${n.body}`);
      }
      if (st.ineffective.length) {
        out("\nCorrected again while injected (rule may not be working)");
        for (const n of st.ineffective) out(`  ${String(n.count).padStart(4)}  ${n.id.slice(-6)}  ${n.body}`);
      }
      if (st.neverInjected.length) {
        out(`\nNever injected (active for over a week): ${st.neverInjected.length}`);
        for (const n of st.neverInjected.slice(0, 5)) out(`        ${n.id.slice(-6)}  ${n.body}`);
      }
      return;
    }

    case "show": {
      const g = Garuna.open({ llm: null });
      const n = g.store.get(resolveId(g, pos[0] ?? fail("usage: garuna show <id>")));
      return out(readFileSync(n!.path, "utf8").trimEnd() + `\n\n# ${n!.path}`);
    }

    case "search": {
      const query = pos.join(" ").trim() || fail("usage: garuna search <query>");
      const g = Garuna.open({ llm: null });
      const hits = await g.search(query, { statuses: o.all ? [...STATUSES] : ["active", "inbox"], limit: 10 });
      if (!hits.length) return out("No matches.");
      for (const h of hits) out(fmtNote(g.store.get(h.note.id)!, h.score));
      g.close();
      return;
    }

    case "add": {
      const body = pos.join(" ").trim() || fail('usage: garuna add "<rule>" [--scope ...]');
      const g = Garuna.open({ llm: null });
      const n = g.store.create({
        body,
        scope: normaliseScope(o.scope ?? "global", cwd),
        tags: o.tags ? o.tags.split(",").map((t) => t.trim()).filter(Boolean) : [],
        source: { agent: process.env.CLAUDECODE ? "claude-code" : "manual", date: new Date().toISOString().slice(0, 10) },
      });
      await g.index.sync();
      return out(`added ${n.meta.id} (${n.meta.scope})`);
    }

    case "approve":
    case "reject":
    case "restore": {
      if (!pos.length) fail(`usage: garuna ${cmd} <id...>`);
      const g = Garuna.open({ llm: null });
      for (const p of pos) {
        const id = resolveId(g, p);
        const n = cmd === "approve" ? await g.approve(id) : cmd === "reject" ? await g.reject(id) : g.store.setStatus(id, "active", { via: "cli" });
        out(`${{ approve: "approved", reject: "rejected", restore: "restored" }[cmd]}  ${fmtNote(n)}`);
      }
      return;
    }

    case "edit": {
      const g = Garuna.open({ llm: null });
      const id = resolveId(g, pos[0] ?? fail("usage: garuna edit <id>"));
      // $EDITOR may carry arguments (e.g. "code -w").
      const [editor, ...editorArgs] = (process.env.VISUAL ?? process.env.EDITOR ?? "vi").split(/\s+/).filter(Boolean);
      spawnSync(editor!, [...editorArgs, g.store.pathFor(id)], { stdio: "inherit" });
      try {
        g.store.get(id);
        g.store.log({ type: "edited", id, via: "cli" });
        await g.index.sync();
        out(`saved ${id}`);
      } catch (e) {
        fail(`the note no longer parses: ${(e as Error).message} — fix it with \`garuna edit ${id}\``);
      }
      return;
    }

    case "context": {
      const ctx = detectContext(cwd);
      const cfg = loadConfig();
      const { isDenied } = await import("@garuna/core");
      out(`root      ${ctx.root}\nproject   ${ctx.project}\nlangs     ${ctx.langs.join(", ") || "-"}\nstacks    ${ctx.stacks.join(", ") || "-"}\nscopes    ${scopesFor(ctx).join(", ")}\ndenied    ${isDenied(cwd, cfg.privacy.denylist) ? "yes (no injection, no learning)" : "no"}`);
      return;
    }

    case "preview": {
      const prompt = pos.join(" ").trim() || fail("usage: garuna preview <prompt>");
      const g = Garuna.open({ llm: null });
      const block = await g.inject({ prompt, cwd, agent: "preview" });
      out(block || "(nothing would be injected)");
      g.close();
      return;
    }

    case "reindex": {
      const g = Garuna.open({ llm: null });
      g.close();
      const idx = join(g.config.storePath, "index.sqlite");
      for (const f of [idx, `${idx}-wal`, `${idx}-shm`]) rmSync(f, { force: true });
      const g2 = Garuna.open({ llm: null });
      const t = performance.now();
      const r = await g2.index.sync();
      out(`indexed ${r.added} notes in ${Math.round(performance.now() - t)} ms${r.errors.length ? `; ${r.errors.length} unreadable:` : ""}`);
      for (const e of r.errors) out(`  ${e.path}: ${e.error}`);
      g2.close();
      return;
    }

    case "serve":
    case "ui": {
      const { serve } = await import("@garuna/web");
      const s = await serve({ port: o.port ? Number(o.port) : undefined, quiet: o.quiet });
      const cfg = loadConfig();
      const url = s?.url ?? `http://127.0.0.1:${o.port ?? cfg.server.port}/`;
      if (!s && !(await serverAlive({ ...cfg, server: { port: o.port ? Number(o.port) : cfg.server.port } }))) fail("port in use by something else");
      if (!s && !o.quiet) out(`garuna server already running → ${url}`);
      if (cmd === "ui" && !o["no-open"]) spawnSync(process.platform === "darwin" ? "open" : "xdg-open", [url]);
      if (!s) return;
      await new Promise(() => {}); // run until killed
      return;
    }

    case "tui": {
      const { runTui } = await import("@garuna/tui");
      await runTui();
      return;
    }

    case "doctor": {
      const cfg = loadConfig();
      const ok = (b: boolean) => (b ? "ok  " : "FAIL");
      const lines: string[] = [];
      lines.push(`${ok(existsSync(configPath()))} config        ${configPath()}${existsSync(configPath()) ? "" : " (run garuna init)"}`);
      const g = Garuna.open({ config: cfg, llm: null });
      const { notes, errors } = g.store.list();
      lines.push(`${ok(errors.length === 0)} store         ${cfg.storePath} (${notes.length} notes${errors.length ? `, ${errors.length} unreadable` : ""})`);
      const noExamples = notes.filter((n) => ["active", "inbox"].includes(n.meta.status) && !n.meta.examples?.length).length;
      lines.push(`${noExamples ? "--  " : "ok  "} examples      ${noExamples ? `${noExamples} notes without example prompts (found less often; filled during learning, or run garuna examples)` : "every note has example prompts"}`);
      try {
        const t = performance.now();
        await g.embedder.embed(["doctor"], "query");
        lines.push(`ok   embeddings    ${cfg.embedding.model} (${Math.round(performance.now() - t)} ms)`);
      } catch (e) {
        lines.push(`FAIL embeddings    ${(e as Error).message}`);
      }
      const ex = cfg.extractor;
      if (ex.provider === "claude-cli") lines.push(`${ok(!!Bun.which(ex.bin))} extractor     claude -p --model ${ex.model}`);
      else if (ex.provider === "none") lines.push("ok   extractor     none (learning disabled)");
      else lines.push(`ok   extractor     ${ex.provider}:${ex.model}`);
      lines.push(`${(await serverAlive(cfg)) ? "ok  " : "--  "} server        http://127.0.0.1:${cfg.server.port} ${(await serverAlive(cfg)) ? "running" : "not running (starts automatically with Claude Code sessions)"}`);
      const settings = claudeSettingsPath();
      const viaSettings = existsSync(settings) && readFileSync(settings, "utf8").includes("garuna hook claude");
      const viaPlugin = existsSync(settings) && /"garuna@[^"]+"\s*:\s*true/.test(readFileSync(settings, "utf8"));
      lines.push(`${viaSettings || viaPlugin ? "ok  " : "--  "} claude code   ${viaPlugin ? "plugin enabled" : viaSettings ? "hooks in settings.json" : "not connected"}`);
      const oc = opencodePluginPath();
      lines.push(`${existsSync(oc) ? "ok  " : "--  "} opencode      ${existsSync(oc) ? oc : "not connected (garuna init --opencode)"}`);
      lines.push(`${Bun.which("garuna") ? "ok  " : "FAIL"} PATH          ${Bun.which("garuna") ?? "garuna is not on PATH; hooks cannot run"}`);
      for (const l of lines) out(l);
      g.close();
      return;
    }

    default:
      fail(`unknown command "${cmd}". Run \`garuna help\`.`);
  }
}

main(process.argv.slice(2)).then(
  () => process.exit(0),
  (e) => {
    // Hooks must never fail the agent.
    if (process.argv[2] === "hook") process.exit(0);
    fail((e as Error).message);
  },
);
