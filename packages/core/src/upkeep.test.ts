import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigSchema } from "./config";
import { Garuna } from "./engine";
import type { LLM } from "./extract";
import { triggerHit } from "./retrieve";
import { GIVEN_MAX_AGE_MS, givenTo, pruneGiven, recordGiven } from "./sessions";
import { computeStats, spread } from "./stats";
import { FakeEmbedder, tempDir } from "./testing";

/** LLM double: lessons for extraction, one relation per OLD rule for the judge, a fixed text for amendments. */
class Scripted implements LLM {
  readonly name = "scripted";
  calls: { system: string; user: string }[] = [];
  constructor(
    private lessons: unknown[],
    private relations: string[] = [],
    private amended = "",
  ) {}
  async complete(system: string, user: string) {
    this.calls.push({ system, user });
    if (system.includes("decide when to show")) return JSON.stringify({ examples: (user.match(/^RULE \d+:/gm) ?? []).map(() => ["a generated example"]) });
    if (system.includes("compare a NEW rule")) return JSON.stringify({ relations: (user.match(/^OLD \d+:/gm) ?? []).map((_, i) => this.relations[i] ?? "unrelated") });
    if (system.includes("belongs with a rule already in memory")) return JSON.stringify({ text: this.amended });
    return JSON.stringify({ lessons: this.lessons });
  }
}

function repo(remote?: string) {
  const root = tempDir();
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git", "config"), remote ? `[remote "origin"]\n\turl = ${remote}\n` : "[core]\n");
  return root;
}

const config = (over: Record<string, unknown> = {}) =>
  ConfigSchema.parse({ storePath: tempDir(), learn: { minUserMessages: 1, conflictThreshold: 0.5, reviewBroad: false }, retrieval: { minScore: 0.2, smallPoolMinScore: 0.2, calMin: 1 }, ...over });
const open = (llm: LLM | null, cfg = config()) => Garuna.open({ config: cfg, embedder: new FakeEmbedder(), llm });
const turns = [
  { role: "user" as const, text: "open the pull request" },
  { role: "user" as const, text: "no, not like that" },
];

describe("what a rule is matched with", () => {
  test("triggers match whole words, phrases and wildcards, whatever the case or accents", () => {
    expect(triggerHit(["acli"], "run acli jira view")).toBe("acli");
    expect(triggerHit(["acli"], "the oracli tool")).toBeUndefined();
    expect(triggerHit(["Código Fuente"], "revisa el codigo  fuente")).toBe("Código Fuente");
    expect(triggerHit(["mcp__*slack*"], "mcp__claude_slack__send_message\n")).toBe("mcp__*slack*");
    expect(triggerHit(["ab", "*"], "ab anything")).toBeUndefined();
  });

  test("a `when` line is matched instead of the rule text", async () => {
    const g = open(null);
    const n = g.store.create({ body: "Show the draft and wait for a yes.", scope: "global" });
    expect((await g.explainNote("create a ticket in jira", n.meta.id))!.pass).toBe(false);
    await g.edit(n.meta.id, { when: "create or edit a ticket in jira" });
    expect(await g.inject({ prompt: "create a ticket in jira", cwd: repo(), agent: "t" })).toContain("Show the draft");
    // The rule text no longer brings it up: only `when` and the examples do.
    expect((await g.explainNote("show the draft and wait for a yes", n.meta.id))!.pass).toBe(false);
    // Duplicates and search still go by the rule text.
    expect((await g.search("show the draft and wait"))[0]!.note.id).toBe(n.meta.id);
  });

  test("a counter-example holds the rule back; a trigger brings it up whatever the score", async () => {
    const g = open(null);
    const cwd = repo();
    const n = g.store.create({ body: "Run the tests with bun test.", scope: "global" });
    await g.edit(n.meta.id, { not: ["run the tests in the browser with playwright"] });
    expect(await g.inject({ prompt: "run the tests with bun", cwd, agent: "t" })).toContain("bun test");
    const held = (await g.explainNote("run the tests in the browser with playwright", n.meta.id))!;
    expect(held).toMatchObject({ blocked: true, pass: false });

    await g.edit(n.meta.id, { triggers: ["playwright"] });
    expect((await g.explainNote("run the tests in the browser with playwright", n.meta.id))!).toMatchObject({ trigger: "playwright", chosen: true });
    expect(await g.inject({ prompt: "something about playwright and nothing else", cwd, agent: "t" })).toContain("bun test");
    // At action time the trigger is also looked for in the raw command and the tool name.
    const res = await g.injectAction({ tool: "Bash", input: { command: "npx playwright test", description: "Check the page" }, cwd, agent: "t" });
    expect(res.block).toContain("bun test");
  });

  test("a draft is scored without being saved, also for a note still in the inbox", async () => {
    const g = open(null);
    const n = g.store.create({ body: "Keep Slack messages short.", scope: "global", status: "inbox" });
    expect((await g.explainNote("tell the team we shipped", n.meta.id))!.pass).toBe(false);
    expect((await g.explainNote("tell the team we shipped", n.meta.id, { examples: ["tell the team we shipped"] }))!.pass).toBe(true);
    expect(g.store.get(n.meta.id)!.meta.examples).toBeUndefined();
  });

  test("edit records what changed and clears emptied fields", async () => {
    const g = open(null);
    const n = g.store.create({ body: "Use pnpm.", scope: "global", status: "inbox" });
    await g.edit(n.meta.id, { body: "Use bun.", examples: ["install the dependencies", " "], triggers: ["pnpm"] }, "dashboard");
    expect(g.store.get(n.meta.id)).toMatchObject({ body: "Use bun.", meta: { examples: ["install the dependencies"], triggers: ["pnpm"] } });
    await g.edit(n.meta.id, { triggers: [], when: "" });
    expect(g.store.get(n.meta.id)!.meta.triggers).toBeUndefined();
    const edits = g.store.events().filter((e) => e.type === "edited");
    expect(edits[0]).toMatchObject({ changed: ["body", "examples", "triggers"], inbox: true, via: "dashboard" });
    expect(edits[1]).toMatchObject({ changed: ["triggers"] });
  });
});

describe("feedback on proposals", () => {
  test("a rejection keeps its reason, and the extractor is shown it next time", async () => {
    const lesson = { text: "Restart Metro after every change.", scope: "global", confidence: 0.5 };
    const llm = new Scripted([lesson]);
    const g = open(llm);
    const root = repo();
    const id = ((await g.learn({ turns, cwd: root, agent: "a" })).lessons[0]!.outcome as { id: string }).id;
    expect(llm.calls[0]!.user).not.toContain("<turned-down>");
    await expect(g.reject(id, "nonsense")).rejects.toThrow("unknown reason");
    await g.reject(id, "one-off");
    expect(g.store.get(id)!.meta).toMatchObject({ status: "rejected", rejected_reason: "one-off" });

    await g.learn({ turns, cwd: root, agent: "a" });
    const user = llm.calls.filter((c) => c.user.includes("<transcript>")).at(-1)!.user;
    expect(user).toContain('- "Restart Metro after every change." (turned down: a one-off that will not come up again)');
    expect(computeStats(g.store).rejectedWhy).toEqual({ "one-off": 1 });
  });

  test("`covered` is not shown to the extractor, and feedbackExamples: 0 turns it off", async () => {
    const llm = new Scripted([]);
    const g = open(llm);
    const a = g.store.create({ body: "Always answer in Spanish.", scope: "global", status: "inbox" });
    await g.reject(a.meta.id, "covered");
    await g.learn({ turns, cwd: repo(), agent: "a" });
    expect(llm.calls[0]!.user).not.toContain("<turned-down>");

    const off = open(new Scripted([]), config({ learn: { minUserMessages: 1, feedbackExamples: 0 } }));
    await off.reject(off.store.create({ body: "Restart Metro.", scope: "global", status: "inbox" }).meta.id, "wrong");
    await off.learn({ turns, cwd: repo(), agent: "a" });
    expect((off as unknown as { llm: Scripted }).llm.calls[0]!.user).not.toContain("<turned-down>");
  });

  test("review outcomes are counted per extraction prompt", async () => {
    const g = open(new Scripted([{ text: "Use bun test.", scope: "global", confidence: 0.9 }, { text: "Deploy on Fridays only.", scope: "global", confidence: 0.4 }]));
    const res = await g.learn({ turns, cwd: repo(), agent: "a", session: "s1" });
    await g.reject((res.lessons[1]!.outcome as { id: string }).id, "wrong");
    g.store.create({ body: "By hand.", scope: "global" });
    expect(computeStats(g.store).review).toEqual([{ prompt: g.store.list().notes[0]!.meta.source.prompt as string, kept: 1, rejected: 1, waiting: 0 }]);
  });
});

describe("a lesson that adds to a rule", () => {
  const old = "Show the Jira draft before writing.";
  const add = "Show the Jira draft before writing; answers to refinement questions are not approval.";

  test("is proposed as that rule with the addition, and approving it retires the old wording", async () => {
    const root = repo();
    const g = open(new Scripted([{ text: old, scope: "global", confidence: 0.9 }]));
    const first = (await g.learn({ turns, cwd: root, agent: "a", session: "s1" })).lessons[0]!.outcome as { id: string };
    expect(g.store.get(first.id)!.meta.examples).toEqual(["a generated example"]);

    const merged = "Show the Jira draft before writing and wait for a yes; answers to refinement questions are not approval.";
    const llm = new Scripted([{ text: add, scope: "global", confidence: 0.9 }], ["refines"], merged);
    const g2 = Garuna.open({ config: g.config, embedder: new FakeEmbedder(), llm });
    const out = (await g2.learn({ turns, cwd: root, agent: "a", session: "s2" })).lessons[0]!.outcome;
    expect(out).toMatchObject({ kind: "created", status: "inbox", supersedes: [first.id], amends: first.id });
    const note = g2.store.get((out as { id: string }).id)!;
    expect(note.body).toBe(merged);
    expect(note.meta.reason).toContain(`Adds to ${first.id.slice(-6)}`);
    // The situations are the same: the examples carry over and are not generated again.
    expect(note.meta.examples).toEqual(["a generated example"]);
    expect(llm.calls.some((c) => c.system.includes("decide when to show"))).toBe(false);
    expect(g2.store.get(first.id)!.meta.status).toBe("active");

    await g2.approve(note.meta.id);
    expect(g2.store.get(first.id)!.meta).toMatchObject({ status: "superseded", superseded_by: note.meta.id });
    expect(g2.store.list().notes.filter((n) => n.meta.status === "active")).toHaveLength(1);
  });

  test("is folded into a lesson that was still waiting in the inbox", async () => {
    const root = repo();
    const g = open(new Scripted([{ text: old, scope: "global", confidence: 0.5 }]));
    const first = (await g.learn({ turns, cwd: root, agent: "a", session: "s1" })).lessons[0]!.outcome as { id: string };
    const g2 = Garuna.open({ config: g.config, embedder: new FakeEmbedder(), llm: new Scripted([{ text: add, scope: "global", confidence: 0.7 }], ["refines"], "Merged rule.") });
    const out = (await g2.learn({ turns, cwd: root, agent: "a", session: "s2" })).lessons[0]!.outcome;
    expect(out).toEqual({ kind: "amended", id: first.id });
    expect(g2.store.list().notes).toHaveLength(1);
    expect(g2.store.get(first.id)).toMatchObject({ body: "Merged rule.", meta: { confidence: 0.7 } });
  });

  test("becomes a note of its own when the model can't write one rule", async () => {
    const root = repo();
    const g = open(new Scripted([{ text: old, scope: "global", confidence: 0.9 }]));
    await g.learn({ turns, cwd: root, agent: "a" });
    const g2 = Garuna.open({ config: g.config, embedder: new FakeEmbedder(), llm: new Scripted([{ text: add, scope: "global", confidence: 0.9 }], ["refines"], "") });
    expect((await g2.learn({ turns, cwd: root, agent: "a" })).lessons[0]!.outcome).toMatchObject({ kind: "created", status: "active", supersedes: [] });
  });
});

describe("the same rule in another project", () => {
  test("is proposed once for every project instead of being written again", async () => {
    const lesson = { text: "Never print the values in config/secrets.env.", scope: "project", confidence: 0.9 };
    const g = open(new Scripted([lesson]));
    const a = (await g.learn({ turns, cwd: repo("git@github.com:acme/one.git"), agent: "a" })).lessons[0]!.outcome as { id: string };
    expect(g.store.get(a.id)!.meta).toMatchObject({ scope: "project:acme/one", status: "active" });

    const res = await g.learn({ turns, cwd: repo("git@github.com:acme/two.git"), agent: "a" });
    const b = g.store.get((res.lessons[0]!.outcome as { id: string }).id)!;
    expect(b.meta).toMatchObject({ scope: "global", status: "inbox", supersedes: [a.id] });
    expect(b.meta.reason).toContain("acme/one");
    expect(g.store.get(a.id)!.meta.status).toBe("active");

    // Coming up a third time, in either project, it is the waiting proposal again.
    expect((await g.learn({ turns, cwd: repo("git@github.com:acme/two.git"), agent: "a" })).lessons[0]!.outcome).toMatchObject({ kind: "duplicate", of: b.meta.id });
    await g.approve(b.meta.id);
    expect(g.store.get(a.id)!.meta.status).toBe("superseded");
  });

  test("a different rule in another project is left alone", async () => {
    const g = open(new Scripted([{ text: "Never print the values in config/secrets.env.", scope: "project", confidence: 0.9 }]));
    await g.learn({ turns, cwd: repo("git@github.com:acme/one.git"), agent: "a" });
    const g2 = Garuna.open({ config: g.config, embedder: new FakeEmbedder(), llm: new Scripted([{ text: "Use Conventional Commits in every message.", scope: "project", confidence: 0.9 }]) });
    const out = (await g2.learn({ turns, cwd: repo("git@github.com:acme/two.git"), agent: "a" })).lessons[0]!.outcome;
    expect(g2.store.get((out as { id: string }).id)!.meta).toMatchObject({ scope: "project:acme/two", status: "active", supersedes: [] });
  });
});

describe("the inbox by topic", () => {
  test("each waiting lesson knows the rules it sits next to", async () => {
    const g = open(null);
    const active = g.store.create({ body: "Only create drafts in shared Slack channels.", scope: "project:acme/one" });
    const gone = g.store.create({ body: "Restart Metro after each change in a worktree.", scope: "global", status: "inbox" });
    await g.reject(gone.meta.id, "one-off");
    const w1 = g.store.create({ body: "Only create drafts in shared Slack channels, never send.", scope: "global", status: "inbox" });
    const w2 = g.store.create({ body: "Restart Metro after each change in a worktree path.", scope: "global", status: "inbox" });
    const lone = g.store.create({ body: "Use Conventional Commits.", scope: "global", status: "inbox" });
    const ctx = await g.inboxContext(0.8);
    expect(ctx[w1.meta.id]!.active.map((x) => x.id)).toEqual([active.meta.id]);
    expect(ctx[w2.meta.id]!.rejected).toMatchObject({ id: gone.meta.id, reason: "one-off" });
    expect(ctx[lone.meta.id]).toEqual({ active: [], inbox: [] });
  });
});

describe("the cost of running it", () => {
  test("the spread over sessions: mean, median and percentiles", () => {
    expect(spread([10, 20, 30, 40, 1000])).toEqual({ min: 10, mean: 220, median: 30, p75: 40, p90: 616, p95: 808, max: 1000 });
    expect(spread([7])).toEqual({ min: 7, mean: 7, median: 7, p75: 7, p90: 7, p95: 7, max: 7 });
    expect(computeStats(open(null).store).perSession).toBeNull();
  });

  /** A provider that reports what each call used, as the real ones do. */
  class Metered extends Scripted {
    onUsage?: LLM["onUsage"];
    override async complete(system: string, user: string, purpose?: string) {
      const out = await super.complete(system, user);
      this.onUsage?.({ model: purpose === "judge" ? "small-model" : "big-model", input: 1000, output: 100, cacheRead: 500, ...(purpose === "judge" ? {} : { cost: 0.002 }), purpose });
      return out;
    }
  }

  test("every model call is logged with its tokens, and summed per model and per kind of call", async () => {
    const g = open(new Metered([{ text: "Use bun test.", scope: "global", confidence: 0.9 }]));
    const root = repo();
    await g.learn({ turns, cwd: root, agent: "a", session: "s1" });
    // A close but different lesson is judged against the first one.
    const g2 = Garuna.open({ config: g.config, embedder: new FakeEmbedder(), llm: new Metered([{ text: "Use bun test for the unit tests, never jest.", scope: "global", confidence: 0.9 }], ["duplicate"]) });
    await g2.learn({ turns, cwd: root, agent: "a", session: "s2" });
    const calls = g.store.events().filter((e) => e.type === "llm");
    expect(calls.map((e) => e.purpose)).toEqual(["extract", "examples", "extract", "judge"]);
    expect(JSON.stringify(calls)).not.toContain("bun test"); // numbers only, never text

    const st = computeStats(g.store);
    expect(st.llm.find((m) => m.model === "big-model")).toMatchObject({ calls: 3, input: 3000, output: 300, cacheRead: 1500, cost: 0.006 });
    expect(st.llm.find((m) => m.model === "small-model")).toMatchObject({ calls: 1, cost: null });
    expect(st).toMatchObject({ llmUnpriced: 1, llmSince: calls[0]!.ts });
    expect(st.llmCost).toBeCloseTo(0.006);
    expect(st.llmByPurpose.map((p) => p.purpose).sort()).toEqual(["examples", "extract", "judge"]);

    // A model whose provider gives no cost is priced from the config: USD per million tokens.
    const priced = computeStats(g.store, 30, Date.now(), { "small-model": { input: 1, output: 10 } });
    expect(priced.llm.find((m) => m.model === "small-model")!.cost).toBeCloseTo((1500 * 1 + 100 * 10) / 1e6);
    expect(priced.llmUnpriced).toBe(0);
  });

  test("what each session was given is counted in tokens, also for injections logged before sizes were", async () => {
    const g = open(null);
    const cwd = repo();
    const n = g.store.create({ body: "Run the tests with bun test, never with jest.", scope: "global" });
    const block = await g.inject({ prompt: "run the tests with bun", cwd, agent: "claude-code", session: "s1" });
    g.store.log({ type: "injected", agent: "claude-code", session: "old", hits: [{ id: n.meta.id, score: 0.9 }] });
    const st = computeStats(g.store);
    const s1 = st.sessions.find((s) => s.session === "s1")!;
    expect(s1).toMatchObject({ notes: 1, chars: block.length, words: block.split(/\s+/).length, tokens: Math.ceil(block.length / 4), agent: "claude-code" });
    // An older event has no sizes: they are worked out from the note, and come out the same.
    expect(st.sessions.find((s) => s.session === "old")).toMatchObject({ chars: s1.chars, words: s1.words });
    // Sized from the note: within a few characters of the real block.
    expect(Math.abs(st.sessions.find((s) => s.session === "old")!.tokens - s1.tokens)).toBeLessThanOrEqual(2);
    expect(st.perSession).toMatchObject({ chars: { median: s1.chars, max: s1.chars }, notes: { mean: 1 } });
    expect(st).toMatchObject({ sessionCount: 2, injectedTokens: st.sessions.reduce((a, s) => a + s.tokens, 0), injectedChars: 2 * s1.chars, injectedWords: 2 * s1.words });
  });
});

describe("a rule is given once per session", () => {
  test("also after the server restarts or when a cold process answers, until the agent loses its context", async () => {
    const cfg = config();
    const cwd = repo();
    const a = open(null, cfg);
    const n = a.store.create({ body: "Run the tests with bun test, never with jest.", scope: "global" });
    const ask = (g: Garuna) => g.inject({ prompt: "run the tests with bun", cwd, agent: "claude-code", session: "s1", dedupe: true });
    expect(await ask(a)).toContain("bun test");
    expect(await ask(a)).toBe("");

    const b = open(null, cfg); // a new process on the same store
    expect(await ask(b)).toBe("");
    expect((await b.injectAction({ tool: "Bash", input: { command: "bun test" }, cwd, agent: "claude-code", session: "s1" })).block).toBe("");
    expect([...givenTo(b.store, "s1")]).toEqual([n.meta.id]);
    expect(await b.inject({ prompt: "run the tests with bun", cwd, agent: "claude-code", session: "s2", dedupe: true })).toContain("bun test");

    b.resetSession("s1", "compact");
    expect(b.store.events().at(-1)).toMatchObject({ type: "session-reset", session: "s1", why: "compact" });
    expect(await ask(a)).toContain("bun test"); // the first process sees the reset too
  });

  test("the record of a session not seen for a week is dropped, so the folder does not grow", () => {
    const g = open(null);
    const now = Date.now();
    recordGiven(g.store, "old", ["A"], now - GIVEN_MAX_AGE_MS - 1000);
    recordGiven(g.store, "recent", ["B"], now - 3600_000);
    expect(pruneGiven(g.store, now)).toBe(1);
    expect(givenTo(g.store, "old").size).toBe(0);
    expect([...givenTo(g.store, "recent")]).toEqual(["B"]);
    // Every session start prunes.
    recordGiven(g.store, "older", ["C"], now - 2 * GIVEN_MAX_AGE_MS);
    g.alwaysBlock(repo(), { agent: "claude-code", session: "new" });
    expect(g.store.listState("given-").map((e) => e.key)).toEqual(["given-recent"]);
  });
});
