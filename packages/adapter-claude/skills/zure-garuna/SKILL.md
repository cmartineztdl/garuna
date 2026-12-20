---
name: zure-garuna
description: Read and write the user's long-term memory (Zure Garuna). Use when the user says "remember that…", "from now on…", "always/never do X", asks what you remember about something, or asks to forget or correct a remembered rule. Relevant memories are already injected automatically as a <garuna-memory> block; use this skill only for explicit memory requests.
---

# Zure Garuna memory

The user's memory is managed by Zure Garuna, through the `garuna` command. Notes are short, imperative rules with a scope.

- Remember something: `garuna add "<rule>" --scope <global|project|lang:x|stack:x>`.
  Write one self-contained imperative rule (≤ 3 sentences). Use `project` for rules that only apply to this repository, and `global` for personal preferences.
- Look something up: `garuna search "<query>"`.
- Show a note: `garuna show <id>`.
- Forget or correct: `garuna reject <id>` and then `garuna add` the corrected rule. Never edit the note files directly.

Confirm what you stored in one line. Do not store secrets, credentials or personal data.
