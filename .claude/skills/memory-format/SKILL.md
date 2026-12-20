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
index.sqlite           # embeddings + metadata cache (rebuildable)
events.jsonl           # append-only log: injected, extracted, approved, superseded…
logs/garuna.log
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

- The embedding model is local and in-process by default (see `docs/DESIGN.md`).
  Store the model id and dimension in the index; if they differ from the config,
  force a reindex rather than mixing vectors.
- Lessons may be in Spanish or English. Prefer a multilingual model or check
  recall on mixed-language fixtures before changing the model.
- Query: embed the user prompt (truncated) → vector search restricted to
  `status=active` and the candidate scopes → drop results below `minScore` → take
  `topK`. Add a small boost for `project:` matches so local rules beat general
  ones when they tie.
- Output: one compact block, ordered by score and capped by `maxInjectChars`:

```
<garuna-memory>
- [project] Use bun test, not jest.
- [global] Ask before adding new dependencies.
</garuna-memory>
```

- Log every injection (`ids`, scores, prompt hash, never the raw prompt) to
  `events.jsonl` so the dashboard can show "why did the agent know this".

## Config keys (defaults to be tuned by `extraction-eval`)

`storePath`, `embedding.model`, `retrieval.topK`, `retrieval.minScore`,
`retrieval.maxInjectChars`, `learn.autoWriteThreshold`, `learn.dedupeThreshold`,
`learn.conflictThreshold`, `privacy.denylist[]`, `extractor.provider`.
