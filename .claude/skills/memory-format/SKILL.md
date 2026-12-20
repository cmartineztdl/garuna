---
name: memory-format
description: garuna's memory note schema, scopes, lifecycle (active/inbox/superseded/rejected), on-disk layout, embedding index and retrieval/ranking rules. Use when touching packages/core store, schema, index or retrieval code, when writing or migrating notes, when changing how memories are selected for injection, or when the user asks how garuna stores or picks memories.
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
status: active          # active | inbox | superseded | rejected
supersedes: []          # ids this note replaces
superseded_by: null     # set on the old note
source:
  agent: claude-code    # claude-code | opencode | manual | ...
  session: <id>
  project: <slug>
  date: 2026-12-20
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
- Every transition appends to `events.jsonl`.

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
  The index stores a layout key (`model@dim@v3`). On a mismatch it drops and
  rebuilds the table rather than mix vectors. Bump the version suffix whenever
  you change what gets embedded or stored.
- **Notes and prompts are both embedded with kind `"query"`** (symmetric e5
  prefix). The eval showed this separates better than `passage:` for short
  rules.
- Lessons may be in Spanish or English. Check recall on the mixed-language
  fixture before changing the model. e5-base and MiniLM were measured: no
  better, and 6–12x slower to load.
- Query (`retrieve.ts`): embed the prompt (truncated), take the pool of
  `status=active` notes in candidate scopes excluding the `always` tag, then
  score each note: z-score of its cosine within the pool, plus `lexWeight` ×
  shared content-word stems (max 2, body and tags), plus `projectBoost` for
  project notes. Keep notes with cosine ≥ `minScore` and z ≥ `zMin`, then take
  `topK`.
- Pools smaller than `smallPool` (8): z is meaningless, so require cosine ≥
  `smallPoolMinScore` **and** a shared word, or cosine ≥ 0.9.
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
- `retrieval.{topK, minScore, zMin, lexWeight, smallPool, smallPoolMinScore, projectBoost, maxInjectChars, maxPromptChars}`
- `learn.{enabled, autoWriteThreshold, dedupeThreshold, conflictThreshold, minUserMessages, maxTranscriptChars}`
- `extractor`
- `privacy.{denylist, redact}`
- `server.port`
