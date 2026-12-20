import { describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { actionText, holdsTool } from "./action";
import { ConfigSchema } from "./config";
import { Garuna } from "./engine";
import type { LLM } from "./extract";
import { computeStats, noteHistory, usageByNote } from "./stats";
import { FakeEmbedder, tempDir } from "./testing";
import { dismissSuggestion, readSuggestions } from "./tidy";
import { failureNote, parseClaudeTranscript } from "./transcript";

const DAY = 86_400_000;

function engine(llm: LLM | null = null, over: Record<string, unknown> = {}) {
  const config = ConfigSchema.parse({ storePath: tempDir(), learn: { minUserMessages: 1, conflictThreshold: 0.5, reviewBroad: false }, retrieval: { minScore: 0.2, smallPoolMinScore: 0.2, calMin: 1 }, ...over });
  return Garuna.open({ config, embedder: new FakeEmbedder(), llm });
}

/** Appends an event with a chosen time (store.log always stamps "now"). */
const logAt = (g: Garuna, ts: number, e: Record<string, unknown>) => appendFileSync(g.store.eventsPath, JSON.stringify({ ts: new Date(ts).toISOString(), ...e }) + "\n");

class Scripted implements LLM {
  readonly name = "scripted";
  calls: { system: string; user: string }[] = [];
  constructor(private answers: { lessons?: unknown[]; relation?: string; text?: string; conflict?: boolean } = {}) {}
  async complete(system: string, user: string) {
    this.calls.push({ system, user });
    if (system.includes("decide when to show")) return JSON.stringify({ examples: (user.match(/^RULE \d+:/gm) ?? []).map(() => ["an example prompt"]) });
    if (system.includes("compare a NEW rule")) return JSON.stringify({ relations: (user.match(/^OLD \d+:/gm) ?? []).map(() => this.answers.relation ?? "unrelated") });
    if (system.includes("Every rule must be written in")) return JSON.stringify({ texts: (user.match(/^RULE \d+: .*$/gm) ?? []).map((l) => (/siempre|nunca/i.test(l) ? "Always use bun, never npm. Run `bun add`." : null)) });
    if (system.includes("You will get a TASK")) return JSON.stringify({ text: this.answers.text ?? "", ...(this.answers.conflict ? { conflict: true } : {}) });
    return JSON.stringify({ lessons: this.answers.lessons ?? [] });
  }
}

describe("usage tracking", () => {
  test("counts injections per note, by route and by day; previews don't count", async () => {
    const g = engine();
    const cwd = tempDir();
    const bun = g.store.create({ body: "Use bun test for unit tests.", scope: "global" });
    const es = g.store.create({ body: "Answer in Spanish.", scope: "global", tags: ["always"] });
    await g.inject({ prompt: "run unit tests with bun", cwd, agent: "claude-code", session: "s1" });
    await g.inject({ prompt: "run unit tests with bun", cwd, agent: "opencode", session: "s2" });
    await g.inject({ prompt: "run unit tests with bun", cwd, agent: "preview" });
    await g.inject({ prompt: "zzz qqq", cwd, agent: "claude-code", session: "s3" });
    g.alwaysBlock(cwd, { agent: "claude-code", session: "s1" });
    g.alwaysBlock(cwd, { agent: "claude-code", session: "s1" }); // logged once per session
    logAt(g, Date.now() - 40 * DAY, { type: "injected", agent: "claude-code", session: "old", hits: [{ id: bun.meta.id, score: 0.9 }] });

    const u = usageByNote(g.store);
    expect(u[bun.meta.id]).toMatchObject({ total: 3, d7: 2, d30: 2, prompt: 3, action: 0, session: 0, sessions: 3 });
    expect(u[es.meta.id]).toMatchObject({ total: 1, session: 1 });

    const st = computeStats(g.store, 30);
    expect(st).toMatchObject({ prompts: 3, promptsWithHits: 2, injections: 3 });
    expect(st.daily).toHaveLength(30);
    expect(st.daily.at(-1)).toMatchObject({ prompts: 3, withHits: 2, injections: 3 });
    expect(st.perNote[bun.meta.id]!.total).toBe(3);
    const history = noteHistory(g.store, bun.meta.id);
    expect(history).toHaveLength(3);
    expect(history.at(-1)).toMatchObject({ session: "old", via: "prompt", score: 0.9 }); // newest first
  });

  test("the event log is read incrementally and survives being replaced", () => {
    const g = engine();
    g.store.log({ type: "a" });
    expect(g.store.events()).toHaveLength(1);
    g.store.log({ type: "b" });
    appendFileSync(g.store.eventsPath, '{"type":"half'); // a writer in the middle of a line
    expect(g.store.events().map((e) => e.type)).toEqual(["a", "b"]);
    appendFileSync(g.store.eventsPath, '"}\n');
    expect(g.store.events().map((e) => e.type)).toEqual(["a", "b", "half"]);
    Bun.write(g.store.eventsPath, "");
  });
});

describe("memory at action time", () => {
  test("action text: shell commands and MCP calls only", () => {
    expect(actionText("Bash", { command: "npm test", description: "Run the test suite" })).toBe("Run the test suite");
    expect(actionText("Bash", { command: "npm test" })).toBe("npm test");
    expect(actionText("mcp__slack__slack_send_message", { channel_id: "C0123", message: "We shipped the new release today" })).toBe("slack: slack send message\nWe shipped the new release today");
    expect(actionText("Read", { file_path: "/x" })).toBe("");
    expect(actionText("Bash", {})).toBe("");
    expect(holdsTool("mcp__slack__slack_send_message", ConfigSchema.parse({}).actions.hold)).toBe(true);
    expect(holdsTool("mcp__slack__slack_read_channel", ConfigSchema.parse({}).actions.hold)).toBe(false);
    expect(holdsTool("Bash", ["("])).toBe(false); // a bad pattern never matches, never throws
  });

  test("a command gets the rule once per session; only hits are logged", async () => {
    const g = engine();
    const cwd = tempDir();
    const n = g.store.create({ body: "Run tests with bun test, never npm test.", scope: "global" });
    const first = await g.injectAction({ tool: "Bash", input: { command: "npm test" }, cwd, agent: "claude-code", session: "s" });
    expect(first.block).toContain("bun test");
    expect(first.hold).toBe(false);
    expect((await g.injectAction({ tool: "Bash", input: { command: "npm test" }, cwd, agent: "claude-code", session: "s" })).block).toBe("");
    await g.injectAction({ tool: "Bash", input: { command: "ls -la" }, cwd, agent: "claude-code", session: "s" });
    await g.injectAction({ tool: "Read", input: { file_path: "/x" }, cwd, agent: "claude-code", session: "s" });
    const events = g.store.events().filter((e) => e.type === "injected");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ via: "action", tool: "Bash" });
    expect(usageByNote(g.store)[n.meta.id]).toMatchObject({ total: 1, action: 1 });
    // Shared with prompt injection: the model already has the note.
    expect(await g.inject({ prompt: "run npm test", cwd, agent: "claude-code", session: "s", dedupe: true })).toBe("");
  });

  test("an outward call is held with the rule as the reason; off and denied dirs do nothing", async () => {
    const g = engine();
    const cwd = tempDir();
    g.store.create({ body: "Keep every Slack message brief and informal.", scope: "global" });
    const call = { tool: "mcp__slack__slack_send_message", input: { message: "A long formal Slack message to everyone" }, cwd, agent: "claude-code" };
    const res = await g.injectAction({ ...call, session: "a" });
    expect(res.hold).toBe(true);
    expect(res.notice).toContain("call the tool again");
    expect(res.notice).toContain("brief and informal");
    expect((await engine(null, { actions: { enabled: false } }).injectAction(call)).block).toBe("");
    const denied = engine(null, { privacy: { denylist: [cwd] } });
    denied.store.create({ body: "Keep every Slack message brief and informal.", scope: "global" });
    expect((await denied.injectAction(call)).block).toBe("");
  });
});

describe("expiry", () => {
  test("a note past its date is archived and no longer injected", async () => {
    const g = engine();
    const cwd = tempDir();
    const n = g.store.create({ body: "Publish by hand: the CI minutes are used up.", scope: "global", expires: "2000-01-01" });
    const keep = g.store.create({ body: "Use bun test for unit tests.", scope: "global", expires: "2999-01-01" });
    expect(await g.inject({ prompt: "publish by hand CI minutes", cwd, agent: "a" })).toBe("");
    expect(g.store.get(n.meta.id)!.meta.status).toBe("archived");
    expect(g.store.get(keep.meta.id)!.meta.status).toBe("active");
    expect(g.store.events().some((e) => e.type === "status" && e.status === "archived" && e.reason === "expired")).toBe(true);
  });
});

describe("learning more than corrections", () => {
  const turns = [
    { role: "user" as const, text: "publish the package" },
    { role: "assistant" as const, text: "[ran: npm publish]" },
    { role: "user" as const, text: "[failed: npm error code EOTP]\nok, I ran it in my own terminal" },
  ];

  test("a discovery always waits for review, is never global, and keeps its kind", async () => {
    const llm = new Scripted({ lessons: [{ text: "Publish to npm from an interactive terminal: two-factor approval can't complete otherwise.", scope: "global", tags: ["npm"], confidence: 0.95, kind: "discovery" }] });
    const g = engine(llm);
    const res = await g.learn({ turns, cwd: tempDir(), agent: "claude-code", session: "s" });
    const o = res.lessons[0]!.outcome;
    expect(o).toMatchObject({ kind: "created", status: "inbox" });
    const note = g.store.get((o as { id: string }).id)!;
    expect(note.meta).toMatchObject({ kind: "discovery", confidence: 0.7 });
    expect(note.meta.scope.startsWith("project:")).toBe(true);
    expect(llm.calls[0]!.system).toContain("DISCOVERIES are a second");
  });

  test("discoveries can be turned off", async () => {
    const llm = new Scripted({ lessons: [{ text: "Publish to npm from an interactive terminal.", scope: "project", tags: [], confidence: 0.7, kind: "discovery" }] });
    const g = engine(llm, { learn: { minUserMessages: 1, discoveries: false } });
    expect((await g.learn({ turns, cwd: tempDir(), agent: "claude-code" })).lessons).toHaveLength(0);
    expect(llm.calls[0]!.system).toContain("Never extract something the agent found out");
  });

  test("temporary circumstances get an expiry date; review mode sends everything to the inbox", async () => {
    const lessons = [{ text: "Publish releases by hand while the CI minutes are used up.", scope: "project", tags: ["release"], confidence: 0.9, expires_in_days: 20 }];
    const g = engine(new Scripted({ lessons }));
    const a = await g.learn({ turns, cwd: tempDir(), agent: "claude-code" });
    const note = g.store.get((a.lessons[0]!.outcome as { id: string }).id)!;
    expect(note.meta.status).toBe("active");
    expect(note.meta.expires).toBe(new Date(Date.now() + 20 * DAY).toISOString().slice(0, 10));
    const g2 = engine(new Scripted({ lessons }));
    const b = await g2.learn({ turns, cwd: tempDir(), agent: "claude-code", review: true });
    expect(b.lessons[0]!.outcome).toMatchObject({ kind: "created", status: "inbox" });
  });

  test("failed actions are kept as one line; a turn of failures alone is not a user message", async () => {
    expect(failureNote("Exit code 1\nnpm error code EOTP\nnpm error This operation requires a one-time password.")).toBe("[failed: npm error code EOTP]");
    expect(failureNote("Exit code 1")).toBeNull();
    const t = parseClaudeTranscript(
      [
        { type: "user", message: { role: "user", content: "publish it" } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "npm publish" } }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", is_error: true, content: "npm error code EOTP" }] } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n"),
    );
    expect(t.at(-1)).toEqual({ role: "user", text: "[failed: npm error code EOTP]" });
    const g = engine(new Scripted(), { learn: { minUserMessages: 2 } });
    expect((await g.learn({ turns: t, cwd: tempDir(), agent: "claude-code" })).skipped).toBe("only 1 user messages");
  });
});

describe("tidy", () => {
  test("suggests archiving unused notes; a dismissed suggestion stays away", async () => {
    const g = engine();
    const old = g.store.create({ body: "Use tabs in Makefiles.", scope: "global" });
    const used = g.store.create({ body: "Use bun test for unit tests.", scope: "global" });
    const now = Date.now() + 100 * DAY;
    logAt(g, now - 2 * DAY, { type: "injected", agent: "claude-code", session: "s", hits: [{ id: used.meta.id, score: 0.9 }] });
    const res = await g.tidy();
    expect(res.suggestions).toHaveLength(0); // both are new
    const later = await (await import("./tidy")).tidy({ store: g.store, index: g.index, embedder: g.embedder, llm: null }, g.config, { now });
    expect(later.suggestions).toEqual([{ id: old.meta.id, kind: "unused", detail: "Never injected in 100 days." }]);
    expect(readSuggestions(g.store)).toHaveLength(1);
    dismissSuggestion(g.store, old.meta.id, "unused");
    expect(readSuggestions(g.store)).toHaveLength(0);
    const again = await (await import("./tidy")).tidy({ store: g.store, index: g.index, embedder: g.embedder, llm: null }, g.config, { now });
    expect(again.suggestions).toHaveLength(0);
  });

  test("suggests moving a rule injected in most sessions to a static rules file", async () => {
    const g = engine(null, { tidy: { graduateMinSessions: 4 } });
    const n = g.store.create({ body: "Use bun test for unit tests.", scope: "global" });
    for (let i = 0; i < 5; i++) logAt(g, Date.now() - DAY, { type: "injected", agent: "claude-code", session: `s${i}`, hits: i < 4 ? [{ id: n.meta.id, score: 0.9 }] : [] });
    const res = await g.tidy();
    expect(res.suggestions).toMatchObject([{ id: n.meta.id, kind: "graduate" }]);
    expect(res.suggestions[0]!.detail).toContain("4 of the last 5 sessions");
  });

  test("proposes a merge of two rules that say the same; approving it retires both", async () => {
    const llm = new Scripted({ relation: "duplicate", text: "Run unit tests with bun test, never with jest." });
    const g = engine(llm, { tidy: { mergeThreshold: 0.85 } });
    const a = g.store.create({ body: "Run unit tests with bun test not jest.", scope: "global" });
    const b = g.store.create({ body: "Run unit tests with bun test never jest.", scope: "global" });
    g.store.create({ body: "Commit messages follow conventional commits.", scope: "global" });
    expect((await g.tidy({ dryRun: true })).proposals).toMatchObject([{ kind: "merge" }]);
    expect(g.store.list().notes).toHaveLength(3); // a dry run writes nothing
    const res = await g.tidy();
    expect(res.proposals).toHaveLength(1);
    const p = g.store.get(res.proposals[0]!.id!)!;
    expect(p.meta).toMatchObject({ status: "inbox", source: { agent: "tidy" } });
    expect([...p.meta.supersedes].sort()).toEqual([a.meta.id, b.meta.id].sort()); // ids made in the same millisecond have no fixed order
    expect(p.meta.reason).toContain("say nearly the same thing");
    expect((await g.tidy()).proposals).toHaveLength(0); // not proposed twice
    await g.approve(p.meta.id);
    expect(g.store.get(a.meta.id)!.meta.status).toBe("superseded");
    expect(g.store.get(b.meta.id)!.meta.status).toBe("superseded");
  });

  test("close rules that disagree are not merged", async () => {
    const g = engine(new Scripted({ conflict: true }), { tidy: { mergeThreshold: 0.85 } });
    g.store.create({ body: "Run unit tests with bun test not jest.", scope: "global" });
    g.store.create({ body: "Run unit tests with bun test never jest.", scope: "global" });
    const res = await g.tidy();
    expect(res.proposals).toHaveLength(0);
    expect(res.suggestions).toMatchObject([{ kind: "conflict" }]);
    expect(res.suggestions[0]!.detail).toContain("disagrees");
  });

  test("rules that overlap without being identical are still offered as a merge", async () => {
    const g = engine(new Scripted({ relation: "unrelated", text: "Run unit tests with bun test, not jest; use --watch locally." }), { tidy: { mergeThreshold: 0.85 } });
    g.store.create({ body: "Run unit tests with bun test not jest.", scope: "global" });
    g.store.create({ body: "Run unit tests with bun test never jest.", scope: "global" });
    expect((await g.tidy()).proposals).toMatchObject([{ kind: "merge" }]);
  });

  test("proposes a clearer wording for a rule that keeps being corrected", async () => {
    const g = engine(new Scripted({ text: "Before running any test, use `bun test`; never call jest." }));
    const n = g.store.create({ body: "Tests use bun.", scope: "global" });
    g.store.log({ type: "ineffective", id: n.meta.id, session: "s1" });
    expect((await g.tidy()).proposals).toHaveLength(0); // once is not a pattern
    g.store.log({ type: "ineffective", id: n.meta.id, session: "s2" });
    const res = await g.tidy();
    expect(res.proposals).toMatchObject([{ kind: "reword", replaces: [n.meta.id] }]);
    expect(g.store.get(res.proposals[0]!.id!)!.meta.reason).toContain("corrected 2 times");
  });

  test("proposes one global rule for a rule repeated across projects", async () => {
    const g = engine(new Scripted({ text: "Write commit messages as Conventional Commits." }));
    for (const p of ["a/one", "b/two", "c/three"]) g.store.create({ body: "Commit messages follow conventional commits.", scope: `project:${p}` });
    const res = await g.tidy();
    expect(res.proposals).toMatchObject([{ kind: "generalise" }]);
    expect(res.proposals[0]!.replaces).toHaveLength(3);
    expect(g.store.get(res.proposals[0]!.id!)!.meta.scope).toBe("global");
  });
});

describe("one language for the rules", () => {
  const session = { agent: "claude-code", session: "s1", turns: [{ role: "user" as const, text: "no, usa siempre bun" }] };

  test("the extractor is told to write in learn.language; auto keeps the user's language", async () => {
    const en = new Scripted();
    const g = engine(en);
    await g.learn({ ...session, cwd: tempDir() });
    expect(en.calls[0]!.system).toContain("Write it in English, whatever language the session is in.");

    const auto = new Scripted();
    await engine(auto, { learn: { minUserMessages: 1, language: "auto" } }).learn({ ...session, cwd: tempDir() });
    expect(auto.calls[0]!.system).toContain("Write it in the language the user used.");
    expect(auto.calls[0]!.system).not.toContain("{LANGUAGE}");
  });

  test("translate rewrites notes in other languages in place and leaves the rest alone", async () => {
    const g = engine(new Scripted());
    const es = g.store.create({ body: "Usa siempre bun, nunca npm. Ejecuta `bun add`.", scope: "global" });
    g.store.update(es.meta.id, (n) => void (n.meta.examples = ["instala lodash"]));
    const en = g.store.create({ body: "Write commit messages as Conventional Commits.", scope: "global", status: "inbox" });
    const old = g.store.create({ body: "Nunca uses any.", scope: "global", status: "rejected" });

    const dry = await g.translate({ dryRun: true });
    expect(dry.changed.map((c) => c.id)).toEqual([es.meta.id]);
    expect(g.store.get(es.meta.id)!.body).toContain("Usa siempre");

    const res = await g.translate();
    expect(res.language).toBe("English");
    const after = g.store.get(es.meta.id)!;
    expect(after.body.trim()).toBe("Always use bun, never npm. Run `bun add`.");
    expect(after.meta.status).toBe("active");
    expect(after.meta.examples).toEqual(["instala lodash"]);
    expect(g.store.get(en.meta.id)!.body).toContain("Conventional Commits");
    expect(g.store.get(old.meta.id)!.body).toContain("Nunca uses any");
    expect(g.store.events().filter((e) => e.type === "translated")).toHaveLength(1);
    expect((await g.translate()).changed).toHaveLength(0);
  });
});
