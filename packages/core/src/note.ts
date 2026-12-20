import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";

export const STATUSES = ["active", "inbox", "superseded", "rejected"] as const;
export type Status = (typeof STATUSES)[number];

const scopeRe = /^(global|(lang|stack|project):[^\s]+)$/;

export const NoteMetaSchema = z
  .object({
    id: z.string().min(1),
    scope: z.string().regex(scopeRe, "scope must be global | lang:x | stack:x | project:x"),
    tags: z.array(z.string()).default([]),
    confidence: z.number().min(0).max(1).default(1),
    status: z.enum(STATUSES).default("active"),
    supersedes: z.array(z.string()).default([]),
    superseded_by: z.string().nullable().default(null),
    /** Sessions in which this lesson was learned (1 when created). */
    seen: z.number().int().optional(),
    last_seen: z.string().optional(),
    last_seen_session: z.string().optional(),
    /** Prompts this rule should answer; also matched at retrieval. Written at extraction or by `garuna examples`. */
    examples: z.array(z.string()).optional(),
    source: z
      .object({
        agent: z.string(),
        session: z.string().optional(),
        project: z.string().optional(),
        date: z.string().optional(),
      })
      .passthrough()
      .default({ agent: "manual" }),
    created: z.string(),
    updated: z.string(),
  })
  // Users may add their own keys; keep them on rewrite.
  .passthrough();

export type NoteMeta = z.infer<typeof NoteMetaSchema>;

export interface Note {
  meta: NoteMeta;
  body: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export class NoteParseError extends Error {}

export function parseNote(text: string): Note {
  const m = FRONTMATTER_RE.exec(text);
  if (!m) throw new NoteParseError("missing frontmatter");
  let raw: unknown;
  try {
    raw = parseYaml(m[1]!, { schema: "core" }); // keep dates as strings
  } catch (e) {
    throw new NoteParseError(`invalid YAML: ${(e as Error).message}`);
  }
  const res = NoteMetaSchema.safeParse(raw);
  if (!res.success) throw new NoteParseError(res.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return { meta: res.data, body: m[2]!.trim() };
}

export function serializeNote(note: Note): string {
  const yaml = stringifyYaml(note.meta, { lineWidth: 0 }).trimEnd();
  return `---\n${yaml}\n---\n${note.body.trim()}\n`;
}

/** Human label for injection, e.g. "project" for project:foo/bar. */
export function scopeKind(scope: string): string {
  return scope.split(":")[0]!;
}
