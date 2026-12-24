# Zure Garuna — design

Zure Garuna is a shared, inspectable memory engine for coding agents. It learns from
the corrections you make to Claude Code, OpenCode, and future agent CLIs, stores
those lessons as plain Markdown that you own, and injects only the relevant
ones into each prompt.

Origin: a Gemini brainstorm (2026-12-18) on hook-based agent memory, which was
then sharpened in a design Q&A. This file records the decisions. Change it
whenever a decision changes.

## Goals

1. **One memory across agents.** A lesson learned in Claude Code applies in
   OpenCode, and the reverse. Adding an agent means adding one adapter.
2. **Memory across projects.** Scopes are global, language, stack, and project.
   A lesson is not tied to the repo where it was learned.
3. **Relevance, not dumping.** Each prompt gets only the relevant memories. No
   CLAUDE.md that keeps growing.
4. **Visible and controllable.** Plain Markdown, plus a CLI, a web dashboard, and
   a TUI, so you can see what was learned and what was injected where.
5. **Open source from day one** (MIT). Engine and data are strictly separate:
   the repo never contains anyone's memories.

## Non-goals (for now)

- Hosted or sync service. Sync is the user's business (git, Syncthing, iCloud…).
- Replacing CLAUDE.md or AGENTS.md for hard, static project rules.
- Multi-user or shared team memory.

## Decisions

| Topic | Decision |
|---|---|
| Runtime | TypeScript on **Bun** ≥ 1.3 (bun:sqlite, fast startup). Bun workspaces monorepo. |
| Store | One Markdown note per lesson in `~/.local/share/garuna/notes/`. Configurable, and can point into an Obsidian vault. Status lives in frontmatter, so notes never move. |
| Config | `~/.config/garuna/config.json` (never stored in a repo), with `GARUNA_CONFIG` and `GARUNA_STORE` overrides. |
| Embeddings | Local, in-process `Xenova/multilingual-e5-small` (q8, 384-dim, about 120 MB). Notes and prompts use the symmetric `query:` prefix (measured better). The SQLite index can be rebuilt from the notes. |
| Retrieval | **Per-note calibration**: each vector's cosine is compared with its own mean and spread on a fixed set of generic prompts (`background.ts`), plus 1.0 per shared content word (max 2) and 0.25 for project rules. The word bonus fades in long prompts (× 8 / content words, once past 8): a long message shares an ordinary word with almost any rule, and one such word used to carry weak matches over the line (13 rules injected in a real 22-prompt session, 2 after). `garuna why <prompt>` prints each close rule's score and what it was made of. A note passes at 4.0 and only if it is within 0.5 of the best note; at most 3. Independent of store size, unlike the earlier pool z-score, which injected into 8 of 12 unrelated prompts at 100 notes. Pool scoring remains as `retrieval.scoring: "pool"`. Tuned by `eval/retrieval.ts`; see RESULTS.md. |
| Example prompts | Each note carries 4 generated prompts it should answer (`examples` in frontmatter, editable), matched like the rule text. Written by the extractor model in the detached learn run, for new notes and as a backfill of up to 20 older notes per run; `garuna examples` fills the rest. Largest single recall gain. |
| Matching apart from the rule text | The note body is what the agent is told; what brings it up is in the frontmatter and can be changed without touching the body. `when`: one line for the situation; a note that has one is matched on it **instead of** its rule text (the rule text still serves duplicates and search), so a rule can be shortened or reworded without changing when it comes up. Notes without `when` behave as before, which is why the eval numbers did not move. `not`: prompts the rule must stay out of; it is held back when the prompt is closer to one of them than to anything it should match. `triggers`: words or phrases (`*` is a wildcard, matched whole, without case or accents) that bring the rule up whatever its score, looked for in the prompt and, at action time, also in the tool name and the raw command; most rules about a tool ("acli", "mcp__*slack*") are better served by this than by similarity. Triggered rules come first and still count towards `topK`. The dashboard's "When it comes up" panel edits all four and tries a prompt against the unsaved draft (`/api/why` with `draft`), with one click to add the tried prompt as an example or a counter-example. `when` is written by hand for now: generating it needs an extraction eval first. |
| Memory at action time | A rule matters most when it applies, and the prompt often doesn't mention it ("tell the team we shipped" → a Slack message). In Claude Code a `PreToolUse` hook on shell commands and MCP tools (`^(Bash|mcp__.*)$`) matches the call against the notes like a prompt: the agent's one-line description of a command (the raw command as a fallback), or an MCP tool's name plus the text it carries. Stricter thresholds than prompts (`actions.calMin` 5, `actions.lexWeight` 0.5), because most calls are routine: silent on 18 of 18 routine calls in the eval, right rule for 57%. The rule arrives as `additionalContext` next to the tool's result, with no permission decision. Calls that can't be taken back (`actions.hold`, by default MCP tools that send, post, publish, reply or schedule) are **denied once** with the rule as the reason, so the agent sees it before acting; the same note never holds twice in a session. Only the warm server is asked (500 ms), never a cold process. Only calls that got a note are logged. OpenCode: not yet. |
| Follow-ups | A short prompt (≤ 3 content words) that finds nothing on its own is retried with the session's previous prompt, held in memory only. In Claude Code a note is not injected twice in a session (the conversation keeps it), by prompt or at action time. What a session was given is kept on disk (`state/given-<session>`, ids only), not in the server's memory, so a restarted server or a cold hook process does not give it again. The list is cleared after compaction or /clear, when the agent no longer has it (logged as `session-reset` with the reason), and dropped after 7 days without activity; a session resumed later than that gets its rules again. |
| Always-on rules | Notes tagged `always` (reply language, verbosity…) can't be found by prompt similarity. They load once per session and are excluded from per-prompt retrieval. |
| Injection | Claude: `SessionStart` (always rules) and `UserPromptSubmit` (`additionalContext`). OpenCode V2: `session.hook("prompt")` retrieves, then `session.hook("context")` pushes into `system` (not persisted). |
| Warm model | `garuna serve` (loopback, token, Host check) keeps the model loaded. Claude hooks call it within 800 ms and fall back to in-process, and the `SessionStart` hook auto-starts it. The OpenCode plugin asks the same server (starting it when `garuna` is on PATH) and falls back to its own engine. Warm, a prompt costs a few ms; at 1,000 notes about 7 ms plus the embedding, because parsed notes and decoded vectors are cached and checked by mtime and hash (`bun run bench`). |
| Rule language | Every rule is written in one language, `learn.language` (default English, asked by `garuna setup`), whatever language the session was in. Writing each rule in the user's language, the earlier choice, filled a bilingual user's memory with the same rules in two languages, which the duplicate check (cosine 0.98) does not catch. `"auto"` restores it. Commands, code and quoted text are kept as written. Example prompts stay in the language the user types. `garuna translate` rewrites existing notes in place: a translation is not a new rule, so it is not a supersede. |
| Extraction | Always in a **detached** `garuna learn` process. Claude's SessionEnd budget is about 1.5 s, and `opencode run` exits before an in-process LLM call ends. Incremental per session through a turn cursor. Long sessions are read in overlapping windows (at most 4, most recent kept) instead of keeping only the tail. Transcripts keep one-line agent actions (`[ran: …]`, `[edited …]`), the error an action ended with (`[failed: …]`), the user's refusals of tool calls with their feedback, and interruptions: a refused action followed by "use X instead" is the clearest correction there is. Reads and searches are left out. |
| Learning during a session | Not only at the end: in Claude Code a background `Stop` hook starts a detached `garuna learn --keep` at most every `learn.midSession.everyMinutes` (20), and `PreCompact` always does. The per-session turn cursor makes each run read only what is new, so a long session is no longer cut to its last windows. `--keep` leaves the session recorded, so its end or an unclean exit is still learned from. OpenCode already learns on idle. |
| Learning from history | `garuna history [--days 30] [--limit 20] [--dry-run]` reads past Claude Code sessions (`<claude config>/projects/*/*.jsonl`) that were never learned from, skipping the denylist and sessions touched in the last 30 minutes. It fills an empty memory on day one. Every lesson from it goes to the inbox (`review`), whatever its confidence. |
| What is learned | Prompt v8. Only rules about **how the agent works** (communication, tools and commands, what not to touch or to ask first, how to test, commit, review and ship), keeping repo-specific names. v7 stated this without the last part and turned "don't edit token.ts" into "don't edit shared files". Product and design decisions about what a project builds ("the sidebar stays fixed", "suggestions go in the Inbox") are not learned, even with "always" or "never": they are that product's requirements and belong in its own docs, and v6 was filling project memory with them. Besides corrections, preferences and repeated instructions: explicit approval of a way of working ("always do it like that"; plain thanks is not approval); **discoveries**, what the agent found out the hard way in the session (an action failed, another way worked, the cause is lasting and not readable from the repo), stored with `kind: discovery`, never global, confidence capped at 0.7 and always sent to the inbox, since they are the agent's conclusion and not the user's word (`learn.discoveries`); and **temporary circumstances** ("CI minutes are used up this month"), stored with an `expires` date. Not learned yet: what the user changes by hand after the agent's edit. |
| Expiry and archive | A note past its `expires` day is archived on the next injection or tidy. `archived` is a fifth status: retired without a judgement. Unlike `rejected`, it does not stop the same lesson from being learned again. |
| Upkeep | `garuna tidy` (and at most once a day after a learn run, `tidy.auto`). It never changes an active rule on its own. **Suggestions** (shown in the dashboard, where they can be accepted or dismissed for good): notes not injected for `tidy.unusedDays` (90), and notes injected in at least 60% of the last 30 days' sessions where they could be, which are static in practice and belong in AGENTS.md or CLAUDE.md. **Proposals** written by the extractor model, at most 5 per run, as inbox notes with a `reason` and a `supersedes` list, so approving one retires what it replaces: a clearer wording for a rule corrected again twice or more while injected, a merge of same-scope notes at cosine ≥ 0.9 (the model writes the merged rule or declines; requiring the judge to call them duplicates dropped every real pair, because close rules overlap and are rarely identical; when the two disagree nothing is merged and a `conflict` suggestion is shown instead), and one global rule for the same rule found in 3 or more projects. A note with a proposal waiting or turned down is not proposed again. |
| Usage tracking | Every injection is an event with the note ids, the route (`via`: prompt, `action`, or `session` for always-rules), the agent, the session and the project. `usageByNote` counts per note over the whole log (total, 7 and 30 days, per route, distinct sessions, last time); `computeStats` adds a per-day series. The dashboard shows the count and the history on each note and has a Usage tab (totals, notes injected per day, a table per note, suggestions); the TUI shows the count per note and can sort by it; `garuna usage [<id>]` prints the same. The event log is read incrementally (it is append-only). |
| Cost | What running it costs is counted, not guessed. **Learning**: every call to the extractor model logs an `llm` event with the model that answered, what the call was for (extract, judge, examples, amend, translate, a tidy task) and its token counts, never its text. The cost is the provider's own figure when it gives one (the `claude` CLI reports `costUSD` per model, at list prices, also on a subscription where nothing is billed per call); for the API, Ollama and OpenAI-compatible servers, which report tokens only, it comes from `costs` in the config (USD per million tokens, by model) and is shown as unknown without it. No prices are built in: they would go stale. **Injection**: each `injected` event carries the size of the block, counted (`chars`, `words`); tokens are an estimate (characters / 4) and are always shown next to the two counts. Older events are sized from the notes as they are now. These tokens are read by the agent's own model, so they are shown as tokens per session, not priced. Matching is local and free. `garuna stats` and the Usage tab show both: cost and tokens per model and per kind of call, cost per learning run, and characters, words and estimated tokens per session, with their spread over the sessions that got memory (mean, median, p75, p90, p95, max; percentiles by linear interpolation). Counted from this version on; nothing before it can be recovered. |
| Dashboard paths | Each page of the dashboard has its own path, so a reload or a shared link lands where you were: `/` (neurons), `/rule/<id>` (one neuron in focus), `/list` and `/list/<id>`, `/inbox`, `/usage` (`?days=7` or `90`), `/retired`, `/activity`. The server answers all of them with the same page and the page reads the path; back and forward move between pages. |
| Unclean exits | Every session is recorded when it starts (`state/pending-*`) and cleared once learned. The next session start of the same agent learns from recorded sessions idle for 30 min; three failures and it gives up. |
| Extractor | Pluggable: `claude-cli` (default, `claude -p --model haiku`, recursion guard `GARUNA_SKIP=1`, neutral cwd), `anthropic` (official SDK), `ollama`, `openai-compatible`, `none`. |
| Write mode | Auto-write when confidence ≥ 0.8, otherwise the inbox. **Global and `always` lessons always go to the inbox** (`learn.reviewBroad`, default on): they reach every project and both agents, so a misread or poisoned session must not become one silently. Duplicates are looked for in every scope visible from the project and include **rejected** notes, so a lesson you said no to is not learned again. Only near-identical text (cosine ≥ 0.98) skips the judge. |
| Evidence | A lesson learned again in **another** session counts: `seen`, `last_seen` in frontmatter. An inbox note seen in 2 sessions becomes active (`learn.promoteAfterSessions`; broad ones still wait for review). A lesson re-learned in a session where its note was injected logs `ineffective`: the rule exists but the agent didn't follow it; `garuna stats` lists those notes. |
| Additions to a rule | The judge has a fourth answer, `refines`: the new lesson is about the same situation as an existing rule and adds to it (a detail, an exception, a stricter condition). Written as a second note, the two drift apart and both have to be kept up; in real use one rule ended up as four notes. So the model writes the old rule with the addition (`amendRule`) and it waits in the inbox with `supersedes: [old]`, keeping the old rule's examples, `when`, `not` and `triggers`; approving retires the old wording, which stays as the rule's earlier version. If the old one was itself still in the inbox it is rewritten in place. Same scope only; when the model can't write one rule, the lesson becomes a note of its own as before. |
| Same rule across projects | Duplicates used to be looked for only in the scopes visible from the session's directory, so a session that moved between two repositories wrote the same rule in both. The closest active rule in the **other** projects now goes to the judge too; if it is the same rule, the lesson is proposed once as a global rule that replaces the project one (inbox, never auto-written). Discoveries are left out: they are never global. |
| Review feedback | A rejection can say why, in one click (`rejected_reason`): `covered`, `one-off`, `not-agent`, `wrong`, `not-worth`. A reason instead of a score, because each one asks for a different fix and a number asks for none. The most recent turned-down lessons with a reason (`learn.feedbackExamples`, 8; `covered` left out, since it says nothing about the kind of lesson) are shown to the extractor before the transcript, so that kind stops being proposed; with none, the prompt is byte-for-byte what it was. A waiting lesson can be edited before approving ("Save and approve"); the `edited` event records which fields changed. The inbox is read by topic: waiting lessons that say nearly the same (rule text cosine ≥ 0.92) are grouped, each shows the rule in use it sits next to ("it's the same: drop it", or one rule written from both) and the closest lesson that was turned down, and those go last. `garuna stats` and the Usage tab show kept / turned down per extraction prompt version (new notes record it in `source.prompt`), the number a prompt change should move. Not done: rating a single injection ("this rule should not have come up here") after the fact, because the log keeps prompt hashes, not prompts; the playground's counter-examples cover it by hand. |
| Conflicts | The top 3 neighbours with cosine ≥ 0.84 go to an LLM judge in **one** call (measured: contradictions score 0.86–0.94, unrelated rules 0.80–0.83; the old 0.95 auto-dedupe would have swallowed "answer in Spanish" vs "answer in English" at 0.944). On "contradicts" the new note supersedes the old one in the **same scope** only; a project rule contradicting a global one is logged as a `conflict` and both stay. Inbox notes apply their supersede on approval. |
| Privacy | Regex and entropy redaction before any provider call. The **per-directory denylist** turns off both inject and learn. The event log stores prompt hashes, never prompts. |
| Install | One npm package, `garuna`, built by `scripts/build-npm.ts`: the CLI and the OpenCode plugin bundled for Bun, a Node launcher (`bin/garuna.cjs`), and a dependency on the `bun` npm package, so users need npm but not a Bun install. The model runtime and `@opencode/plugin` stay real dependencies. `garuna setup` is the guided path: settings, agents (asking first; hooks are not added when the Claude plugin is enabled), model download, doctor. Through the launcher a warm hook takes about 0.11 s. A Node port was not done: storage, server and process code use Bun APIs. |
| Claude dist | Claude Code **plugin** (marketplace in this repo) **and** `garuna init --claude`, which does an idempotent, backed-up merge into `settings.json`. |
| OpenCode dist | **V2 plugin API** (`Plugin.define`, `@opencode/plugin`). `garuna init --opencode` writes `~/.config/opencode/plugins/zure-garuna.ts`. V1 APIs are not supported. |
| Visibility | Claude Code's SessionStart hook shows the user a one-line `systemMessage` when learning added notes since the last notice (once across agents). `garuna stats` and `/api/stats` summarise injections per prompt, never-injected notes, learning and review outcomes from `events.jsonl`. OpenCode has no verified user-facing channel yet. |
| Block wording | Plain list in `<garuna-memory>`. A framing line ("rules this user taught you…") is available as `retrieval.framing` and off until `eval/adherence.ts` shows it helps. |
| UIs | CLI, then the web dashboard (`garuna ui`), then the TUI (`garuna tui`). All three are implemented. |
| Identity | *Zure garuna* is Basque for "your brain". The npm package, the plugins and the repo are `zure-garuna`; the command stays `garuna` (the npm package also installs `zure-garuna`, so `npx zure-garuna setup` works), and so do the data paths, `GARUNA_*` variables, the `<garuna-memory>` block and the hook commands, so existing installs keep working. The icon (`packages/web/src/garuna.svg`) is a brain with a stone hemisphere and a wooden one. The UIs share its palette: stone grey for structure, oak for the accent and selection, moss for active rules; the terminal mark is `◖◗`. |
| License | MIT. |

## Architecture

```
packages/
  core/             store, schema, index, retrieval, extraction, learn, redaction, config, server client
  cli/              `garuna` binary (also the hook and learn entrypoints)
  adapter-claude/   Claude Code plugin: hooks.json + handlers + settings.json merge
  adapter-opencode/ OpenCode V2 plugin
  web/              loopback server + dashboard (single HTML file)
  tui/              terminal review, no dependencies
```

Adapters stay thin: they translate agent events into `Garuna` facade calls
(`inject`, `alwaysBlock`, `learnSession`) and contain no memory logic.

### Store layout

```
notes/<ulid>.md     source of truth (one lesson per file)
index.sqlite        rebuildable cache: scope, status, tags, body, hash, vector
events.jsonl        created / status (why: reject reason) / superseded / edited (changed fields) / amended / injected (ids + scores, via, project, chars, words) / llm (model, purpose, tokens, cost) / learned / duplicate / ineffective / tidy
state/              per-session learn cursors and locks, notes already given (7 days), transient turn snapshots, tidy suggestions
logs/garuna.log     hook and plugin errors (hooks never fail the agent)
.token              0600 shared secret for the local server
```

## Measured (see `packages/core/eval/RESULTS.md`)

- Retrieval, original suite (22 notes, 30 prompts): P 0.95 / R 0.56, no
  noise on unrelated prompts. Extended suite (102 notes, 57 prompts):
  P 0.72 / R 0.53, no noise on unrelated prompts (pool scoring: 0.23 / 0.42,
  8 of 12 noisy). `retrieve()` takes a few ms warm; a cold process about
  0.5 s, hence the server.
- Action-time retrieval (18 tool calls that should get a rule, 18 routine
  ones, 103 notes): P 0.65 / R 0.57, no noise on routine calls. With the
  prompt thresholds it was 6 noisy calls of 18.
- Extraction (8 synthetic sessions × 3 runs, `claude-cli:haiku`, prompt v3):
  P 1.00 / R 1.00, no noise on "nothing to learn" sessions, and no secret
  leaks. Prompt v6 (discoveries, approval, expiry, one rule language; 19 cases × 3):
  P 0.91 / R 1.00, auto-written lessons 36 of 37 correct, no leaks; discoveries marked 3/3,
  temporary rules given an expiry 3/3, rules from Spanish sessions written in English 6/6.
  3 of 18 "nothing to learn" runs produced a lesson, all from the one case where the user
  rejects an action without saying what to do instead (confidence 0.6–0.7, so they go to
  the inbox). Prompt v8 (no product or design decisions; 21 cases × 3): P 0.89 / R 0.98,
  both new cases (a design-only session, and design mixed with a way of working) right in
  3 of 3 runs; the one miss wrote "manually" for "by hand". v7, without the line that keeps
  repo-specific names, fell to P 0.83 / R 0.95.
- Retrieval after adding `when`, `not` and `triggers` (index layout v5): all
  three suites identical to the run before the change, as expected, since no
  fixture note uses them.
- Judge with the `refines` answer (`bun run eval:judge`, 24 synthetic cases,
  28 pairs × 3, `claude-cli:haiku`): 82 of 84 right; duplicates 15/15,
  contradictions 15/15, additions 21/21, and 2 of 33 unrelated pairs called an
  addition (same tool, another situation). Such a miss costs an inbox proposal
  to turn down, not a changed rule.
- Live: verified in Claude Code (plugin) and OpenCode 2.5.1, including a
  lesson learned in Claude and injected in OpenCode. Action-time memory
  verified in Claude Code in both forms: context next to the result, and a
  held call that the agent then redid the right way.

## Known limitations and next steps

- The judge fixture is small (24 hand-written cases) and the turned-down
  block in the extractor's input has unit tests only: no fixture has rejected
  lessons, so its effect on what gets proposed is not measured.
- `when` lines are written by hand. Whether matching on a generated `when`
  instead of the rule text helps recall is not measured.

- Retrieval recall is about 0.5. Remaining misses: situations the generated
  examples don't cover, and Spanish prompts for English rules. Next options:
  more or user-edited examples, or an optional LLM rerank for borderline
  candidates.
- Action-time memory exists only in Claude Code, and its fixture is small and
  hand-written; real descriptions and MCP calls may match worse. A rule given
  as context arrives after the command ran: it corrects the next step, not
  that one (hold the tool if that is too late).
- Discoveries are the least certain kind of lesson. They always wait for
  review; watch how many are approved before trusting them more.
- The extraction fixture is small (19 cases). Grow it from real, anonymised
  failure modes.
- The Claude transcript format is internal and undocumented. The parser is
  defensive and has fixtures, but may need updates when Claude Code changes it.
- Brute-force vector search is fine up to thousands of notes. Use sqlite-vec
  beyond that.
