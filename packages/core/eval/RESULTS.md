# Eval results

Appended by `bun run eval:retrieval --record` and `bun run eval:extraction --record`. Newest at the bottom.

## Retrieval — 2026-12-20 — baseline notes

Absolute cosine threshold only (asymmetric e5 prefixes): best F0.5 at minScore 0.83 → P 0.60, R 0.38, 1/5 negatives noisy. multilingual-e5-base and paraphrase-multilingual-MiniLM-L12-v2 were no better and 6–12x slower to load. Switched to symmetric prefixes + per-query z-score + lexical boost (below).

## Retrieval — 2026-12-20 — Xenova/multilingual-e5-small

22 notes, 30 prompts (5 negatives). Index build 594 ms (incl. model load). retrieve() p50 2.9 ms, p95 4.1 ms.
Defaults: {"minScore":0.78,"zMin":2.5,"lexWeight":0.5,"topK":5}

| zMin | precision | recall | F0.5 | negatives with noise |
|---|---|---|---|---|
| 1.50 | 0.44 | 0.81 | 0.49 | 4/5 |
| 1.75 | 0.54 | 0.78 | 0.58 | 4/5 |
| 2.00 | 0.61 | 0.69 | 0.63 | 4/5 |
| 2.25 | 0.70 | 0.59 | 0.68 | 2/5 |
| 2.50 (default) | 0.80 | 0.50 | 0.71 | 1/5 |
| 2.75 | 0.82 | 0.44 | 0.70 | 1/5 |
| 3.00 | 0.81 | 0.41 | 0.68 | 1/5 |
| 3.25 | 0.83 | 0.31 | 0.63 | 1/5 |
| 3.50 | 1.00 | 0.19 | 0.54 | 0/5 |

Missed at default:
- the tests are failing, can you check why? → bunTest
- add lodash so we can use debounce → noDeps, pnpm
- install axios → noDeps
- añade la librería date-fns → noDeps, pnpm
- commit these changes → branchFirst
- haz commit de esto → branchFirst
- this function takes some arbitrary data, how should I type the parameter? → noAny
- explain what this module does → spanishReplies
- add documentation comments to this file → noComments
- add a column `archived_at` to the users table → migrations, datesUtc
- add the new checkout redesign for users → i18nKeys
- change the response shape of GET /orders in the public API → apiVersioning
- añade un botón de 'Guardar cambios' en la pantalla de perfil → i18nKeys

## Extraction — 2026-12-20 — claude-cli:haiku — prompt v3 (e8980a76d9c9232c)

8 cases × 3 runs. Auto-write threshold 0.8.

| metric | value |
|---|---|
| precision | 1.00 (18/18) |
| recall | 1.00 (18/18) |
| scope accuracy | 1.00 |
| "nothing to learn" runs with lessons | 0/6 |
| auto-written precision (conf ≥ 0.8) | 1.00 (18/18) |
| "always" tag recall | 3/3 |
| secret leaks into lessons | 0 |

No misses.
