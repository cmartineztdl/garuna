---
name: release
description: Version, build and publish Zure Garuna (npm packages, Claude Code plugin + marketplace, OpenCode plugin) and dogfood it locally before releasing. Use when the user asks to release, publish, bump versions, cut a changelog, install Zure Garuna locally from the working tree, or test the plugins end-to-end on their own machine.
---

# Release and dogfooding

## What ships

| Artifact | Source | Channel |
|---|---|---|
| `zure-garuna` npm package (CLI, core, web, TUI, both adapters bundled) | `bun scripts/build-npm.ts` → `dist/npm` | npm (`npm install -g zure-garuna`, then `garuna setup`); brings Bun as a dependency |
| Claude Code plugin | `packages/adapter-claude` | marketplace at repo root (`.claude-plugin/marketplace.json`, source `./packages/adapter-claude`) |
| OpenCode plugin | `packages/adapter-opencode` (`@zure-garuna/opencode`) | `garuna init --opencode` writes a single-file shim, or npm and `opencode.json` `"plugins"` |

All packages share **one version** (lockstep), and the plugin's `plugin.json`
`version` and the marketplace entry must match it.
`bun scripts/check-versions.ts` fails when they drift, and CI runs it.

Only `dist/npm` is published; the workspace packages stay
private sources. Before publishing, test the tarball as a user would, on a
PATH without Bun and with sandboxed config dirs:

```sh
bun scripts/build-npm.ts && (cd dist/npm && npm pack --pack-destination $L)
npm install -g --prefix $L/npm $L/zure-garuna-*.tgz
PATH=$L/npm/bin:/usr/bin:/bin:<dir with node, claude, opencode> \
  GARUNA_CONFIG=$L/config.json GARUNA_STORE=$L/store CLAUDE_CONFIG_DIR=$L/claude XDG_CONFIG_HOME=$L/xdg \
  garuna setup --yes
```

Set a non-default `server.port` in that config before testing hooks, or they
will talk to the real server. Check the name is free on npm before the first
publish.

## Dogfood locally (always before a release)

Use a **throwaway store** so experiments never touch real memories. Sandbox
everything: store, config, port, Claude config dir, and XDG config.

```sh
L=$(mktemp -d); mkdir -p $L/bin $L/proj
printf '#!/bin/bash\nexec bun %s/packages/cli/src/index.ts "$@"\n' "$PWD" > $L/bin/garuna && chmod +x $L/bin/garuna
echo '{"storePath":"'$L'/store","server":{"port":47911},"learn":{"minUserMessages":1}}' > $L/config.json
export PATH=$L/bin:$PATH GARUNA_CONFIG=$L/config.json
bun install && bun run test && bun run typecheck && bun scripts/check-versions.ts
claude plugin validate . && claude plugin validate ./packages/adapter-claude

# Claude Code, without installing:
(cd $L/proj && git init -q && claude -p --model haiku --plugin-dir "$OLDPWD/packages/adapter-claude" "…")
# OpenCode, private server, project-local shim:
mkdir -p $L/proj/.opencode/plugins
echo "export { default } from \"$PWD/packages/adapter-opencode/src/plugin.ts\";" > $L/proj/.opencode/plugins/garuna.ts
(cd $L/proj && opencode --standalone run --archived "…")
# Marketplace install without touching the real ~/.claude:
CLAUDE_CONFIG_DIR=$L/claude-home claude plugin marketplace add "$PWD" && CLAUDE_CONFIG_DIR=$L/claude-home claude plugin install zure-garuna@zure-garuna
```

Afterwards, stop only the `garuna serve` that the hooks started
(`lsof -t -iTCP:47911 -sTCP:LISTEN`).

Smoke checklist:

1. A prompt in each agent gets a `<garuna-memory>` block when a matching note
   exists, and nothing when none does.
2. A session containing a correction produces a note: active if confident,
   inbox otherwise.
3. A lesson learned in Claude is injected in OpenCode, and the reverse.
4. A denylisted directory produces no inject events and no learn events.
5. A hook failure, such as a corrupted index, doesn't break either agent.
6. With `GARUNA_SKIP=1` set, hooks do nothing (recursion guard), and the
   extractor's own `claude -p` runs produce no `injected` events.
7. Notes tagged `always` reach both agents (use a canary such as "end every
   reply with GARUNA-OK").

## Releasing

1. All of the following must pass: `bun run test`, `bun run typecheck`,
   `claude plugin validate`, the version-drift check, and the eval when the
   extractor or retrieval changed (`extraction-eval`).
2. Bump the version in lockstep, and update `CHANGELOG.md` from Conventional
   Commits.
3. Tag `vX.Y.Z`. Publish npm packages through CI with provenance, not from a
   laptop.
4. **Ask the user before** publishing to npm, pushing tags, or creating a GitHub
   release. These are public and outward-facing.

### Manual publish (when CI is unavailable)

The user runs this from their laptop (no provenance, since that needs CI):

```sh
git status                      # clean, on main, release commit in place
bun install && bun run test && bun run typecheck && bun scripts/check-versions.ts
bun scripts/build-npm.ts
(cd dist/npm && npm pack --dry-run)   # only bin/, dist/, garuna.svg, README.md, LICENSE, package.json
npm login                       # once; `npm whoami` to check
(cd dist/npm && npm publish --access public)   # asks for the 2FA code
npm view zure-garuna version
git tag v0.1.0 && git push origin main --tags
```

Then smoke-test from the registry: `npx zure-garuna@latest --version`.

## Never ship

Memory notes, transcripts, `config.json`, `.sqlite` indexes, or real
eval data. Check `npm pack --dry-run` output for every package before publishing.
