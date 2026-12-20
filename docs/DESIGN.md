# Zure Garuna — design

Zure Garuna is a shared, inspectable memory engine for coding agents. It learns from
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
| Retrieval | **Per-note calibration**: each vector's cosine is compared with its own mean and spread on a fixed set of generic prompts (`background.ts`), plus 1.0 per shared content word (max 2) and 0.25 for project rules. A note passes at 4.0 and only if it is within 0.5 of the best note; at most 3. Independent of store size, unlike the earlier pool z-score, which injected into 8 of 12 unrelated prompts at 100 notes. Pool scoring remains as `retrieval.scoring: "pool"`. Tuned by `eval/retrieval.ts`; see RESULTS.md. |
| Example prompts | Each note carries 4 generated prompts it should answer (`examples` in frontmatter, editable), matched like the rule text. Written by the extractor model in the detached learn run, for new notes and as a backfill of up to 20 older notes per run; `garuna examples` fills the rest. Largest single recall gain. |
| Follow-ups | A short prompt (≤ 3 content words) that finds nothing on its own is retried with the session's previous prompt, held in memory only. In Claude Code a note is not injected twice in a session (the conversation keeps it); the list resets after compaction or /clear. |
| Always-on rules | Notes tagged `always` (reply language, verbosity…) can't be found by prompt similarity. They load once per session and are excluded from per-prompt retrieval. |
| Injection | Claude: `SessionStart` (always rules) and `UserPromptSubmit` (`additionalContext`). OpenCode V2: `session.hook("prompt")` retrieves, then `session.hook("context")` pushes into `system` (not persisted). |
| Warm model | `garuna serve` (loopback, token, Host check) keeps the model loaded. Claude hooks call it within 800 ms and fall back to in-process, and the `SessionStart` hook auto-starts it. The OpenCode plugin asks the same server (starting it when `garuna` is on PATH) and falls back to its own engine. Warm, a prompt costs a few ms; at 1,000 notes about 7 ms plus the embedding, because parsed notes and decoded vectors are cached and checked by mtime and hash (`bun run bench`). |
| Extraction | Always in a **detached** `garuna learn` process. Claude's SessionEnd budget is about 1.5 s, and `opencode run` exits before an in-process LLM call ends. Incremental per session through a turn cursor. Long sessions are read in overlapping windows (at most 4, most recent kept) instead of keeping only the tail. Transcripts keep one-line agent actions (`[ran: …]`, `[edited …]`), the user's refusals of tool calls with their feedback, and interruptions: a refused action followed by "use X instead" is the clearest correction there is (prompt v4). Reads and searches are left out. |
| Unclean exits | Every session is recorded when it starts (`state/pending-*`) and cleared once learned. The next session start of the same agent learns from recorded sessions idle for 30 min; three failures and it gives up. |
| Extractor | Pluggable: `claude-cli` (default, `claude -p --model haiku`, recursion guard `GARUNA_SKIP=1`, neutral cwd), `anthropic` (official SDK), `ollama`, `openai-compatible`, `none`. |
| Write mode | Auto-write when confidence ≥ 0.8, otherwise the inbox. **Global and `always` lessons always go to the inbox** (`learn.reviewBroad`, default on): they reach every project and both agents, so a misread or poisoned session must not become one silently. Duplicates are looked for in every scope visible from the project and include **rejected** notes, so a lesson you said no to is not learned again. Only near-identical text (cosine ≥ 0.98) skips the judge. |
| Evidence | A lesson learned again in **another** session counts: `seen`, `last_seen` in frontmatter. An inbox note seen in 2 sessions becomes active (`learn.promoteAfterSessions`; broad ones still wait for review). A lesson re-learned in a session where its note was injected logs `ineffective`: the rule exists but the agent didn't follow it; `garuna stats` lists those notes. |
| Conflicts | The top 3 neighbours with cosine ≥ 0.84 go to an LLM judge in **one** call (measured: contradictions score 0.86–0.94, unrelated rules 0.80–0.83; the old 0.95 auto-dedupe would have swallowed "answer in Spanish" vs "answer in English" at 0.944). On "contradicts" the new note supersedes the old one in the **same scope** only; a project rule contradicting a global one is logged as a `conflict` and both stay. Inbox notes apply their supersede on approval. |
| Privacy | Regex and entropy redaction before any provider call. The **per-directory denylist** turns off both inject and learn. The event log stores prompt hashes, never prompts. |
| Install | One npm package, `garuna`, built by `scripts/build-npm.ts`: the CLI and the OpenCode plugin bundled for Bun, a Node launcher (`bin/garuna.cjs`), and a dependency on the `bun` npm package, so users need npm but not a Bun install. The model runtime and `@opencode/plugin` stay real dependencies. `garuna setup` is the guided path: settings, agents (asking first; hooks are not added when the Claude plugin is enabled), model download, doctor. Through the launcher a warm hook takes about 0.11 s. A Node port was not done: storage, server and process code use Bun APIs. |
| Claude dist | Claude Code **plugin** (marketplace in this repo) **and** `garuna init --claude`, which does an idempotent, backed-up merge into `settings.json`. |
| OpenCode dist | **V2 plugin API** (`Plugin.define`, `@opencode/plugin`). `garuna init --opencode` writes `~/.config/opencode/plugins/zure-garuna.ts`. V1 APIs are not supported. |
| Visibility | Claude Code's SessionStart hook shows the user a one-line `systemMessage` when learning added notes since the last notice (once across agents). `garuna stats` and `/api/stats` summarise injections per prompt, never-injected notes, learning and review outcomes from `events.jsonl`. OpenCode has no verified user-facing channel yet. |
| Block wording | Plain list in `<garuna-memory>`. A framing line ("rules this user taught you…") is available as `retrieval.framing` and off until `eval/adherence.ts` shows it helps. |
| UIs | CLI, then the web dashboard (`garuna ui`), then the TUI (`garuna tui`). All three are implemented. |
| Identity | *Zure garuna* is Basque for "your brain". The npm package, the plugins and the repo are `zure-garuna`; the command stays `garuna` (the npm package also installs `zure-garuna`, so `npx zure-garuna setup` works), and so do the data paths, `GARUNA_*` variables, the `<garuna-memory>` block and the hook commands, so existing installs keep working. The icon (`packages/web/src/garuna.svg`) is a brain with a stone hemisphere and a wooden one. The UIs share its palette: stone grey for structure, oak for the accent and selection, moss for active rules; the terminal mark is `◖◗`. |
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

- Retrieval, original suite (22 notes, 30 prompts): P 0.95 / R 0.56, no
  noise on unrelated prompts. Extended suite (102 notes, 57 prompts):
  P 0.72 / R 0.53, no noise on unrelated prompts (pool scoring: 0.23 / 0.42,
  8 of 12 noisy). `retrieve()` takes a few ms warm; a cold process about
  0.5 s, hence the server.
- Extraction (8 synthetic sessions × 3 runs, `claude-cli:haiku`, prompt v3):
  P 1.00 / R 1.00, no noise on "nothing to learn" sessions, and no secret
  leaks.
- Live: verified in Claude Code (plugin) and OpenCode 2.5.1, including a
  lesson learned in Claude and injected in OpenCode.

## Known limitations and next steps

- Retrieval recall is about 0.5. Remaining misses: situations the generated
  examples don't cover, and Spanish prompts for English rules. Next options:
  more or user-edited examples, or an optional LLM rerank for borderline
  candidates.
- The extraction fixture is small (8 cases). Grow it from real, anonymised
  failure modes.
- The Claude transcript format is internal and undocumented. The parser is
  defensive and has fixtures, but may need updates when Claude Code changes it.
- Brute-force vector search is fine up to thousands of notes. Use sqlite-vec
  beyond that.
- Not published to npm yet. Installs come from a clone (see `release` skill).
