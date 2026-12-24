#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AGENT as CLAUDE_AGENT, HOOK_EVENTS, handleHook, type HookEvent, listClaudeSessions } from "@zure-garuna/adapter-claude";
import {
  configPath,
  detectContext,
  Garuna,
  computeStats,
  failSession,
  finishSession,
  isDenied,
  loadConfig,
  noteHistory,
  tidyDue,
  usageByNote,
  readClaudeTranscript,
  scopesFor,
  serverAlive,
  STATUSES,
  type Status,
  type StoredNote,
  writeDefaultConfig,
  contentStems,
  releaseModels,
} from "@zure-garuna/core";

import { claudeStatus, installClaude, installOpencode, legacyOpencodePluginPath, opencodePluginPath, uninstallClaude, uninstallOpencode } from "./agents";
import { runSetup, terminalIO } from "./setup";

const VERSION = "0.1.0";

const HELP = `◖◗ Zure Garuna ${VERSION} — shared, inspectable memory for coding agents

Usage: garuna <command> [options]

Memory
  list [--status inbox|active|superseded|rejected] [--scope S]   List notes (default: active + inbox)
  inbox                                                           List notes waiting for review
  show <id>                                                       Show one note
  search <query> [--all]                                          Semantic search
  add <text> [--scope global|project|lang:x|stack:x] [--tags a,b] Add a rule by hand
  approve <id...> / reject <id...> / restore <id...>              Change status
                                                                  reject --reason covered|one-off|not-agent|wrong|not-worth
                                                                  says why, so that kind of lesson stops being proposed
  edit <id>                                                       Open the note in $EDITOR
  context [--cwd DIR]                                             Show detected project and scopes
  preview <prompt> [--cwd DIR]                                    Show what would be injected for a prompt
  why <prompt> [--cwd DIR]                                        Show how each of the closest rules scored for a prompt, and why
  examples                                                        Write example prompts on notes that have none (calls the extractor)
  stats [--days 30] [--json]                                      Usage: injections, learning, review, unused and ineffective notes
  usage [<id>]                                                    How often each note was injected (or one note's history)
  history [--days 30] [--limit 20] [--dry-run]                    Learn from past Claude Code sessions (calls the extractor; lessons go to the inbox)
  tidy [--dry-run]                                                Upkeep: archive expired notes, suggest unused ones, propose rewordings and merges
  translate [--to <language>] [--dry-run]                         Rewrite notes in other languages into learn.language (calls the extractor)
  archive <id...>                                                 Put a note away (it can be learned again; restore brings it back)

Interfaces
  ui [--port N] [--no-open]     Start the local server and open the dashboard
  serve [--port N] [--quiet]    Start the local server (keeps the model warm for hooks)
  tui                           Interactive terminal review

Setup
  setup [--yes] [--no-model]         Guided setup: memory, agents, model, check (safe to repeat)
  init [--claude] [--opencode]       Create config and store; optionally install agent hooks
  uninstall [--claude] [--opencode]  Remove agent hooks (memory is kept)
  doctor                             Check the installation
  reindex                            Rebuild the search index from the notes

Internal
  hook claude <session-start|user-prompt-submit|pre-tool-use|stop|pre-compact|session-end>
                                                              Claude Code hook entrypoint (stdin JSON)
  learn --agent A --session ID --cwd DIR (--transcript PATH | --turns-file PATH | stdin) [--keep]
                                                              Extract lessons from a session (--keep: it is still running)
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

/** One line per check, "ok", "--" (optional, off) or "FAIL" first. */
async function doctorLines(opts: { skipModel?: boolean } = {}): Promise<string[]> {
  const cfg = loadConfig();
  const ok = (b: boolean) => (b ? "ok  " : "FAIL");
  const lines: string[] = [];
  lines.push(`${ok(existsSync(configPath()))} config        ${configPath()}${existsSync(configPath()) ? "" : " (run garuna setup)"}`);
  const g = Garuna.open({ config: cfg, llm: null });
  try {
    const { notes, errors } = g.store.list();
    lines.push(`${ok(errors.length === 0)} store         ${cfg.storePath} (${notes.length} notes${errors.length ? `, ${errors.length} unreadable` : ""})`);
    const noExamples = notes.filter((n) => ["active", "inbox"].includes(n.meta.status) && !n.meta.examples?.length).length;
    lines.push(`${noExamples ? "--  " : "ok  "} examples      ${noExamples ? `${noExamples} notes without example prompts (found less often; filled during learning, or run garuna examples)` : "every note has example prompts"}`);
    if (opts.skipModel) lines.push(`--   embeddings    ${cfg.embedding.model} (not loaded now; downloads on first use)`);
    else try {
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
    const alive = await serverAlive(cfg);
    lines.push(`${alive ? "ok  " : "--  "} server        http://127.0.0.1:${cfg.server.port} ${alive ? "running" : "not running (starts automatically with agent sessions)"}`);
    const cs = claudeStatus();
    lines.push(`${cs === "none" ? "--  " : "ok  "} claude code   ${cs === "plugin" ? "plugin enabled" : cs === "settings" ? "hooks in settings.json" : "not connected (garuna setup)"}`);
    const oc = opencodePluginPath();
    const ocOld = legacyOpencodePluginPath();
    lines.push(
      existsSync(oc)
        ? `ok   opencode      ${oc}`
        : existsSync(ocOld)
          ? `ok   opencode      ${ocOld} (name from before the rename; garuna setup updates it)`
          : "--   opencode      not connected (garuna setup)",
    );
    lines.push(`${Bun.which("garuna") ? "ok  " : "FAIL"} PATH          ${Bun.which("garuna") ?? "garuna is not on PATH; hooks cannot run (npm install -g zure-garuna)"}`);
    lines.push(`ok   runtime       Bun ${Bun.version}`);
  } finally {
    g.close();
  }
  return lines;
}

async function main(argv: string[]): Promise<void> {
  const cmd = argv[0];
  const rest = argv.slice(1);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return out(HELP);
  if (cmd === "--version" || cmd === "-v") return out(VERSION);

  // Hooks first: never fail, never print errors, exit 0.
  if (cmd === "hook") {
    const [agent, event] = rest;
    if (agent !== "claude" || !(HOOK_EVENTS as readonly string[]).includes(event ?? "")) return;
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
      yes: { type: "boolean", short: "y" },
      "no-model": { type: "boolean" },
      opencode: { type: "boolean" },
      agent: { type: "string" },
      transcript: { type: "string" },
      "turns-file": { type: "string" },
      session: { type: "string" },
      delay: { type: "string" },
      keep: { type: "boolean" },
      limit: { type: "string" },
      "dry-run": { type: "boolean" },
      to: { type: "string" },
      json: { type: "boolean" },
      reason: { type: "string" },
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
        const { path, backup } = installClaude();
        out(`added    Claude Code hooks → ${path}${backup ? ` (backup: ${backup})` : ""}`);
      }
      if (o.opencode) out(`added    OpenCode plugin → ${installOpencode()}`);
      if (!o.claude && !o.opencode) {
        out("\nNext: connect your agents with `garuna setup` (guided), or by hand:");
        out("  Claude Code:  garuna init --claude     (adds hooks to ~/.claude/settings.json)");
        out("  OpenCode:     garuna init --opencode");
      }
      return;
    }

    case "uninstall": {
      if (!o.claude && !o.opencode) fail("pass --claude and/or --opencode");
      if (o.claude) out(`removed  Claude Code hooks from ${uninstallClaude()}`);
      if (o.opencode) {
        uninstallOpencode();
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
        if (!o.keep) finishSession(g.store, o.agent!, o.session!);
        if (res.skipped) out(`skipped: ${res.skipped}`);
        for (const { lesson, outcome } of res.lessons)
          out(outcome.kind === "created" ? `${outcome.status.padEnd(9)} ${outcome.id}  ${lesson.text}` : outcome.kind === "amended" ? `amended   ${outcome.id}  ${lesson.text}` : `duplicate ${outcome.of}  ${lesson.text}`);
        // Upkeep rides along with learning, at most once a day; its failure is not a learn failure.
        if (g.config.tidy.auto && tidyDue(g.store)) await g.tidy().catch((e) => g.store.log({ type: "tidy-error", error: (e as Error).message }));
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

    case "history": {
      const g = Garuna.open();
      const days = Number(o.days ?? 30);
      const limit = Number(o.limit ?? 20);
      // Sessions still in use (touched in the last 30 minutes) are left to the normal hooks.
      // Sessions in temporary directories are test runs and scratch work, not how the user works.
      const temp = (d: string) => ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"].some((t) => d.startsWith(t));
      const all = listClaudeSessions({ sinceMs: Date.now() - days * 86_400_000 }).filter((s) => s.cwd && !temp(`${s.cwd}/`) && Date.now() - s.mtimeMs > 30 * 60_000);
      const todo = all.filter((s) => !g.learnedFrom(CLAUDE_AGENT, s.session) && !isDenied(s.cwd, g.config.privacy.denylist));
      out(`${all.length} Claude Code sessions in the last ${days} days; ${all.length - todo.length} already learned from or in excluded directories.`);
      const batch = todo.slice(0, limit);
      if (!batch.length) return out("Nothing to do.");
      if (o["dry-run"]) {
        for (const s of batch) out(`  ${new Date(s.mtimeMs).toISOString().slice(0, 10)}  ${s.session.slice(0, 8)}  ${s.cwd}`);
        return out(`\nWould read ${batch.length} sessions${todo.length > batch.length ? ` (of ${todo.length}; raise --limit for more)` : ""}. Each one calls the extractor (${g.config.extractor.provider}).`);
      }
      let created = 0;
      for (const [i, s] of batch.entries()) {
        const label = `[${i + 1}/${batch.length}] ${new Date(s.mtimeMs).toISOString().slice(0, 10)} ${s.cwd.replace(homedir(), "~")}`;
        try {
          // review: lessons from old sessions always wait in the inbox.
          const res = await g.learnSession({ turns: readClaudeTranscript(s.transcript), cwd: s.cwd, agent: CLAUDE_AGENT, session: s.session, review: true });
          const made = res.lessons.filter((l) => l.outcome.kind === "created");
          created += made.length;
          out(`${label}: ${res.skipped ?? `${made.length} new, ${res.lessons.length - made.length} already known`}`);
          for (const l of made) out(`      ${l.lesson.text}`);
        } catch (e) {
          g.store.log({ type: "learn-error", agent: CLAUDE_AGENT, session: s.session, error: (e as Error).message });
          out(`${label}: failed (${(e as Error).message.slice(0, 120)})`);
        }
      }
      g.close();
      return out(`\n${created} lessons waiting for review: garuna inbox · garuna ui${todo.length > batch.length ? `\n${todo.length - batch.length} more sessions left; run it again.` : ""}`);
    }

    case "tidy": {
      const g = Garuna.open();
      const res = await g.tidy({ dryRun: o["dry-run"] });
      const body = (id: string) => g.store.get(id)?.body.replace(/\s+/g, " ").slice(0, 90) ?? id;
      if (res.expired.length) out(`Archived ${res.expired.length} expired:\n${res.expired.map((id) => `  ${id.slice(-6)}  ${body(id)}`).join("\n")}`);
      if (res.suggestions.length) {
        out("Suggestions (nothing was changed):");
        for (const s of res.suggestions) out(`  ${s.kind.padEnd(8)} ${s.id.slice(-6)}  ${body(s.id)}\n           ${s.detail}`);
      }
      if (res.proposals.length) {
        out(o["dry-run"] || !res.proposals[0]!.id ? "Would propose:" : "Proposed (waiting in the inbox):");
        for (const p of res.proposals) out(`  ${p.kind.padEnd(10)} ${p.reason}${p.text ? `\n             → ${p.text}` : ""}`);
      }
      if (!res.expired.length && !res.suggestions.length && !res.proposals.length) out("Nothing to tidy.");
      g.close();
      return;
    }

    case "translate": {
      const g = Garuna.open();
      const res = await g.translate({ dryRun: o["dry-run"], language: o.to });
      if (!res.changed.length) out(`Every active and inbox note is already in ${res.language}.`);
      else {
        out(`${o["dry-run"] ? "Would rewrite" : "Rewrote"} ${res.changed.length} notes in ${res.language}:`);
        for (const c of res.changed) out(`  ${c.id.slice(-6)}  ${c.from.replace(/\s+/g, " ").slice(0, 100)}\n       → ${c.to.replace(/\s+/g, " ").slice(0, 100)}`);
      }
      g.close();
      return;
    }

    case "usage": {
      const g = Garuna.open({ llm: null });
      if (pos[0]) {
        const id = resolveId(g, pos[0]);
        const h = noteHistory(g.store, id);
        out(fmtNote(g.store.get(id)!));
        if (!h.length) return out("\nNever injected.");
        out(`\nInjected ${h.length} times${h.length === 200 ? " (latest 200)" : ""}:`);
        for (const e of h.slice(0, 30)) out(`  ${e.ts.slice(0, 16).replace("T", " ")}  ${e.agent.padEnd(12)} ${e.via.padEnd(8)}${e.score !== undefined ? e.score.toFixed(3) : ""}`);
        return;
      }
      const usage = usageByNote(g.store);
      const notes = g.store.list().notes.filter((n) => n.meta.status === "active").sort((a, b) => (usage[b.meta.id]?.total ?? 0) - (usage[a.meta.id]?.total ?? 0));
      if (o.json) return out(JSON.stringify(notes.map((n) => ({ id: n.meta.id, body: n.body, ...(usage[n.meta.id] ?? { total: 0 }) })), null, 2));
      if (!notes.length) return out("No active notes.");
      out("   all    30d     7d  last        note");
      for (const n of notes) {
        const u = usage[n.meta.id];
        out(`${String(u?.total ?? 0).padStart(6)} ${String(u?.d30 ?? 0).padStart(6)} ${String(u?.d7 ?? 0).padStart(6)}  ${(u?.last.slice(0, 10) ?? "never").padEnd(10)}  ${n.meta.id.slice(-6)}  ${n.body.replace(/\s+/g, " ").slice(0, 70)}`);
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
      const st = computeStats(g.store, Number(o.days ?? 30), Date.now(), g.config.costs);
      if (o.json) return out(JSON.stringify(st, null, 2));
      const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "–");
      out(`Last ${st.days} days`);
      out(`  prompts         ${st.prompts} (${Object.entries(st.byAgent).map(([a, n]) => `${a} ${n}`).join(", ") || "none"})`);
      out(`  with memory     ${st.promptsWithHits} (${pct(st.promptsWithHits, st.prompts)}), ${st.avgHits.toFixed(2)} notes per prompt`);
      out(`  learning        ${st.learnRuns} runs, ${st.created} created, ${st.duplicates} duplicates, ${st.learnErrors} errors`);
      out(`  review          ${st.approved} approved, ${st.rejected} rejected, ${st.byStatus.inbox ?? 0} waiting`);
      if (Object.keys(st.rejectedWhy).length) out(`  turned down     ${Object.entries(st.rejectedWhy).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${k}`).join(", ")}`);
      if (st.conflicts) out(`  conflicts       ${st.conflicts} (project rules contradicting broader ones)`);
      out(`  notes           ${Object.entries(st.byStatus).map(([k, v]) => `${v} ${k}`).join(", ") || "none"}`);
      const k = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
      out(`\nCost of running it`);
      out(`  injected        ${k(st.injectedChars)} characters, ${k(st.injectedWords)} words, ~${k(st.injectedTokens)} tokens (characters / 4) into ${st.sessionCount} sessions`);
      if (st.perSession) {
        out(`  per session     ${"".padEnd(14)}${["mean", "median", "p75", "p90", "p95", "max"].map((c) => c.padStart(8)).join("")}`);
        for (const [label, d] of [["characters", st.perSession.chars], ["words", st.perSession.words], ["tokens (est.)", st.perSession.tokens], ["rules given", st.perSession.notes]] as const)
          out(`                  ${label.padEnd(14)}${[d.mean, d.median, d.p75, d.p90, d.p95, d.max].map((n) => k(n).padStart(8)).join("")}`);
      }
      if (!st.llm.length) out(`  learning        no model call recorded ${st.llmSince ? "in this window" : "yet (recorded from now on)"}`);
      for (const m of st.llm) out(`  ${m.model.padEnd(24)} ${String(m.calls).padStart(4)} calls · in ${k(m.input + m.cacheRead + m.cacheWrite)} · out ${k(m.output)} · ${m.cost === null ? "cost unknown (set `costs` in the config)" : `$${m.cost.toFixed(4)}`}`);
      if (st.llm.length) out(`  by kind         ${st.llmByPurpose.map((p) => `${p.purpose} ${p.calls}${p.cost === null ? "" : ` ($${p.cost.toFixed(4)})`}`).join(", ")}`);
      if (st.review.length) {
        out("\nReviewed lessons by extraction prompt (whole memory)");
        for (const r of st.review) out(`  v${r.prompt.padEnd(4)} kept ${String(r.kept).padStart(3)} · rejected ${String(r.rejected).padStart(3)} (${pct(r.rejected, r.kept + r.rejected)}) · waiting ${r.waiting}`);
      }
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
    case "archive":
    case "restore": {
      if (!pos.length) fail(`usage: garuna ${cmd} <id...>`);
      const g = Garuna.open({ llm: null });
      for (const p of pos) {
        const id = resolveId(g, p);
        const n = cmd === "approve" ? await g.approve(id) : cmd === "reject" ? await g.reject(id, o.reason) : g.store.setStatus(id, cmd === "archive" ? "archived" : "active", { via: "cli" });
        out(`${{ approve: "approved", reject: "rejected", archive: "archived", restore: "restored" }[cmd]}  ${fmtNote(n)}`);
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
      const { isDenied } = await import("@zure-garuna/core");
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

    case "why": {
      const prompt = pos.join(" ").trim() || fail("usage: garuna why <prompt>");
      const g = Garuna.open({ llm: null });
      const rows = await g.explain({ prompt, cwd });
      g.close();
      if (!rows.length) return out("(no rules apply in this directory)");
      const r = g.config.retrieval;
      const words = contentStems(prompt.slice(0, r.maxPromptChars)).size;
      out(`A rule is given when its total reaches ${rows[0]!.need}. Total = meaning + bonus.`);
      out("  meaning: how much closer the prompt is to the rule (or to one of its example prompts) than unrelated prompts are");
      out(`  bonus:   words in common, plus ${r.projectBoost} for a project rule${r.lexShort && words > r.lexShort ? `; this prompt is long (${words} content words), so common words count for less` : ""}`);
      out("");
      for (const s of rows) {
        const verdict = s.chosen ? "GIVEN " : s.pass ? "passed" : s.blocked ? "held  " : s.cos < r.minScore ? "far   " : "no    ";
        out(`${verdict}  ${s.base.toFixed(1).padStart(5)} + ${s.bonus.toFixed(1)} = ${s.z.toFixed(1).padStart(4)}  ${s.id.slice(-6)}  ${s.body.replace(/\s+/g, " ").slice(0, 70)}`);
        if (s.shared.length) out(`${" ".repeat(29)}in common: ${s.shared.map((w) => (w.length === 5 ? `${w}…` : w)).join(", ")}`);
        if (s.trigger) out(`${" ".repeat(29)}trigger: ${s.trigger} (given whatever the score)`);
        if (s.blocked) out(`${" ".repeat(29)}held back: the prompt is closer to one of its "not" examples`);
      }
      if (rows.some((s) => s.pass && !s.chosen)) out(`\n"passed": reached the bar, but left out for scoring well below the best one or for being past the first ${r.topK}.`);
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
      const { serve } = await import("@zure-garuna/web");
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
      const { runTui } = await import("@zure-garuna/tui");
      await runTui();
      return;
    }

    case "doctor": {
      for (const l of await doctorLines()) out(l);
      return;
    }

    case "setup": {
      const opts = { yes: o.yes, noModel: o["no-model"] };
      if (!(await runSetup(opts, terminalIO(opts, doctorLines)))) process.exitCode = 1;
      return;
    }

    default:
      fail(`unknown command "${cmd}". Run \`garuna help\`.`);
  }
}

main(process.argv.slice(2)).then(
  // Free the model first: exiting with it loaded can crash Bun during teardown.
  () => releaseModels().finally(() => process.exit(0)),
  (e) => {
    // Hooks must never fail the agent.
    if (process.argv[2] === "hook") process.exit(0);
    fail((e as Error).message);
  },
);
