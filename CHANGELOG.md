# Changelog

All notable changes to Zure Garuna. Versions follow [SemVer](https://semver.org);
entries come from the Conventional Commits since the previous tag.

## Unreleased

### Features

- Usage tracking: how often each note was injected, by route (prompt, action,
  session start), per day and per session. A Usage tab and per-note counts
  and history in the dashboard, counts and sorting in the TUI, `garuna usage`.
- Memory at action time (Claude Code): shell commands and MCP tool calls are
  matched against the notes before they run. Calls that can't be taken back
  wait once, with the rule as the reason (`actions.hold`).
- Learning during a session: every 20 minutes and before compaction, not only
  at the end.
- Extraction prompt v8: only rules about how the agent works are learned.
  Product and design decisions about what a project builds are left to that
  project's docs.
- `garuna why <prompt>`: how each of the closest rules scored for a prompt
  and what the score was made of.
- `garuna history`: learn from past Claude Code sessions; lessons go to the
  inbox.
- Learns more than corrections (extraction prompt v6): explicit approval,
  temporary circumstances with an expiry date, and discoveries, which are
  what the agent found out the hard way. Discoveries always wait for review.
- `garuna tidy` and a daily automatic run: archives expired notes, suggests
  archiving unused ones and moving near-constant ones to AGENTS.md, and
  proposes rewordings, merges and broader rules through the inbox. Rules that
  overlap are merged even when not identical; two rules about the same thing
  that disagree are shown as a conflict for you to settle.
- One language for the rules: `learn.language` (default English, asked by
  `garuna setup`; `"auto"` keeps the language of each session), and
  `garuna translate` to rewrite the notes you already have.
- Dashboard: memory drawn as neurons (a rule is a neuron that grows with use
  and glows if used this week, regions are where rules apply, fibres join
  related rules and carry signals from the chosen one), with zoom and pan.
  A neuron fires on screen the moment its rule is put into an agent's context,
  and a plain list one click away. The chosen rule sits beside it with the
  rules linked to it; any two of them can be made one
  (keep either, a drafted mix, or your own text). Decisions from upkeep
  (conflicts, unused rules) are in the inbox with the same explicit choices.
  The sections moved into a fixed top bar; superseded, rejected and archived
  notes are one Retired view, where a replacement can be undone as a whole.
- New `archived` status (`garuna archive <id>`).

### Fixes

- Long messages no longer pull in rules over one ordinary shared word: the
  bonus for words in common fades once a prompt has more than 8 content words
  (`retrieval.lexShort`). Replaying a real 22-prompt session against 37 rules
  injected 13 rules before and 2 after.

## 0.1.0 (2026-12-20)

First public release, on npm as `zure-garuna`.

### Features

- Memory store: one Markdown note per lesson, with scopes (global, language,
  stack, project), a review inbox, and supersede history instead of deletion.
- Local multilingual embeddings and per-prompt retrieval: per-note
  calibration, example prompts, z-score plus lexical scoring, follow-up
  handling, no repeats within a session, and `always` rules loaded once per
  session.
- Learning: lessons extracted from finished sessions in a detached
  `garuna learn`, with redaction first, evidence counting, refusals and
  interruptions as signals, duplicate and conflict checks, and a notice of
  what was learned.
- Adapters: Claude Code hooks and plugin (with a "remember that…" skill), and
  an OpenCode V2 plugin. Both use the warm `garuna serve` (about 6 ms per
  prompt at 1,000 notes).
- Web dashboard, TUI and CLI (`inbox`, `approve`, `search`, `preview`, `stats`,
  `doctor`, `examples`, …).
- One npm package that brings its own Bun, and a guided `garuna setup`.

### Notes

- The command is `garuna`. Data and config paths (`~/.local/share/garuna`,
  `~/.config/garuna`), `GARUNA_*` variables and the `<garuna-memory>` block
  keep the `garuna` name.
