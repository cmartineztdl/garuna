---
name: extraction-eval
description: Tune and evaluate garuna's lesson extractor and retrieval thresholds against synthetic transcript fixtures. Use when changing the extraction prompt, adding an extractor provider, changing the auto-write confidence threshold, dedupe/conflict thresholds, topK/minScore, or the embedding model; or when the user says lessons are noisy, missing, or the wrong ones get injected.
---

# Extraction and retrieval eval

Any change to the extractor prompt, a provider, a threshold or the embedding model
**must** come with an eval run whose numbers are reported in the PR or the
conversation. Do not tune by feel.

## Fixtures (`packages/core/eval/fixtures/`)

All fixtures are synthetic. Never copy real transcripts in, even redacted ones.

- `transcripts/<case>.jsonl`: a reduced transcript in the same shape core
  produces after reduction and redaction.
- `transcripts/<case>.expected.json`: the expected lessons
  `[{ text, scope, mustContain: [...] }]`, or `[]` for "nothing to learn".
- `retrieval/<case>.json`: `{ notes: [...], prompt, expectedIds: [...] }`.

Cover at least:

1. Explicit correction ("no, use bun test, not jest") → 1 lesson, project scope.
2. A one-off bug fix with no general rule → **no lesson**. This is the main noise
   trap.
3. A stated preference that applies everywhere → global scope.
4. A contradiction of an existing note → supersede.
5. A transcript in Spanish, and a mixed Spanish and English one.
6. A transcript with secrets (fake keys or tokens) → redaction removes them
   before the provider call. Assert on the payload actually sent.
7. A long session where many tool outputs are dropped by reduction.

## Metrics

- **Extraction**: precision (lessons that match an expected one), recall,
  false-positive rate on the "nothing to learn" cases, and scope accuracy.
- **Calibration**: precision of lessons with confidence ≥ threshold. The
  auto-write threshold is the lowest value that keeps auto-written precision
  ≥ 0.9.
- **Retrieval**: recall@k and the noise rate (injected notes not in
  `expectedIds`), plus p50 and p95 latency, warm and cold.

## Running

`bun run eval` (in `packages/core`) runs every provider configured in
`eval.config.json`. LLM outputs vary, so run each extraction case N=3 times and
report the mean and the worst case. Record results in `packages/core/eval/RESULTS.md`
(date, provider, model, prompt hash, metrics) so changes can be compared over time.

## Extraction prompt rules

- Output strict JSON only: `{"lessons":[{text, scope, tags, confidence}]}`,
  or `{"lessons":[]}`.
- Only extract what the **user** corrected, asked for repeatedly, or stated as a
  preference. Never extract the assistant's own opinions.
- Each lesson is imperative and self-contained, with at most 3 sentences and no
  file paths unless the path is the rule itself.
- A one-off fix is not a lesson.
- Keep the prompt in `packages/core/src/extract/prompt.ts`, versioned and
  hashed, and log the hash with every extraction event.
