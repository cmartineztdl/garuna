# AGENTS.md

These instructions are for any AI coding agent working in this repo (Claude
Code, OpenCode, and others). This is the canonical file: `CLAUDE.md` only
imports it. Edit here.

## What this is

Zure Garuna is an open-source memory engine for coding agents. It learns lessons
from your corrections, stores them as Markdown notes, and injects the relevant
ones per prompt, across Claude Code and OpenCode. Read `docs/DESIGN.md` before
changing behaviour. Decisions recorded there are settled; to change one, update
the doc in the same change and say so.

## Stack and commands

- TypeScript on **Bun** (>= 1.3). Do not add Node-only APIs when a Bun
  equivalent exists (`bun:sqlite`, `Bun.file`, `Bun.spawn`).
- Bun workspaces monorepo under `packages/`: core, cli, adapter-claude,
  adapter-opencode, web, tui.
- `bun install` · `bun run test` · `bun run typecheck` ·
  `bun scripts/check-versions.ts` · `bun scripts/build-npm.ts` (the npm
  package users install; it bundles everything and brings its own Bun)
- Evals (in `packages/core`): `bun run eval:retrieval` (local, free),
  `bun run eval:extraction --runs 3` and `bun run eval:judge --runs 3` (these
  two call the extractor model: ask before running them).
- Try the CLI from source: `bun packages/cli/src/index.ts <cmd>`. For anything
  that writes, use a throwaway store: `GARUNA_STORE=$(mktemp -d)`.

## Ground rules

- **Engine and data never mix.** Never commit memory notes, transcripts,
  `config.json`, or anything from `~/.local/share/garuna`. Test fixtures are
  synthetic.
- **Adapters are thin.** Agent-specific code translates events into calls to
  `packages/core`. Logic goes in core with tests.
- **Hooks must never break the agent.** Catch everything, exit 0, log to
  `<store>/logs/garuna.log`, and stay under the latency budget (warm
  injection through `garuna serve` takes milliseconds; a cold process takes
  about 0.5 s). Slow work (extraction) always runs in a detached
  `garuna learn`.
- **Retrieval or extraction changes need eval numbers.** Run the evals and
  append the results to `packages/core/eval/RESULTS.md` with `--record`.
- **Privacy first.** Every transcript passes through redaction before any
  provider call. Respect the directory denylist in both inject and learn paths.
- **Recursion guard.** Anything that spawns an agent CLI sets `GARUNA_SKIP=1`,
  and every hook entrypoint checks it first.
- Do not write Claude or OpenCode hook and plugin APIs from memory. Use the
  `agent-adapters` skill, and re-verify against the official docs when unsure.

## Skills in this repo

They live in `.claude/skills/`, which Claude Code and OpenCode both discover:

- `agent-adapters`: Claude Code hooks and plugins, OpenCode plugins, and the
  event mapping between them.
- `memory-format`: note schema, scopes, lifecycle, index and retrieval rules.
- `extraction-eval`: tuning the extractor prompt and thresholds against
  fixtures.
- `release`: versioning, npm and plugin publishing, local dogfooding.

## Conventions

- Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`…), small PRs.
- Code, comments, docs and commit messages in English. Memory content can be
  in any language, so retrieval must handle multilingual text.
- Prefer tests in `bun test` next to the code (`*.test.ts`).
