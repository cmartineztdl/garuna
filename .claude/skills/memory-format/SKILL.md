---
name: memory-format
description: Zure Garuna's memory note schema, scopes, lifecycle (active/inbox/superseded/rejected), on-disk layout, embedding index and retrieval/ranking rules. Use when touching packages/core store, schema, index or retrieval code, when writing or migrating notes, when changing how memories are selected for injection, or when the user asks how Zure Garuna stores or picks memories.
---

# Memory format and retrieval

The Markdown notes are the **source of truth**. The SQLite index is a cache:
`garuna reindex` must be able to rebuild it from the notes alone. Never store
state only in the index.

## On-disk layout (store root, default `~/.local/share/garuna`)

```
notes/<id>.md          # one lesson per file, every status
index.sqlite           # cache: scope, status, tags, body, hash, vector (rebuildable; layout key "<model>@<dim>@v3")
events.jsonl           # append-only: created, status, superseded, edited, injected (ids+scores), learned, duplicate, learn-error
state/                 # per-session learn cursors + locks, transient OpenCode turn snapshots
logs/garuna.log        # hook/plugin errors
.token                 # 0600 secret for the loopback server
```

Status lives in frontmatter, not in folder names, so a status change never
moves a file. The "inbox" is the query `status: inbox`. Users can edit any
note by hand, and the next index sync picks the edit up through mtime and hash.

## Note schema

```yaml
id: 01JF8Z...           # ULID, equals filename
scope: global           # global | lang:<language> | stack:<name> | project:<slug>
tags: [testing]
confidence: 0.82        # extractor's 0–1 score
status: active          # active | inbox | superseded | rejected | archived
kind: discovery         # optional; absent means rule. discovery: found out by the agent, always reviewed first
expires: 2027-01-15     # optional: last day it applies; archived after it
reason: …               # optional: why it waits in the inbox (tidy proposals)
supersedes: []          # ids this note replaces
superseded_by: null     # set on the old note
source:
  agent: claude-code    # claude-code | opencode | manual | ...
  session: <id>
  project: <slug>
  date: 2026-12-20
seen: 2                 # optional: sessions this lesson was learned in
last_seen: 2026-12-21   # optional, with last_seen_session
examples: [...]         # optional: prompts the rule should answer
when: …                 # optional: the situation in one line; matched INSTEAD of the body when present
not: [...]              # optional: prompts the rule must stay out of
triggers: [...]         # optional: words/phrases (* wildcard) that bring it up whatever the score
rejected_reason: one-off  # optional, rejected notes: covered | one-off | not-agent | wrong | not-worth
created: 2026-12-20T10:00:00Z
updated: 2026-12-20T10:00:00Z
```

The body is one short, imperative, self-contained rule (1–3 sentences), written
so it makes sense when injected out of context. No transcripts, no code dumps.

Validation lives in core (a schema such as zod or valibot). Unknown
frontmatter keys are preserved on rewrite, because users may add their own.

## Lifecycle

```
extracted ──confidence ≥ threshold──▶ active
          └─below threshold────────▶ inbox ──approve──▶ active
                                            └─reject───▶ rejected (kept, never injected)
active ──newer conflicting note──▶ superseded (kept, never injected)
```

- Before writing, search for near-duplicates in the same scope. Cosine similarity
  above `dedupeThreshold` means a duplicate: skip it or merge tags, and do not
  write a second note.
- If a neighbour above `conflictThreshold` contradicts the new note (decided by
  the extractor or a small judge call), the new note gets `supersedes: [old]` and
  the old one gets `status: superseded` and `superseded_by`. Never delete.
- If the judge answers `refines` for a same-scope neighbour, the lesson is not
  written as a second note: the old rule is proposed again with the addition
  (inbox, `supersedes: [old]`, match fields carried over); an inbox neighbour
  is rewritten in place (`amended` event).
- The closest active rule in other projects is judged too. The same rule there
  means one global proposal that supersedes it, not a copy per project.
- `Garuna.reject(id, reason)` stores `rejected_reason`; `learn` shows the most
  recent ones (not `covered`) to the extractor (`learn.feedbackExamples`).
  `Garuna.edit()` is the one way to change a note by hand from a UI: it logs
  `edited` with the changed fields.
- A duplicate from another session is evidence: `seen` +1; an inbox note seen
  in `promoteAfterSessions` (2) sessions is activated unless it is broad and
  `reviewBroad` is on. If the note was injected in that session, log
  `ineffective`.
- `archived` (expired, or put away by the user) is retired without a
  judgement: unlike `rejected`, it does not block learning the lesson again.
- `garuna tidy` never edits an active note. It writes suggestions to
  `state/suggestions.json` and proposals as inbox notes with `source.agent:
  tidy`, a `reason` and `supersedes`; approval applies the supersede.
- Every transition appends to `events.jsonl`. `injected` events carry `via`
  (absent for a prompt, `action`, `session`), the tool for actions, and the
  project; per-note usage is computed from them (`stats.ts`).

## Scopes and project identity

- `project:<slug>` comes from the git remote (`owner/repo`, normalised) and
  falls back to the directory basename. The same repo cloned twice is the same
  project.
- `lang:` and `stack:` are detected from manifest files (package.json, Gemfile,
  go.mod, Cargo.toml…).
- At injection time the candidate scopes are `global`, the detected `lang:` and
  `stack:` values, and the current `project:`.

## Index and retrieval

- The embedding model is local and in-process: `Xenova/multilingual-e5-small`.
  The index stores a layout key (`model@dim@v5@bg<hash>`). On a mismatch it drops and
  rebuilds the table rather than mix vectors. Bump the version suffix whenever
  you change what gets embedded or stored.
- **Notes, examples and prompts are all embedded with kind `"query"`** (symmetric e5
  prefix). The eval showed this separates better than `passage:` for short
  rules.
- Lessons may be in Spanish or English. Check recall on the mixed-language
  fixture before changing the model. e5-base and MiniLM were measured: no
  better, and 6–12x slower to load.
- Query (`retrieve.ts`, default `scoring: "calibrated"`): embed the prompt; for
  every active note in the candidate scopes (excluding the `always` tag) score
  each of its vectors (rule text, then each example prompt) as
  `(cos − mean) / sd`, where mean and sd come from that vector's cosines on
  `BACKGROUND_PROMPTS` (stored in the index as `cal`). Take the best vector, add
  `lexWeight` (1.0) × shared content-word stems (max 2) and `projectBoost`
  (0.25). In a prompt with more than `lexShort` (8) content words the word
  bonus is multiplied by `lexShort / words`. `explain()` / `garuna why <prompt>`
  return the same scores with their parts. Keep notes with best cosine ≥ `minScore`, score ≥ `calMin` (4.0) and
  within `relMargin` (0.5) of the top note; at most `topK` (3).
- A note with `when` is matched on `when` and its examples, not on its body
  (`IndexedNote.from`); the word bonus then uses the words of `when`. The body
  vector stays first and is what `nearest()` (duplicates, search, links) uses.
- `not`: when the closest counter-example is at least as close as the best
  positive vector, the note is `blocked`. `triggers` (`triggerHit`): a hit
  passes whatever the score, beats `not`, and is also looked for in the tool
  name and raw command at action time (`actionTriggerText`).
- `Garuna.explainNote(prompt, id, draft)` scores a note with unsaved match
  fields (`NoteIndex.build`), also for inbox notes.
- A prompt with ≤ `followupMaxWords` content words that finds nothing on its
  own is retried as `previous prompt + prompt` (the session's previous prompt
  lives in memory in the engine, never on disk).
- `examples` (frontmatter, optional): prompts the rule should answer, generated
  by the extractor model (`generateExamples`) and editable by hand. They change
  the note's hash, so the index re-embeds them.
- Changing `BACKGROUND_PROMPTS` or the index layout rebuilds the index: the
  layout key includes a hash of the list.
- **`always` tag**: topic-free behaviour rules (reply language, verbosity).
  These load once per session (`Garuna.alwaysBlock`) and are never retrieved
  per prompt.
- Output: one compact block, ordered by score and capped by `maxInjectChars`:

```
<garuna-memory>
- [project] Use bun test, not jest.
- [global] Ask before adding new dependencies.
</garuna-memory>
```

- Log every injection (`ids`, scores, prompt hash, never the raw prompt) to
  `events.jsonl` so the dashboard can show "why did the agent know this".

## Config keys

Defaults live in code (`DEFAULT_RETRIEVAL` in `retrieve.ts`, `ConfigSchema`
in `config.ts`) and were tuned by `extraction-eval`:

- `storePath`, `embedding.model`
- `retrieval.{scoring, calMin, relMargin, topK, minScore, zMin, lexWeight, lexShort, smallPool, smallPoolMinScore, projectBoost, maxInjectChars, maxPromptChars, followupMaxWords}`
- `learn.{language, enabled, autoWriteThreshold, reviewBroad, dedupeThreshold, conflictThreshold, judgeTopK, feedbackExamples, examples.{enabled, languages, backfillPerRun}, minUserMessages, maxTranscriptChars, maxWindows}`
- `extractor`
- `costs.<model>.{input, output}`: USD per million tokens, for providers that
  report tokens but no cost (see `computeStats`)
- `privacy.{denylist, redact}`
- `server.port`
