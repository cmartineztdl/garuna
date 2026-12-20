# garuna — Claude Code plugin

Hooks that connect Claude Code to garuna's shared memory:

- `SessionStart` loads always-on rules and starts the local server.
- `UserPromptSubmit` injects relevant rules.
- `SessionEnd` learns from the session.

Requires the `garuna` CLI on PATH. Without it, the hooks do nothing. See the
repository README.

```
/plugin marketplace add <owner>/garuna
/plugin install garuna@garuna
```

Or in one step, on Claude Code 2.1.275 or later:

```
/plugin install garuna --marketplace <owner>/garuna
```
