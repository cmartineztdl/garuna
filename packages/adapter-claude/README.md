# Zure Garuna — Claude Code plugin

Hooks that connect Claude Code to Zure Garuna's shared memory:

- `SessionStart` loads always-on rules and starts the local server.
- `UserPromptSubmit` injects the rules relevant to the prompt.
- `PreToolUse` (shell commands and MCP tools) gives the rules relevant to what
  the agent is about to do. Calls that can't be taken back, such as sending a
  message, wait once so the agent sees the rule first.
- `Stop` (in the background, at most every 20 minutes) and `PreCompact` learn
  while the session is still running.
- `SessionEnd` learns from the rest of the session.

It also adds a skill for "remember that…" requests.

Requires the `garuna` CLI on PATH (`npm install -g zure-garuna`). Without it,
the hooks do nothing. See the repository README.

```
/plugin marketplace add cmartineztdl/zure-garuna
/plugin install zure-garuna@zure-garuna
```
