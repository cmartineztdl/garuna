---
name: release
description: Version, build and publish garuna (npm packages, Claude Code plugin + marketplace, OpenCode plugin) and dogfood it locally before releasing. Use when the user asks to release, publish, bump versions, cut a changelog, install garuna locally from the working tree, or test the plugins end-to-end on their own machine.
---

# Release and dogfooding

## What ships

| Artifact | Source | Channel |
|---|---|---|
| `garuna` CLI and core | `packages/cli`, `packages/core` | npm (`bunx garuna …`) |
| Claude Code plugin | `packages/adapter-claude` | marketplace in this repo (`.claude-plugin/marketplace.json`) |
| OpenCode plugin | `packages/adapter-opencode` | npm, listed in `opencode.json` `"plugins"` |

All packages share **one version** (lockstep), and the plugin's `plugin.json`
`version` and the marketplace entry must match it. Add a check script that fails
when they drift.

## Dogfood locally (always before a release)

Use a **throwaway store** so experiments never touch real memories:

```sh
export GARUNA_STORE=$(mktemp -d)      # or a fixed ~/.local/share/garuna-dev
bun install && bun test
bun run packages/cli/src/index.ts doctor

# Claude Code, without installing:
claude --plugin-dir ./packages/adapter-claude
claude plugin validate ./packages/adapter-claude

# OpenCode: point a project at the local dir (must be a directory, not a file)
#   opencode.json → { "plugins": ["/abs/path/to/garuna/packages/adapter-opencode"] }
```

Smoke checklist:

1. A prompt in each agent gets a `<garuna-memory>` block when a matching note
   exists, and nothing when none does.
2. A session containing a correction produces a note: active if confident,
   inbox otherwise.
3. A lesson learned in Claude is injected in OpenCode, and the reverse.
4. A denylisted directory produces no inject events and no learn events.
5. A hook failure, such as a corrupted index, doesn't break either agent.
6. With `GARUNA_SKIP=1` set, hooks do nothing (recursion guard).

## Releasing

1. All of the following must pass: `bun test`, typecheck, lint,
   `claude plugin validate`, the version-drift check, and the eval when the
   extractor or retrieval changed (`extraction-eval`).
2. Bump the version in lockstep, and update `CHANGELOG.md` from Conventional
   Commits.
3. Tag `vX.Y.Z`. Publish npm packages through CI with provenance, not from a
   laptop.
4. **Ask the user before** publishing to npm, pushing tags, or creating a GitHub
   release. These are public and outward-facing.

## Never ship

Memory notes, transcripts, `config.json`, `.sqlite` indexes, or real
eval data. Check `npm pack --dry-run` output for every package before publishing.
