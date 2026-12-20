# Changelog

All notable changes to Zure Garuna. Versions follow [SemVer](https://semver.org);
entries come from the Conventional Commits since the previous tag.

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
