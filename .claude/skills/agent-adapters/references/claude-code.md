# Claude Code: hooks, plugin, headless

Verified against code.claude.com/docs on 2026-12-20. The hooks page is very
large, so check exact JSON against it before relying on edge cases.

- Hooks: https://code.claude.com/docs/en/hooks.md (guide: hooks-guide.md)
- Plugins: https://code.claude.com/docs/en/plugins-reference.md
- Marketplace: https://code.claude.com/docs/en/plugins/marketplace-reference.md
- Headless: https://code.claude.com/docs/en/headless.md

## Hook input (stdin JSON)

Common fields: `session_id`, `transcript_path`, `cwd`, `hook_event_name`,
`permission_mode`, plus others such as `prompt_id` and `effort`. Ignore fields
you don't use, since the set grows.

| Event | Extra fields that matter to Zure Garuna |
|---|---|
| `SessionStart` | `source`: startup, resume, clear, compact or fork. Also usable as a matcher. |
| `UserPromptSubmit` | `prompt` (pasted text already expanded) |
| `Stop` | `stop_hook_active`, `last_assistant_message` |
| `SessionEnd` | `reason`: clear, resume, logout, prompt_input_exit or other |
| `PreCompact` | `trigger`: manual or auto |

## Injecting context

- On exit 0, plain stdout becomes context for `SessionStart` and
  `UserPromptSubmit`.
- Prefer the JSON form, which is explicit:

```json
{ "hookSpecificOutput": { "hookEventName": "UserPromptSubmit", "additionalContext": "<garuna-memory>…</garuna-memory>" } }
```

- Each string is capped at **10,000 chars**. Anything larger is spilled to a
  file. Keep the block well under the cap (`retrieval.maxInjectChars`).
- Exit codes: 0 means OK. 2 means block: for UserPromptSubmit that rejects the
  prompt, so **never** use it in garuna. Any other code is a non-blocking error.

## Timeouts

- `UserPromptSubmit` defaults to 30 s. Set a much smaller per-hook `timeout`
  and enforce our own budget internally.
- `SessionEnd` shares a budget of about **1.5 s**
  (`CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`). Only spawn a detached
  `garuna learn` there.
- On timeout the output, including additionalContext, is discarded.

## Transcript

- `~/.claude/projects/<cwd-slug>/<session>.jsonl`. **The format is internal and
  undocumented, and changes between versions.** It is also written
  asynchronously, so the latest turn may be missing at hook time.
- Parse it defensively in one isolated module of core
  (`transcript/claude.ts`), with fixtures per Claude Code version. Keep only
  user and assistant text and drop tool payloads.
- Use `last_assistant_message` from `Stop` when the final text is needed.

## Plugin layout (packages/adapter-claude)

```
.claude-plugin/plugin.json      # only "name" required; add version, description, license, repository
hooks/hooks.json                # { "description": "...", "hooks": { "<Event>": [ { "matcher": "...", "hooks": [ { "type": "command", ... } ] } ] } }
bin/                            # added to Bash PATH when enabled
skills/<name>/SKILL.md          # optional: a "garuna" skill to search or record memory on demand
```

- `${CLAUDE_PLUGIN_ROOT}` is the install dir and changes on update.
  `${CLAUDE_PLUGIN_DATA}` (`~/.claude/plugins/data/<id>/`) is persistent. Both
  are also env vars in hook processes.
- Zure Garuna's store is **not** `CLAUDE_PLUGIN_DATA`: it lives in the neutral
  store path so OpenCode can share it, and so it survives uninstall.
- Prefer exec form (`"command"` plus `"args"`) so paths need no quoting.
- A CLAUDE.md at the plugin root is **not** loaded.
- Validate with `claude plugin validate <dir>`, and test without installing
  using `claude --plugin-dir <dir>`.

## Marketplace (repo root `.claude-plugin/marketplace.json`)

Required: `name`, `owner: {name}`, `plugins: [{ name, source }]`. A source can be
a relative path (`"./packages/adapter-claude"`), a github or git-subdir entry,
or `{"source":"npm","package":"…"}`. Users install with:

```
/plugin marketplace add <owner>/garuna
/plugin install zure-garuna@zure-garuna
```

## Fallback: `garuna init --claude`

Merge into `~/.claude/settings.json` under `hooks.<Event>[]`:

- Idempotent: match existing Zure Garuna entries by command path.
- Never reorder or drop the user's entries.
- Write atomically (temp file and rename) and back up first.
- `garuna uninstall` removes only Zure Garuna's own entries.

## `claude -p` as an extractor provider

- Flags: `-p`, `--model haiku`, `--output-format json` (check `is_error`; the
  docs note `subtype` can be "success" even on API errors),
  `--json-schema`, `--max-turns 1`, `--no-session-persistence`.
- **Recursion:** without `--bare`, `claude -p` runs project hooks, so Zure Garuna's
  own hooks would fire again. Always set `GARUNA_SKIP=1` in the child's env, and
  have every hook entrypoint exit immediately when it's set.
- `--bare` skips hooks, plugins, CLAUDE.md and memory, but needs
  `ANTHROPIC_API_KEY` because it does not use subscription login. Offer it as
  an option, not the default.
- Run with `cwd` set to a neutral temp dir so project hooks and `.mcp.json`
  don't load.
