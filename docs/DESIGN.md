# garuna — design

garuna is a shared, inspectable memory engine for coding agents. It learns from
the corrections you make to Claude Code, OpenCode, and future agent CLIs, stores
those lessons as plain Markdown that you own, and injects only the relevant
ones into each prompt.

Origin: a Gemini brainstorm (2026-12-18) on hook-based agent memory, which was
then sharpened in a design Q&A. This file records the decisions. Change it
whenever a decision changes.

## Goals

1. **One memory across agents.** A lesson learned in Claude Code applies in
   OpenCode, and the reverse. Adding an agent means adding one adapter.
2. **Memory across projects.** Scopes are global, language, stack, and project.
   A lesson is not tied to the repo where it was learned.
3. **Relevance, not dumping.** Each prompt gets only the relevant memories. No
   CLAUDE.md that keeps growing.
4. **Visible and controllable.** Plain Markdown, plus a CLI, a web dashboard, and
   a TUI, so you can see what was learned and what was injected where.
5. **Open source from day one** (MIT). Engine and data are strictly separate:
   the repo never contains anyone's memories.

## Non-goals (for now)

- Hosted or sync service. Sync is the user's business (git, Syncthing, iCloud…).
- Replacing CLAUDE.md or AGENTS.md for hard, static project rules.
- Multi-user or shared team memory.

## Decisions

| Topic | Decision |
|---|---|
| Runtime | TypeScript on **Bun** ≥ 1.3 (bun:sqlite, fast startup). Bun workspaces monorepo. |
| Store | One Markdown note per lesson in `~/.local/share/garuna/notes/`. Configurable, and can point into an Obsidian vault. Status lives in frontmatter, so notes never move. |
| Config | `~/.config/garuna/config.json` (never stored in a repo), with `GARUNA_CONFIG` and `GARUNA_STORE` overrides. |
| Embeddings | Local, in-process `Xenova/multilingual-e5-small` (q8, 384-dim, about 120 MB). Notes and prompts use the symmetric `query:` prefix (measured better). The SQLite index can be rebuilt from the notes. |
| Retrieval | Per-query **z-score** of cosine within the scoped candidate pool, plus a lexical-overlap bonus, plus a project boost, gated by an absolute floor. Pools under 8 notes use an absolute threshold and require a shared word. Tuned by `eval/retrieval.ts`. |
| Always-on rules | Notes tagged `always` (reply language, verbosity…) can't be found by prompt similarity. They load once per session and are excluded from per-prompt retrieval. |
| Injection | Claude: `SessionStart` (always rules) and `UserPromptSubmit` (`additionalContext`). OpenCode V2: `session.hook("prompt")` retrieves, then `session.hook("context")` pushes into `system` (not persisted). |
| Warm model | `garuna serve` (loopback, token, Host check) keeps the model loaded. Claude hooks call it within 800 ms and fall back to in-process, and the `SessionStart` hook auto-starts it. The OpenCode plugin is long-lived and holds the model itself. |
| Extraction | Always in a **detached** `garuna learn` process. Claude's SessionEnd budget is about 1.5 s, and `opencode run` exits before an in-process LLM call ends. Incremental per session through a turn cursor. Long sessions are read in overlapping windows (at most 4, most recent kept) instead of keeping only the tail. |
| Unclean exits | Every session is recorded when it starts (`state/pending-*`) and cleared once learned. The next session start of the same agent learns from recorded sessions idle for 30 min; three failures and it gives up. |
| Extractor | Pluggable: `claude-cli` (default, `claude -p --model haiku`, recursion guard `GARUNA_SKIP=1`, neutral cwd), `anthropic` (official SDK), `ollama`, `openai-compatible`, `none`. |
| Write mode | Auto-write when confidence ≥ 0.8, otherwise the inbox. **Global and `always` lessons always go to the inbox** (`learn.reviewBroad`, default on): they reach every project and both agents, so a misread or poisoned session must not become one silently. Duplicates are looked for in every scope visible from the project and include **rejected** notes, so a lesson you said no to is not learned again. Only near-identical text (cosine ≥ 0.98) skips the judge. |
| Conflicts | The top 3 neighbours with cosine ≥ 0.84 go to an LLM judge in **one** call (measured: contradictions score 0.86–0.94, unrelated rules 0.80–0.83; the old 0.95 auto-dedupe would have swallowed "answer in Spanish" vs "answer in English" at 0.944). On "contradicts" the new note supersedes the old one in the **same scope** only; a project rule contradicting a global one is logged as a `conflict` and both stay. Inbox notes apply their supersede on approval. |
| Privacy | Regex and entropy redaction before any provider call. The **per-directory denylist** turns off both inject and learn. The event log stores prompt hashes, never prompts. |
| Claude dist | Claude Code **plugin** (marketplace in this repo) **and** `garuna init --claude`, which does an idempotent, backed-up merge into `settings.json`. |
| OpenCode dist | **V2 plugin API** (`Plugin.define`, `@opencode/plugin`). `garuna init --opencode` writes `~/.config/opencode/plugins/garuna.ts`. V1 APIs are not supported. |
| Visibility | Claude Code's SessionStart hook shows the user a one-line `systemMessage` when learning added notes since the last notice (once across agents). `garuna stats` and `/api/stats` summarise injections per prompt, never-injected notes, learning and review outcomes from `events.jsonl`. OpenCode has no verified user-facing channel yet. |
| UIs | CLI, then the web dashboard (`garuna ui`), then the TUI (`garuna tui`). All three are implemented. |
| License | MIT. |

## Architecture

```
packages/
  core/             store, schema, index, retrieval, extraction, learn, redaction, config, server client
  cli/              `garuna` binary (also the hook and learn entrypoints)
  adapter-claude/   Claude Code plugin: hooks.json + handlers + settings.json merge
  adapter-opencode/ OpenCode V2 plugin
  web/              loopback server + dashboard (single HTML file)
  tui/              terminal review, no dependencies
```

Adapters stay thin: they translate agent events into `Garuna` facade calls
(`inject`, `alwaysBlock`, `learnSession`) and contain no memory logic.

### Store layout

```
notes/<ulid>.md     source of truth (one lesson per file)
index.sqlite        rebuildable cache: scope, status, tags, body, hash, vector
events.jsonl        created / status / superseded / injected (ids + scores) / learned / duplicate
state/              per-session learn cursors and locks, transient turn snapshots
logs/garuna.log     hook and plugin errors (hooks never fail the agent)
.token              0600 shared secret for the local server
```

## Measured (see `packages/core/eval/RESULTS.md`)

- Retrieval (22 notes, 30 English and Spanish prompts): P 0.80 / R 0.50 at
  the default. The baseline was P 0.60 / R 0.38 with an absolute cosine
  threshold. `retrieve()` takes p50 3 ms warm. A cold process takes about
  0.5 s, hence the server.
- Extraction (8 synthetic sessions × 3 runs, `claude-cli:haiku`, prompt v3):
  P 1.00 / R 1.00, no noise on "nothing to learn" sessions, and no secret
  leaks.
- Live: verified in Claude Code (plugin) and OpenCode 2.5.1, including a
  lesson learned in Claude and injected in OpenCode.

## Known limitations and next steps

- Retrieval recall is about 0.5. Misses are mostly inferential ("install axios"
  → "ask before adding dependencies"). Options: tag-based triggers written at
  extraction time, or an optional LLM rerank for borderline candidates.
- The extraction fixture is small (8 cases). Grow it from real, anonymised
  failure modes.
- The Claude transcript format is internal and undocumented. The parser is
  defensive and has fixtures, but may need updates when Claude Code changes it.
- Brute-force vector search is fine up to thousands of notes. Use sqlite-vec
  beyond that.
- Not published to npm yet. Installs come from a clone (see `release` skill).
