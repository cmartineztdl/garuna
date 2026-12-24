import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";

/**
 * archived: retired without a judgement (expired, or unused and put away). Unlike a rejected
 * note it doesn't stop the same lesson from being learned again.
 */
export const STATUSES = ["active", "inbox", "superseded", "rejected", "archived"] as const;
export const KINDS = ["rule", "discovery"] as const;
export type Kind = (typeof KINDS)[number];
export type Status = (typeof STATUSES)[number];

/**
 * Why a proposed lesson was turned down. Each one asks for a different fix, which a score would not say:
 * covered (another rule already says it), one-off (won't come up again), not-agent (about the
 * product, not how the agent works), wrong (the session was misread), not-worth (true, but not wanted).
 */
export const REJECT_REASONS = ["covered", "one-off", "not-agent", "wrong", "not-worth"] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];
export const REJECT_REASON_TEXT: Record<RejectReason, string> = {
  covered: "another rule already covers it",
  "one-off": "a one-off that will not come up again",
  "not-agent": "about the product, not about how the agent works",
  wrong: "not what the user meant",
  "not-worth": "true, but not worth remembering",
};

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
    /**
     * rule (default): something the user asked for. discovery: something the agent found out
     * the hard way in a session (what failed, what worked); never written without review.
     */
    kind: z.enum(KINDS).optional(),
    /** Last day (YYYY-MM-DD) the note applies; after it the note is archived. For temporary circumstances. */
    expires: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    /** Why the note waits in the inbox, when it isn't a plain new lesson ("clearer wording of …"). */
    reason: z.string().optional(),
    /** Sessions in which this lesson was learned (1 when created). */
    seen: z.number().int().optional(),
    last_seen: z.string().optional(),
    last_seen_session: z.string().optional(),
    /** Prompts this rule should answer; also matched at retrieval. Written at extraction or by `garuna examples`. */
    examples: z.array(z.string()).optional(),
    /**
     * The situation the rule is for, in one line. Matched instead of the rule text, so the rule
     * itself can be worded for the agent (short) without changing when it comes up.
     */
    when: z.string().optional(),
    /** Prompts the rule must not come up for: it stays out when the prompt is closer to one of these than to anything it should match. */
    not: z.array(z.string()).optional(),
    /** Words or phrases (`*` is a wildcard) that bring the rule up whenever a prompt or an action contains one, whatever the score. */
    triggers: z.array(z.string()).optional(),
    /** Why the user turned the lesson down (see REJECT_REASONS); the extractor is shown these. */
    rejected_reason: z.string().optional(),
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

/** True once the note's `expires` day has passed (local date). */
export function isExpired(meta: Pick<NoteMeta, "expires">, now = new Date()): boolean {
  if (!meta.expires) return false;
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return meta.expires < today;
}
