<p align="center">
  <img src="packages/web/src/garuna.svg" width="128" alt="garuna icon: a brain, one half stone, one half wood">
</p>

<h1 align="center">Garuna</h1>

<p align="center">
  Shared, inspectable memory for coding agents.<br>
  <em>Garuna</em> is Basque for “brain”.
</p>

garuna learns from the corrections you make to **Claude Code** and **OpenCode**,
stores each lesson as a plain Markdown note that you own, and injects only the
relevant ones into each prompt. What you correct in one agent is remembered in
the other, across all your projects.

```
you:   "no, in this repo we use bun, never npm"         (Claude Code)
                ↓ session ends → lesson extracted → notes/01J….md
you:   "how do I install lodash here?"                  (OpenCode, next day)
agent: "bun add lodash — this repo uses bun, never npm."
```

- **One memory, many agents.** Thin adapters over a shared core.
- **Relevant, not everything.** A local multilingual embedding model with
  per-prompt retrieval, filtered by scope (global, language, stack, project).
  Topic-free preferences such as reply language are tagged `always` and load
  once per session.
- **You stay in control.** Markdown notes, a review inbox for low-confidence
  lessons, supersede history instead of deletion, and a CLI, web dashboard and
  TUI that show what was learned and what was injected where.
- **Private by default.** Embeddings run locally. Secrets are redacted before
  anything reaches the extractor. A per-directory denylist turns garuna off for
  sensitive repos. Your memories never live in this repo.

## The name

*Garuna* means "brain" in Basque (Euskara), a language older than any of its
neighbours and related to none of them. The icon is a brain made of stone and
wood, the materials things were kept in before paper: memory you can pick up
and look at. That is the idea of the project too. What your agents remember is
a folder of plain Markdown notes that you own, read and edit.

## Requirements

- [Bun](https://bun.sh) ≥ 1.3
- An extractor for learning. The default is `claude -p` (your Claude Code
  login); Anthropic API, Ollama and OpenAI-compatible are also supported.
- The first run downloads the embedding model (`multilingual-e5-small`,
  about 120 MB).

## Install

```sh
git clone <this repo> garuna && cd garuna
bun install
ln -s "$PWD/packages/cli/src/index.ts" ~/.bun/bin/garuna   # or any directory on PATH
garuna init                        # ~/.config/garuna/config.json + ~/.local/share/garuna
```

**Claude Code**: install the plugin from this repo's marketplace:

```
/plugin marketplace add /path/to/garuna
/plugin install garuna@garuna
```

or, without plugins: `garuna init --claude`. This merges hooks into
`~/.claude/settings.json` idempotently and keeps a backup.

**OpenCode** (V2): `garuna init --opencode` installs
`~/.config/opencode/plugins/garuna.ts`.

Then run `garuna doctor`.

## Use

garuna works on its own once installed. To look at what it learned:

```sh
garuna ui                  # dashboard: inbox review, edit, search, injection activity
garuna tui                 # the same review in the terminal
garuna inbox               # lessons waiting for approval
garuna approve <id>        # ids can be shortened to their last characters
garuna search "testing"    # semantic search
garuna preview "run the tests"   # what would be injected for this prompt, here
garuna add "Answer in Spanish." --tags always
garuna add "Use bun test, not jest." --scope project
```

Notes live in `~/.local/share/garuna/notes/<id>.md`, one rule per file. You can
edit them by hand, sync them with git, or point `storePath` into an Obsidian
vault.

## How it works

| Step | Claude Code | OpenCode |
|---|---|---|
| Always-on rules | `SessionStart` hook | system part on each request |
| Relevant rules per prompt | `UserPromptSubmit` → local server (warm model) | `prompt` hook + `context` hook |
| Learn | `SessionEnd` → detached `garuna learn` | idle/shutdown → detached `garuna learn` |

Learning reduces the session to user and assistant text, redacts secrets, and
asks the extractor for durable lessons. It then drops near-duplicates, lets the
model judge contradictions (the newer note supersedes the older one), and
writes the note: confident lessons go straight to `active`, the rest to the
inbox.

See [docs/DESIGN.md](docs/DESIGN.md) for the design and
[packages/core/eval/RESULTS.md](packages/core/eval/RESULTS.md) for measured
retrieval and extraction quality.

## Configuration

`~/.config/garuna/config.json` (`GARUNA_CONFIG` overrides the path, and
`GARUNA_STORE` overrides the store):

```json
{
  "storePath": "~/.local/share/garuna",
  "extractor": { "provider": "claude-cli", "model": "haiku" },
  "learn": { "autoWriteThreshold": 0.8 },
  "privacy": { "denylist": ["~/work/clients"], "redact": true }
}
```

Extractor providers:

- `claude-cli`
- `anthropic` (uses `ANTHROPIC_API_KEY` or `ant auth login`)
- `ollama`
- `openai-compatible`
- `none`, which disables learning

## Develop

```sh
bun run test && bun run typecheck
bun run --cwd packages/core eval:retrieval   # local, free
bun run --cwd packages/core eval:extraction  # calls the extractor model
```

Repo rules for AI agents are in [AGENTS.md](AGENTS.md), and the skills are in
`.claude/skills/`.

## License

MIT
