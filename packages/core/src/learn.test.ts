import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigSchema } from "./config";
import { detectContext, scopesFor, slugFromRemote } from "./context";
import { Garuna } from "./engine";
import { type LLM, parseLessons } from "./extract";
import { resolveScope } from "./learn";
import { isDenied, redact } from "./privacy";
import { FakeEmbedder, tempDir } from "./testing";
import { parseClaudeTranscript, renderTranscript, renderWindows } from "./transcript";

/** LLM double: extraction calls return `lessons`; judge calls answer `relation` for every OLD rule. */
export class ScriptedLLM implements LLM {
  readonly name = "scripted";
  calls: { system: string; user: string }[] = [];
  constructor(
    private lessons: unknown[],
    private relation: string = "unrelated",
  ) {}
  get judgeCalls() {
    return this.calls.filter((c) => c.system.includes("compare a NEW rule"));
  }
  async complete(system: string, user: string) {
    this.calls.push({ system, user });
    if (system.includes("decide when to show"))
      return JSON.stringify({ examples: (user.match(/^RULE \d+: (.*)$/gm) ?? []).map((r) => [`example for ${r.replace(/^RULE \d+: /, "")}`]) });
    if (system.includes("compare a NEW rule")) return JSON.stringify({ relations: (user.match(/^OLD \d+:/gm) ?? []).map(() => this.relation) });
    return "```json\n" + JSON.stringify({ lessons: this.lessons }) + "\n```";
  }
}

function repo(remote?: string, files: Record<string, string> = {}) {
  const root = tempDir();
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git", "config"), remote ? `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${remote}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` : "[core]\n");
  for (const [f, c] of Object.entries(files)) writeFileSync(join(root, f), c);
  return root;
}

function engine(llm: LLM | null, over: Record<string, unknown> = {}) {
  const config = ConfigSchema.parse({ storePath: tempDir(), learn: { minUserMessages: 1, conflictThreshold: 0.5, reviewBroad: false }, retrieval: { minScore: 0.2, smallPoolMinScore: 0.2, calMin: 1 }, ...over });
  return Garuna.open({ config, embedder: new FakeEmbedder(), llm });
}

const turns = [
  { role: "user" as const, text: "run the tests" },
  { role: "assistant" as const, text: "Running jest…" },
  { role: "user" as const, text: "no, we use bun test here, not jest" },
];

describe("context", () => {
  test("slug from ssh and https remotes", () => {
    expect(slugFromRemote("git@github.com:Acme/API.git")).toBe("acme/api");
    expect(slugFromRemote("https://github.com/acme/api")).toBe("acme/api");
    expect(slugFromRemote("https://gitlab.com/group/sub/repo.git")).toBe("sub/repo");
  });

  test("detects project, langs and stacks from a subdirectory", () => {
    const root = repo("git@github.com:acme/api.git", {
      "package.json": JSON.stringify({ dependencies: { react: "1" } }),
      "tsconfig.json": "{}",
      "bun.lock": "",
    });
    mkdirSync(join(root, "src"));
    const ctx = detectContext(join(root, "src"));
    expect(ctx).toMatchObject({ project: "acme/api", langs: ["typescript"], stacks: ["react", "bun"] });
    expect(scopesFor(ctx)).toEqual(["global", "lang:typescript", "stack:react", "stack:bun", "project:acme/api"]);
  });

  test("falls back to directory name without a remote", () => {
    const root = repo();
    expect(detectContext(root).project).toBe(root.split("/").at(-1)!.toLowerCase());
  });
});

describe("privacy", () => {
  test("denylist by prefix and glob, not by sibling prefix", () => {
    expect(isDenied("/work/sequra/api/src", ["/work/sequra"])).toBe(true);
    expect(isDenied("/work/sequra-other", ["/work/sequra"])).toBe(false);
    expect(isDenied("/work/clients/x/y", ["/work/clients/*"])).toBe(true);
    expect(isDenied("/home/me/oss", ["/work/**"])).toBe(false);
  });

  test("redacts common secrets", () => {
    const text = [
      "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123",
      "gh ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "aws AKIAABCDEFGHIJKLMNOP",
      "db postgres://admin:hunter2@db.internal:5432/x",
      'password = "s3cretvalue"',
      "tok aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5",
    ].join("\n");
    const out = redact(text);
    for (const leak of ["sk-ant-api03", "ghp_", "AKIAABCD", "hunter2", "s3cretvalue", "aB3dE5gH7"]) expect(out).not.toContain(leak);
    expect(redact("use bun test, not jest")).toBe("use bun test, not jest");
  });
});

describe("transcript", () => {
  test("keeps user/assistant text, drops tools, sidechains, reminders and garbage", () => {
    const lines = [
      { type: "user", message: { role: "user", content: "hola <system-reminder>secret ctx</system-reminder>" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "ok" }, { type: "tool_use", name: "Bash" }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "huge output" }] } },
      { type: "assistant", isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "subagent" }] } },
      { type: "attachment", attachment: {} },
    ].map((o) => JSON.stringify(o));
    lines.push("{not json");
    expect(parseClaudeTranscript(lines.join("\n"))).toEqual([
      { role: "user", text: "hola" },
      { role: "assistant", text: "ok" },
    ]);
  });

  test("keeps agent actions, the user's refusals with their feedback, and interruptions", () => {
    const lines = [
      { type: "user", message: { role: "user", content: "add lodash" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "npm install lodash" } }, { type: "tool_use", name: "Read", input: { file_path: "/x/a.ts" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", is_error: true, content: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\nuse bun, never npm" }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Edit", input: { file_path: "/x/package.json" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", is_error: true, content: "Exit code 1" }] } },
    ].map((o) => JSON.stringify(o));
    expect(parseClaudeTranscript(lines.join("\n"))).toEqual([
      { role: "user", text: "add lodash" },
      { role: "assistant", text: "[ran: npm install lodash]" },
      { role: "user", text: "[user rejected the tool call: use bun, never npm]" },
      { role: "assistant", text: "[edited /x/package.json]" },
      { role: "user", text: "[user interrupted]" },
    ]);
  });

  test("long sessions become overlapping windows, oldest first, most recent kept", () => {
    const t = Array.from({ length: 10 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", text: `turn${i} ${"x".repeat(30)}` }));
    const { windows, dropped } = renderWindows(t, 130, 10, 1);
    expect(dropped).toBe(0);
    expect(windows[0]).toContain("turn0");
    expect(windows.at(-1)).toContain("turn9");
    expect(windows.every((w) => w.length <= 130)).toBe(true);
    // overlap: the last turn of a window opens the next one
    expect(windows[1]!.startsWith(windows[0]!.split("\n\n").at(-1)!)).toBe(true);
    const capped = renderWindows(t, 130, 2, 1);
    expect(capped.windows).toEqual(windows.slice(-2));
    expect(capped.dropped).toBe(windows.length - 2);
  });

  test("render keeps the most recent turns within budget", () => {
    const out = renderTranscript([{ role: "user", text: "a".repeat(100) }, { role: "user", text: "latest" }], 50);
    expect(out).toBe("USER: latest");
  });
});

describe("extract parsing", () => {
  test("tolerates fences and prose, drops invalid lessons", () => {
    const out = parseLessons('Sure!\n{"lessons":[{"text":"Use bun test.","scope":"project","confidence":0.9},{"text":"x"}]}');
    expect(out).toHaveLength(1);
    expect(out[0]!.tags).toEqual([]);
  });

  test("scope resolution never trusts free-form scopes", () => {
    const ctx = { root: "/", project: "acme/api", langs: [], stacks: [] };
    expect(resolveScope("project", ctx)).toBe("project:acme/api");
    expect(resolveScope("project:evil/other", ctx)).toBe("project:acme/api");
    expect(resolveScope("lang:TypeScript", ctx)).toBe("lang:typescript");
    expect(resolveScope("everywhere", ctx)).toBe("global");
  });
});

describe("learn + inject end to end", () => {
  test("confident lesson becomes active and is injected; low confidence goes to inbox", async () => {
    const root = repo("git@github.com:acme/api.git");
    const llm = new ScriptedLLM([
      { text: "Use bun test, not jest, to run tests.", scope: "project", tags: ["testing"], confidence: 0.95 },
      { text: "Prefer short commit messages.", scope: "global", confidence: 0.5 },
    ]);
    const g = engine(llm);
    const res = await g.learn({ turns, cwd: root, agent: "claude-code", session: "s1" });
    expect(res.lessons.map((l) => l.outcome.kind === "created" && l.outcome.status)).toEqual(["active", "inbox"]);

    const block = await g.inject({ prompt: "how do I run the tests", cwd: root, agent: "opencode" });
    expect(block).toContain("[project] Use bun test, not jest");
    expect(block).not.toContain("commit messages"); // inbox is never injected

    // Same rule in another project is not injected there.
    const other = repo("git@github.com:acme/web.git");
    expect(await g.inject({ prompt: "how do I run the tests", cwd: other, agent: "opencode" })).toBe("");
  });

  test("redacts before the transcript reaches the extractor", async () => {
    const llm = new ScriptedLLM([]);
    const g = engine(llm);
    await g.learn({ turns: [{ role: "user", text: "deploy with token ghp_abcdefghijklmnopqrstuvwxyz0123456789" }], cwd: repo(), agent: "x" });
    expect(llm.calls[0]!.user).not.toContain("ghp_");
  });

  test("near-duplicates are skipped", async () => {
    const root = repo();
    const lesson = { text: "Use bun test, not jest.", scope: "global", confidence: 0.95 };
    const g = engine(new ScriptedLLM([lesson]));
    await g.learn({ turns, cwd: root, agent: "a" });
    const res = await g.learn({ turns, cwd: root, agent: "a" });
    expect(res.lessons[0]!.outcome.kind).toBe("duplicate");
    expect(g.store.list().notes).toHaveLength(1);
  });

  test("contradiction supersedes active note; inbox defers it until approval", async () => {
    const root = repo();
    const g = engine(new ScriptedLLM([{ text: "Use pnpm to install packages.", scope: "global", confidence: 0.95 }]));
    const old = (await g.learn({ turns, cwd: root, agent: "a" })).lessons[0]!.outcome as { id: string };

    const g2 = Garuna.open({ config: g.config, embedder: new FakeEmbedder(), llm: new ScriptedLLM([{ text: "Use bun to install packages.", scope: "global", confidence: 0.6 }], "contradicts") });
    const neu = (await g2.learn({ turns, cwd: root, agent: "a" })).lessons[0]!.outcome as { id: string; status: string; supersedes: string[] };
    expect(neu).toMatchObject({ status: "inbox", supersedes: [old.id] });
    expect(g2.store.get(old.id)!.meta.status).toBe("active");

    await g2.approve(neu.id);
    expect(g2.store.get(old.id)!.meta).toMatchObject({ status: "superseded", superseded_by: neu.id });
  });

  test("global and always lessons wait for review by default, whatever their confidence", async () => {
    const root = repo("git@github.com:acme/api.git");
    const g = engine(
      new ScriptedLLM([
        { text: "Answer in Spanish.", scope: "global", tags: ["always"], confidence: 0.99 },
        { text: "Prefer early returns over nested ifs.", scope: "global", confidence: 0.95 },
        { text: "Use bun test in this repo.", scope: "project", confidence: 0.95 },
      ]),
      { learn: { minUserMessages: 1 } },
    );
    const res = await g.learn({ turns, cwd: root, agent: "a" });
    expect(res.lessons.map((l) => l.outcome.kind === "created" && l.outcome.status)).toEqual(["inbox", "inbox", "active"]);
  });

  test("a lesson that recurs in another session counts as evidence and promotes an inbox note", async () => {
    const root = repo("git@github.com:acme/api.git");
    const lesson = { text: "Use bun test in this repo.", scope: "project", confidence: 0.6 };
    const g = engine(new ScriptedLLM([lesson]), { learn: { minUserMessages: 1, conflictThreshold: 0.5 } });
    const id = ((await g.learn({ turns, cwd: root, agent: "a", session: "s1" })).lessons[0]!.outcome as { id: string }).id;
    expect(g.store.get(id)!.meta.status).toBe("inbox");
    await g.learn({ turns, cwd: root, agent: "a", session: "s1" }); // same session again: not evidence
    expect(g.store.get(id)!.meta.seen).toBeUndefined();
    await g.learn({ turns, cwd: root, agent: "a", session: "s2" });
    expect(g.store.get(id)!.meta).toMatchObject({ seen: 2, status: "active", last_seen_session: "s2" });
    await g.learn({ turns, cwd: root, agent: "a", session: "s2" });
    expect(g.store.get(id)!.meta.seen).toBe(2);
  });

  test("broad lessons stay in review even when they recur", async () => {
    const root = repo();
    const g = engine(new ScriptedLLM([{ text: "Prefer early returns.", scope: "global", confidence: 0.95 }]), { learn: { minUserMessages: 1 } });
    const id = ((await g.learn({ turns, cwd: root, agent: "a", session: "s1" })).lessons[0]!.outcome as { id: string }).id;
    await g.learn({ turns, cwd: root, agent: "a", session: "s2" });
    expect(g.store.get(id)!.meta).toMatchObject({ seen: 2, status: "inbox" });
  });

  test("a correction repeated while the rule was injected flags the rule as not working", async () => {
    const root = repo("git@github.com:acme/api.git");
    const g = engine(new ScriptedLLM([{ text: "Use bun test, not jest, to run tests.", scope: "project", confidence: 0.95 }]));
    const id = ((await g.learn({ turns, cwd: root, agent: "a", session: "s1" })).lessons[0]!.outcome as { id: string }).id;
    expect(await g.inject({ prompt: "how do I run the tests with bun", cwd: root, agent: "a", session: "s2" })).toContain("bun test");
    await g.learn({ turns, cwd: root, agent: "a", session: "s2" });
    const { computeStats } = await import("./stats");
    expect(computeStats(g.store).ineffective).toEqual([{ id, count: 1, body: "Use bun test, not jest, to run tests." }]);
  });

  test("a rejected lesson is not learned again", async () => {
    const root = repo();
    const lesson = { text: "Always add emojis to commit messages.", scope: "global", confidence: 0.95 };
    const g = engine(new ScriptedLLM([lesson]));
    const first = (await g.learn({ turns, cwd: root, agent: "a" })).lessons[0]!.outcome as { id: string };
    await g.reject(first.id);
    const again = await g.learn({ turns, cwd: root, agent: "a" });
    expect(again.lessons[0]!.outcome).toMatchObject({ kind: "duplicate", of: first.id, rejected: true });
    expect(g.store.list().notes).toHaveLength(1);
  });

  test("duplicates are found across scopes (project lesson vs existing global note)", async () => {
    const root = repo("git@github.com:acme/api.git");
    const g = engine(new ScriptedLLM([{ text: "Use bun test, not jest.", scope: "project", confidence: 0.95 }]));
    g.store.create({ body: "Use bun test, not jest.", scope: "global" });
    const res = await g.learn({ turns, cwd: root, agent: "a" });
    expect(res.lessons[0]!.outcome.kind).toBe("duplicate");
  });

  test("the judge is asked once for all close neighbours", async () => {
    const root = repo();
    const llm = new ScriptedLLM([{ text: "Use bun to install packages and run scripts.", scope: "global", confidence: 0.95 }]);
    const g = engine(llm);
    g.store.create({ body: "Use pnpm to install packages.", scope: "global" });
    g.store.create({ body: "Use npm to run scripts and install packages.", scope: "global" });
    await g.learn({ turns, cwd: root, agent: "a" });
    expect(llm.judgeCalls).toHaveLength(1);
    expect(llm.judgeCalls[0]!.user.match(/^OLD \d+:/gm)).toHaveLength(2);
  });

  test("a project rule contradicting a global rule does not retire it", async () => {
    const root = repo("git@github.com:acme/api.git");
    const g = engine(new ScriptedLLM([{ text: "Use npm to install packages here.", scope: "project", confidence: 0.95 }], "contradicts"));
    const global = g.store.create({ body: "Use pnpm to install packages.", scope: "global" });
    const res = (await g.learn({ turns, cwd: root, agent: "a" })).lessons[0]!.outcome;
    expect(res).toMatchObject({ kind: "created", status: "active", supersedes: [] });
    expect(g.store.get(global.meta.id)!.meta.status).toBe("active");
  });

  test("each window of a long session is read", async () => {
    const llm = new ScriptedLLM([]);
    const g = engine(llm, { learn: { minUserMessages: 1, maxTranscriptChars: 200, maxWindows: 20, reviewBroad: false } });
    const long = Array.from({ length: 12 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", text: `message ${i} ${"y".repeat(60)}` }));
    await g.learn({ turns: long, cwd: repo(), agent: "a" });
    expect(llm.calls.length).toBeGreaterThan(1);
    expect(llm.calls[0]!.user).toContain("message 0");
  });

  test("learning writes example prompts on new notes and backfills older ones", async () => {
    const root = repo("git@github.com:acme/api.git");
    const g = engine(new ScriptedLLM([{ text: "Use bun test in this repo.", scope: "project", confidence: 0.95 }]));
    const old = g.store.create({ body: "Ask before adding dependencies.", scope: "global" });
    const res = await g.learn({ turns, cwd: root, agent: "a" });
    const id = (res.lessons[0]!.outcome as { id: string }).id;
    expect(g.store.get(id)!.meta.examples).toEqual(["example for Use bun test in this repo."]);
    expect(g.store.get(old.meta.id)!.meta.examples).toEqual(["example for Ask before adding dependencies."]);
  });

  test("follow-up prompts are read with the previous one; a session never gets the same note twice", async () => {
    const root = repo("git@github.com:acme/api.git");
    const g = engine(null);
    g.store.create({ body: "Use bun test, not jest, to run tests.", scope: "global" });
    for (let i = 0; i < 8; i++) g.store.create({ body: `Unrelated rule number ${i} about deployment ${i}.`, scope: "global" });
    const s = { cwd: root, agent: "claude-code", session: "s1" };

    expect(await g.inject({ ...s, prompt: "go ahead" })).not.toContain("bun test"); // no topic, no history
    expect(await g.inject({ ...s, session: "s2", prompt: "how do I run the tests with bun" })).toContain("bun test");
    expect(await g.inject({ ...s, session: "s2", prompt: "go ahead" })).toContain("bun test"); // read with the previous prompt

    expect(await g.inject({ ...s, session: "s3", dedupe: true, prompt: "how do I run the tests with bun" })).toContain("bun test");
    expect(await g.inject({ ...s, session: "s3", dedupe: true, prompt: "run the tests with bun again" })).toBe("");
    g.resetSession("s3"); // e.g. after compaction
    expect(await g.inject({ ...s, session: "s3", dedupe: true, prompt: "run the tests with bun again" })).toContain("bun test");
  });

  test("denylisted directories neither learn nor inject", async () => {
    const root = repo();
    const llm = new ScriptedLLM([{ text: "x rule here", scope: "global", confidence: 1 }]);
    const g = engine(llm, { privacy: { denylist: [root] } });
    expect((await g.learn({ turns, cwd: root, agent: "a" })).skipped).toBe("denylisted directory");
    expect(llm.calls).toHaveLength(0);
    expect(await g.inject({ prompt: "x rule", cwd: root, agent: "a" })).toBe("");
  });

  test("too-short sessions are skipped without calling the extractor", async () => {
    const llm = new ScriptedLLM([]);
    const config = ConfigSchema.parse({ storePath: tempDir() });
    const g = Garuna.open({ config, embedder: new FakeEmbedder(), llm });
    expect((await g.learn({ turns: [{ role: "user", text: "hi" }], cwd: repo(), agent: "a" })).skipped).toMatch(/user messages/);
    expect(llm.calls).toHaveLength(0);
  });
});
