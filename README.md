# garuna

Shared, inspectable memory for coding agents.

garuna learns from the corrections you make to **Claude Code** and **OpenCode**,
stores each lesson as a plain Markdown note that you own, and injects only the
relevant ones into each prompt. What you correct in one agent is remembered in
the other, across all your projects.

> Status: early design. See [docs/DESIGN.md](docs/DESIGN.md).

- **One memory, many agents**: thin adapters over a shared core.
- **Relevant, not everything**: local embeddings with per-prompt top-k
  retrieval, filtered by scope (global, language, project).
- **You stay in control**: Markdown notes, a review inbox for low-confidence
  lessons, supersede history, and a CLI and web dashboard to see what was
  learned and what was injected.
- **Private by default**: local embedding model, secret redaction, and
  per-directory denylist. Your memories never live in this repo.

## License

MIT
