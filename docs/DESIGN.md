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
2. **Memory across projects.** Scopes are global, language/stack, and project. A
   lesson is not tied to the repo where it was learned.
3. **Relevance, not dumping.** Each prompt gets the top-k relevant memories.
   No CLAUDE.md that keeps growing.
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
| Runtime | TypeScript on **Bun** (bun:sqlite, fast startup). Bun is a prerequisite. |
| Store | Markdown notes in a neutral path, default `~/.local/share/garuna`. Configurable, and can point into an Obsidian vault. |
| Config | `~/.config/garuna/config.json` (never stored in a repo), with env overrides `GARUNA_*`. |
| Retrieval | **Embeddings from day one**: local in-process model (transformers.js / ONNX, small model such as bge-small) and a SQLite vector index. The Markdown is the source of truth, and the index can be rebuilt. Results are filtered by scope and ranked by similarity. |
| Injection | Per prompt: Claude `UserPromptSubmit` (additionalContext), and OpenCode V2 `session.hook("prompt")` to retrieve plus `session.hook("context")` to push into `system`. A small global "core" set at session start. |
| Extraction | Runs at session end/idle, always as a **detached** `garuna learn` process (Claude's SessionEnd budget is about 1.5 s). **Pluggable providers**: `claude -p`, Anthropic API, Ollama, OpenAI-compatible. |
| Write mode | **Auto-write above a confidence threshold**. Lessons below the threshold go to `inbox/` for review. |
| Conflicts | **Supersede and keep history**: the new note sets `supersedes:`, and the old note gets `status: superseded`, stops being injected, and is kept for audit. |
| Privacy | Secrets are redacted (regex and entropy) before any transcript leaves the process. A **per-directory denylist** turns extraction and injection off completely for those paths. |
| Claude dist | Claude Code **plugin** (marketplace in this repo) **and** a `garuna init` fallback that merges into `settings.json`. |
| OpenCode dist | **V2 plugin API** (`Plugin.define`, `@opencode/plugin`). npm package listed in `opencode.json` `"plugins"`, or a directory in `~/.config/opencode/plugins/`. V1 APIs are not supported. |
| UIs | Order: **CLI → web dashboard (localhost) → TUI**. |
| License | MIT. |

## Architecture

```
packages/
  core/            # store, schema, index, retrieval, extraction, redaction, config
  cli/             # `garuna` binary: init, list, search, show, approve, reject, edit, reindex, ui, doctor
  adapter-claude/  # Claude Code plugin: hooks.json + thin hook entrypoints → core
  adapter-opencode/# OpenCode plugin → core
  web/             # local dashboard (served by `garuna ui`)
  tui/             # later
```

Adapters stay thin: they translate agent events into calls to core and
contain no logic of their own.

### Memory note (source of truth)

```markdown
---
id: 01JF...            # ULID
scope: global | lang:typescript | project:<slug>
tags: [testing, rails]
confidence: 0.82
status: active | inbox | superseded | rejected
supersedes: [01JE...]
source: { agent: claude-code, session: <id>, project: <slug>, date: 2026-12-20 }
---
Never use generic try/catch in Rails controllers; let the middleware handle errors.
```

There is one lesson per file, which keeps diffs, review, and supersede simple.
The full spec lives in `.claude/skills/memory-format/`.

### Flows

- **Inject (per prompt):** prompt → embed → vector search filtered to scopes
  {global, matching lang, this project} with status=active → top-k above a
  similarity floor → a short `<garuna-memory>` block. Each injection is logged
  to `events.jsonl` so the dashboard can show it.
- **Learn (session end):** transcript → reduce (user and assistant text only) →
  redact → extractor → JSON lessons `{text, scope, tags, confidence}` → dedupe
  or supersede against neighbours → write (active, or inbox if below threshold).
- Hooks must stay fast and must not fail the agent. The learn step runs
  detached, and a `GARUNA_SKIP=1` guard prevents recursion when the extractor
  is `claude -p`.

## Open questions

- Should Claude learning trigger on `Stop` (per turn, debounced) or only `SessionEnd`? Claude transcripts are an internal format and may lag.
- Which default embedding model, and its size versus quality on short lesson
  text (bge-small-en-v1.5 vs nomic-embed-text-v1.5 vs multilingual-e5-small,
  since lessons may be in Spanish).
- How to detect project and language: git remote, manifest files, or both.
- Defaults for the auto-write threshold and top-k, to be set by the
  extraction eval (`.claude/skills/extraction-eval/`).
