---
name: agent-adapters
description: Reference for building garuna's agent adapters — Claude Code hooks and plugin packaging, OpenCode V2 plugins — and the event mapping between them (inject per prompt, learn at session end). Use when writing or changing packages/adapter-claude or packages/adapter-opencode, hooks.json, plugin manifests, the `garuna init` settings merge, or when the user asks how garuna plugs into Claude Code or OpenCode. Do not write hook/plugin APIs from memory; read the reference files here.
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

| garuna step | Claude Code | OpenCode V2 |
|---|---|---|
| Inject per prompt | `UserPromptSubmit` → `hookSpecificOutput.additionalContext` | `ctx.session.hook("prompt")` to retrieve and cache per session, then `ctx.session.hook("context")` to push onto `event.system` |
| Core set at start (optional) | `SessionStart` (stdout / additionalContext) | first `context` call for the session |
| Learn | `Stop` (turn end) or `SessionEnd` (spawn **detached**, since the budget is about 1.5 s) | `ctx.event.subscribe` → `session.idle` or `session.execution.succeeded` (debounced), plus `session.compaction.started` |
| Transcript source | `transcript_path` JSONL (internal format, may lag) and `last_assistant_message` on Stop | `ctx.session.context({ sessionID })` (typed messages) |
| Recursion guard | env `GARUNA_SKIP=1` checked first | same, and also skip sessions garuna created itself |

Details, payloads and caveats:

- [references/claude-code.md](references/claude-code.md): hooks, plugin and
  marketplace, `claude -p` as an extractor.
- [references/opencode.md](references/opencode.md): the V2 plugin API, events,
  session API, and the V1→V2 differences.

## Rules that apply to both adapters

1. **Never break the agent.** Wrap everything, always exit 0 or return normally,
   and log errors to the garuna log. A memory failure must never block a prompt.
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
