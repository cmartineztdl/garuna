---
name: agent-adapters
description: Reference for building Zure Garuna's agent adapters — Claude Code hooks and plugin packaging, OpenCode V2 plugins — and the event mapping between them (inject per prompt, learn at session end). Use when writing or changing packages/adapter-claude or packages/adapter-opencode, hooks.json, plugin manifests, the `garuna init` settings merge, or when the user asks how Zure Garuna plugs into Claude Code or OpenCode. Do not write hook/plugin APIs from memory; read the reference files here.
---

# Agent adapters

Adapters are **thin**. Each one turns agent events into two core calls:

- `core.inject({ prompt, cwd, sessionId, agent })` returns a memory block or an empty string.
- `core.learn({ transcript, cwd, sessionId, agent })` runs detached and is
  fire-and-forget.

All logic, including scope detection, the denylist and redaction, lives in
`packages/core`. An adapter that needs an `if` about memory semantics is in
the wrong package.

## Event mapping

| Zure Garuna step | Claude Code | OpenCode V2 |
|---|---|---|
| Inject per prompt | `UserPromptSubmit` → local server `/api/inject` (800 ms), falling back to in-process → `hookSpecificOutput.additionalContext` | `session.hook("prompt")` retrieves into a per-session cache, then `session.hook("context")` pushes it onto `event.system` |
| Always-on rules | `SessionStart` → `alwaysBlock` as additionalContext (also auto-starts `garuna serve`) | pushed in `context` on every request |
| Memory for an action | `PreToolUse` (`^(Bash|mcp__.*)$`) → local server `/api/action` (500 ms, no cold fallback) → `additionalContext`, or a one-time `deny` for tools in `actions.hold` | not yet |
| Learn during the session | `Stop` (`async`, at most every `learn.midSession.everyMinutes`) and `PreCompact` → detached `garuna learn --keep` | the idle hook below |
| Learn | `SessionEnd` → detached `garuna learn --transcript` (1.5 s delay: transcript writes lag) | `session.hook("experimental.idle")`, debounced 2 min, plus flush on dispose → turns snapshot → detached `garuna learn --turns-file` |
| Transcript source | `transcript_path` JSONL (internal format, parsed defensively) | `ctx.session.context({ sessionID })` (typed messages) |
| Recursion guard | env `GARUNA_SKIP=1` checked first | same, at plugin setup |

What we verified live (2026-12-20): Claude Code via `claude -p --plugin-dir
packages/adapter-claude`, and OpenCode 2.5.1 via `opencode --standalone run`
with a project-local `.opencode/plugins/garuna.ts` shim. Repeat the
`release` skill's smoke checklist after any adapter change.

Lessons from that run:

- **OpenCode kills the process right after `run`.** An in-process LLM call on
  dispose never finishes, so hand work to a detached process.
- **Plugin `ctx.session.context()` returns `SessionMessageInfo[]`.** User
  messages have `.text`. Assistant messages have `.content[]`, with `text`,
  `reasoning` and `tool` parts.

Details, payloads and caveats:

- [references/claude-code.md](references/claude-code.md): hooks, plugin and
  marketplace, `claude -p` as an extractor.
- [references/opencode.md](references/opencode.md): the V2 plugin API, events,
  session API, and the V1→V2 differences.

## Rules that apply to both adapters

1. **Never break the agent.** Wrap everything, always exit 0 or return normally,
   and log errors to the Zure Garuna log. A memory failure must never block a prompt.
2. **Latency budget.** Injection must finish within about 300 ms warm. Keep the
   embedding model warm (a long-lived local daemon or a cached ONNX session) and
   time out gracefully to "no memory" rather than make the user wait.
3. **Denylist first.** Check `cwd` against `privacy.denylist` before reading the
   prompt or transcript.
4. **Detach learning.** Spawn `garuna learn --session … --agent …` as a detached
   process (`Bun.spawn` with stdio ignored and `unref()`), and pass it a
   transcript path or session id, never the raw transcript in argv.
5. **Idempotence.** OpenCode's `prompt` hook can run more than once, and Claude
   can resume or fork sessions. Key work by `(agent, sessionId, turn)`.
6. **Version-check the docs.** These APIs move fast. The OpenCode docs in the
   reference file were verified against opencode v2.5.1 and the Claude Code docs
   on 2026-12-20. If behaviour disagrees with them, re-fetch the official docs
   and update the reference file in the same change.
