---
name: extraction-eval
description: Tune and evaluate Zure Garuna's lesson extractor and retrieval thresholds against synthetic transcript fixtures. Use when changing the extraction prompt, adding an extractor provider, changing the auto-write confidence threshold, dedupe/conflict thresholds, topK/minScore, or the embedding model; or when the user says lessons are noisy, missing, or the wrong ones get injected.
---

# Extraction and retrieval eval

Any change to the extractor prompt, a provider, a threshold or the embedding model
**must** come with an eval run whose numbers are reported in the PR or the
conversation. Do not tune by feel.

## Fixtures (`packages/core/eval/fixtures/`: `retrieval.ts`, `extraction.ts`)

All fixtures are synthetic. Never copy real transcripts in, even redacted ones.

- `extraction.ts`: `CASES` of `{ name, turns, expect: [{ mustContain, scope, always? }], forbid? }`.
  `expect: []` means "nothing to learn".
- `retrieval.ts`: `NOTES` (key → rule) and `CASES` (`{ prompt, expect: [keys] }`),
  mixing English and Spanish. Prompts with `expect: []` are negatives.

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
- **Retrieval**: precision, recall, F0.5 (precision-weighted, because noise
  costs context on every prompt), negatives with noise, and p50 and p95
  latency.

## Running

In `packages/core`:

- `bun run eval:retrieval [--suite base|extended|both|actions|all] [--scoring pool|calibrated] [--lex-short <words>] [--no-examples] [--no-followup] [--unrelated-prev] [--record]`
  runs locally for free. It drives the real Store → NoteIndex → `retrieve()`
  path, sweeps the threshold, reports per-category results on the extended
  suite and flags example prompts that nearly copy a test prompt.
- `bun eval/gen-examples.ts` regenerates `fixtures/retrieval-examples.json`
  (calls the extractor model). Regenerate it when the examples prompt
  (`EXAMPLES_SYSTEM`) changes; the generator never sees the test prompts.
- `bun run eval:extraction [--runs 3] [--record]` uses the extractor in the
  active config (`GARUNA_CONFIG`). Point it at a nonexistent path to use the
  defaults (`claude-cli:haiku`). Cases go through `renderWindows` like
  `learn()`. **It calls a real model: ask the user first.**
- `bun run eval:adherence [--runs 3] [--record]` checks whether a model
  follows an injected rule: 8 rules with mechanical checks, each without
  memory, with the block as injected, and with `MEMORY_FRAMING`. **It calls
  a real model: ask the user first.**

LLM outputs vary, so use 3 runs for anything you record. `--record` appends to
`eval/RESULTS.md` (date, provider, prompt version and hash, metrics). Compare
against the previous entry before claiming an improvement.

Current baselines: retrieval P 0.95 / R 0.56 (base suite) and P 0.70 / R 0.53
(extended, 102 notes, 71 prompts) with 1 noisy prompt of 22 that need nothing
(a long conversational one); tool calls
(`--suite actions`, 36 calls, 103 notes, `DEFAULT_ACTION_RETRIEVAL`) P 0.65 /
R 0.57 with no noise on the 18 routine calls. Extraction (prompt v6, 19 cases × 3, which
also report whether discoveries are marked, temporary rules get an expiry and
rules from Spanish sessions come out in `learn.language`): P 0.91 / R 1.00, no
leaks, 36 of 37 auto-written lessons correct, discoveries 3/3, expiry 3/3,
language 6/6. Prompt v4 (14 cases × 3) scored the same P and R; the 3 extras come from "rejection without a
stated alternative" at confidence 0.6–0.7 (inbox). Adherence: 6/24 without
memory, 24/24 with the injected block (framing adds nothing). Add a hard
case whenever a real failure shows up.

## Extraction prompt rules

- Output strict JSON only: `{"lessons":[{text, scope, tags, confidence}]}`,
  or `{"lessons":[]}`.
- Only extract what the **user** corrected, asked for repeatedly, or stated as a
  preference. Never extract the assistant's own opinions.
- Each lesson is imperative and self-contained, with at most 3 sentences and no
  file paths unless the path is the rule itself.
- A one-off fix is not a lesson.
- The prompt lives in `packages/core/src/extract.ts` (`EXTRACT_SYSTEM`). Bump
  `EXTRACT_PROMPT_VERSION` on every change; the version is logged with every
  `learned` event.
- The `always` tag is for topic-free behaviour preferences only (see
  `memory-format`).
