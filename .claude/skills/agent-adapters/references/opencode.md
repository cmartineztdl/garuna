# OpenCode V2: plugins, events, sessions

Verified against opencode **v2.5.1** and opencode.ai/docs (V2) on 2026-12-20.
V2 replaced the V1 plugin API. Most blog posts, LLM answers, and the original
Gemini brainstorm describe **V1** (`chat.message`,
`experimental.chat.system.transform`, `{client, $}`), which **does not run on
V2**.

- Plugins: https://opencode.ai/docs/build/plugins/ and …/build/plugins/server/
- V1→V2 migration: https://opencode.ai/docs/build/plugins/migrate-v1/
- Events and HTTP API: https://opencode.ai/docs/build/api/
- Skills: https://opencode.ai/docs/skills/ · Instructions: https://opencode.ai/docs/instructions/

## Loading

- Auto-discovered: `.opencode/plugins/` (project) and
  `~/.config/opencode/plugins/` (global), as `.ts`/`.js` files or package dirs.
- Config: `"plugins": ["garuna-opencode", { "package": "…", "options": {…} }]`
  in `opencode.json`. The key is **plural**. Local paths must be directories.
- Package: depends on `@opencode/plugin`, and exports `"."` or `"./server"`
  (plus optional `"./tui"`).

## Shape

```ts
import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "garuna",
  async setup(ctx) {
    // ctx.location: { directory, project: { id, directory, canonical } }
    // ctx.options, ctx.storage (get/set/remove/scan), ctx.session, ctx.event, ctx.tool, …
    // No ctx.client and no ctx.$: use Bun.spawn for processes.
    return () => { /* cleanup: dispose hooks, abort subscriptions */ }
  },
})
```

## Per-prompt injection (recommended pattern)

```ts
const cache = new Map<string, string>() // sessionID → memory block

ctx.session.hook("prompt", async (event) => {
  // event.prompt.text is the user's input. Edits here PERSIST into history: do not modify.
  // May run more than once on concurrent submits, so it must be idempotent.
  cache.set(event.sessionID, await core.inject({ prompt: event.prompt.text, cwd: ctx.location.directory, … }))
})

ctx.session.hook("context", async (event) => {
  // Runs before EVERY model request in the loop (tool continuations too). Not persisted.
  const block = cache.get(event.sessionID)
  if (block) event.system.push({ type: "text", text: block })
})
```

- Do not rewrite `prompt.text` or attach files in the `prompt` hook, because
  those persist into history.
- Check the exact `SystemPart` and `Message` types in the installed
  `@opencode/plugin` typings. They were not fully confirmed from the docs.
- Alternative (experimental):
  `ctx.session.instructions.entry.put({ sessionID, key: "garuna", value })`
  renders a persistent `<context key="garuna">` block.

## Learning trigger

```ts
for await (const ev of ctx.event.subscribe({ types: ["session.idle", "session.execution.succeeded", "session.compaction.started"] })) {
  // payload is ev.data (NOT ev.properties). Debounce per session (e.g. 2 min of no new activity).
}
```

- `message.updated` does not exist in V2.
- Read the transcript with `await ctx.session.context({ sessionID })`. Messages
  are a typed union (`user`, `assistant`, `synthetic`, `system`, `skill`,
  `shell`, `compaction`, …), and assistant `content` holds text, reasoning and
  tool parts. Keep only user text and assistant text.
- `ctx.session.generate({ sessionID, prompt })` could run extraction with the
  user's configured OpenCode model. This is a possible "opencode" extractor
  provider.

## Bun

The opencode binary is Bun-compiled and plugins load in-process, so `Bun.*` and
`bun:sqlite` *should* be available, but the docs don't guarantee it. Keep Bun
calls behind core interfaces, and cover the plugin with a smoke test.

## Repo-level compatibility (used by this repo itself)

- Rules: `AGENTS.md` is primary. `CLAUDE.md` is read only when a directory has
  no AGENTS.md. The `"instructions"` config takes extra paths, globs or URLs.
- Skills: discovered in `.opencode/skills`, **`.claude/skills`** and
  `.agents/skills` (project), and in `~/.config/opencode/skills`,
  `~/.claude/skills` and `~/.agents/skills` (global). The id comes from the
  directory name, and `description` is required for the model to see the skill.
- Commands: `.opencode/commands/*.md` only. **`.claude/commands` is not read**,
  so put shared workflows in skills.
