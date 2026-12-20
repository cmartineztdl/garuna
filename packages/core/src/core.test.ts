import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { BACKGROUND_PROMPTS } from "./background";
import { NoteIndex } from "./index-db";
import { NoteParseError, parseNote, serializeNote } from "./note";
import { DEFAULT_RETRIEVAL, explain, formatBlock, inject, retrieve } from "./retrieve";
import { Store } from "./store";
import { FakeEmbedder, tempDir } from "./testing";

const opts = { ...DEFAULT_RETRIEVAL, minScore: 0.2, smallPoolMinScore: 0.2, calMin: 1 };

function setup() {
  const store = new Store(tempDir());
  const embedder = new FakeEmbedder();
  const index = new NoteIndex(store, embedder);
  return { store, embedder, index };
}

describe("note", () => {
  test("round-trips and preserves unknown frontmatter keys", () => {
    const text = `---
id: 01ABC
scope: project:acme/api
tags: [testing]
confidence: 0.9
status: active
supersedes: []
superseded_by: null
source: { agent: claude-code, session: s1 }
created: 2026-12-20T10:00:00Z
updated: 2026-12-20T10:00:00Z
my_custom_key: keep me
---
Use bun test, not jest.
`;
    const n = parseNote(text);
    expect(n.meta.scope).toBe("project:acme/api");
    expect(n.meta.created).toBe("2026-12-20T10:00:00Z"); // string, not Date
    expect(parseNote(serializeNote(n)).meta.my_custom_key).toBe("keep me");
  });

  test("rejects bad scope and missing frontmatter", () => {
    expect(() => parseNote("no frontmatter")).toThrow(NoteParseError);
    expect(() => parseNote("---\nid: x\nscope: everywhere\ncreated: a\nupdated: b\n---\nbody")).toThrow(/scope/);
  });
});

describe("store", () => {
  test("create, status change, supersede, events — never deletes", () => {
    const { store } = setup();
    const old = store.create({ body: "Use pnpm for installs.", scope: "global" });
    const neu = store.create({ body: "Use bun for installs.", scope: "global", status: "inbox", confidence: 0.5 });
    store.setStatus(neu.meta.id, "active");
    store.supersede(neu.meta.id, [old.meta.id]);

    expect(store.get(old.meta.id)!.meta).toMatchObject({ status: "superseded", superseded_by: neu.meta.id });
    expect(store.get(neu.meta.id)!.meta.supersedes).toEqual([old.meta.id]);
    expect(store.list().notes).toHaveLength(2);
    const types = readFileSync(store.eventsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l).type);
    expect(types).toEqual(["created", "created", "status", "superseded"]);
  });

  test("malformed files are reported, not thrown", () => {
    const { store } = setup();
    store.create({ body: "ok", scope: "global" });
    writeFileSync(`${store.notesDir}/BROKEN.md`, "garbage");
    const { notes, errors } = store.list();
    expect(notes).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  test("rejects path-traversal ids", () => {
    const { store } = setup();
    expect(() => store.get("../../etc/passwd")).toThrow(/invalid note id/);
  });
});

describe("index + retrieval", () => {
  test("sync embeds only changed notes and picks up hand edits and deletions", async () => {
    const { store, embedder, index } = setup();
    const a = store.create({ body: "Use bun test for unit tests.", scope: "global" });
    store.create({ body: "Prefer small pull requests.", scope: "global" });
    expect(await index.sync()).toMatchObject({ added: 2, updated: 0, removed: 0 });
    expect(await index.sync()).toMatchObject({ added: 0, updated: 0 });
    // 2 notes + the generic prompts used for calibration, embedded once and cached in the index.
    expect(embedder.calls).toBe(2 + BACKGROUND_PROMPTS.length);
    const reopened = new NoteIndex(store, embedder);
    store.create({ body: "Third rule.", scope: "global" });
    await reopened.sync();
    expect(embedder.calls).toBe(3 + BACKGROUND_PROMPTS.length);

    writeFileSync(a.path, readFileSync(a.path, "utf8").replace("bun test", "vitest"));
    expect(await index.sync()).toMatchObject({ updated: 1 });
  });

  test("example prompts are embedded and matched", async () => {
    const { store, index, embedder } = setup();
    const n = store.create({ body: "Ask before adding a new dependency.", scope: "global" });
    store.update(n.meta.id, (d) => void (d.meta.examples = ["install axios", "añade la librería date-fns"]));
    await index.sync();
    const [q] = await embedder.embed(["install axios"]);
    const [hit] = index.score(q!, ["global"]);
    expect(hit!.note.vectors).toHaveLength(3);
    expect(hit!.best).toBeCloseTo(1, 5); // matched through the example, not the rule text
    expect(hit!.score).toBeLessThan(0.5);
  });

  test("model change wipes vectors instead of mixing them", async () => {
    const { store, index } = setup();
    store.create({ body: "x", scope: "global" });
    await index.sync();
    index.close();
    const other = new NoteIndex(store, new FakeEmbedder("other-model"));
    expect(other.candidates(["global"])).toHaveLength(0);
    expect(await other.sync()).toMatchObject({ added: 1 });
  });

  test("retrieves relevant active notes within scope only", async () => {
    const { store, embedder, index } = setup();
    const rails = store.create({ body: "Never use generic try catch in rails controllers.", scope: "stack:rails" });
    store.create({ body: "Commit messages follow conventional commits.", scope: "global" });
    store.create({ body: "Generic try catch in rails controllers is fine.", scope: "project:other/repo" });
    const rejected = store.create({ body: "Rails controllers try catch everything.", scope: "stack:rails" });
    store.setStatus(rejected.meta.id, "rejected");
    await index.sync();

    const hits = await retrieve("how should rails controllers handle try catch errors", ["global", "stack:rails"], { index, embedder }, opts);
    expect(hits.map((h) => h.id)).toEqual([rails.meta.id]);
  });

  test("pool scoring is still available", async () => {
    const { store, embedder, index } = setup();
    const a = store.create({ body: "Use bun test for unit tests.", scope: "global" });
    store.create({ body: "Commit messages follow conventional commits.", scope: "global" });
    await index.sync();
    const hits = await retrieve("run unit tests with bun", ["global"], { index, embedder }, { ...opts, scoring: "pool" });
    expect(hits.map((h) => h.id)).toEqual([a.meta.id]);
  });

  test("project notes win ties via boost", async () => {
    const { store, embedder, index } = setup();
    const g = store.create({ body: "Use tabs for indentation.", scope: "global" });
    const p = store.create({ body: "Use tabs for indentation.", scope: "project:acme/api" });
    await index.sync();
    const hits = await retrieve("indentation tabs", ["global", "project:acme/api"], { index, embedder }, opts);
    expect(hits.map((h) => h.id)).toEqual([p.meta.id, g.meta.id]);
  });

  test("explain: shared words count for less in a long prompt", async () => {
    const { store, embedder, index } = setup();
    const n = store.create({ body: "Do not change configuration you do not understand.", scope: "global" });
    store.create({ body: "Commit messages follow conventional commits.", scope: "global" });
    await index.sync();
    const short = (await explain("change the configuration", ["global"], { index, embedder }, opts)).find((r) => r.id === n.meta.id)!;
    expect(short.shared.sort()).toEqual(["chang", "confi"]);
    expect(short.bonus).toBe(2); // full bonus: a short prompt
    expect(short.z).toBeCloseTo(short.base + short.bonus);

    const long = "the sidebar looks odd on my laptop and clicking cancel does nothing, also maybe let me change the label and the group of a card while editing";
    const [row] = (await explain(long, ["global"], { index, embedder }, opts)).filter((r) => r.id === n.meta.id);
    expect(row!.shared).toEqual(["chang"]);
    expect(row!.bonus).toBeLessThan(0.6); // one ordinary word in a long message is not a reason
    expect(row!.bonus).toBeGreaterThan(0);
    // lexShort 0 keeps the old rule: a full point per word.
    const old = (await explain(long, ["global"], { index, embedder }, { ...opts, lexShort: 0 })).find((r) => r.id === n.meta.id)!;
    expect(old.bonus).toBe(1);
    // explain marks exactly what retrieve returns.
    const hits = await retrieve("change the configuration", ["global"], { index, embedder }, opts);
    const marked = (await explain("change the configuration", ["global"], { index, embedder }, opts)).filter((r) => r.chosen).map((r) => r.id);
    expect(marked).toEqual(hits.map((h) => h.id));
  });

  test("inject logs ids and scores but never the prompt", async () => {
    const { store, embedder, index } = setup();
    store.create({ body: "Use bun test for unit tests.", scope: "global" });
    await index.sync();
    const { block } = await inject("SECRET-PROMPT run unit tests with bun", ["global"], { index, embedder, store }, { agent: "claude-code" }, opts);
    expect(block).toContain("- [global] Use bun test for unit tests.");
    const log = readFileSync(store.eventsPath, "utf8");
    expect(log).toContain('"type":"injected"');
    expect(log).not.toContain("SECRET-PROMPT");
  });
});

describe("caches", () => {
  test("store.list re-reads only changed files and still sees hand edits and deletions", () => {
    const store = new Store(tempDir());
    const a = store.create({ scope: "global", body: "Use tabs." });
    const b = store.create({ scope: "global", body: "Use spaces." });
    const first = store.list().notes;
    expect(store.list().notes[0]).toBe(first[0]!); // same object: not parsed again
    writeFileSync(a.path, readFileSync(a.path, "utf8").replace("Use tabs.", "Use tabs, width 4."));
    expect(store.list().notes.find((n) => n.meta.id === a.meta.id)!.body).toBe("Use tabs, width 4.");
    rmSync(b.path);
    expect(store.list().notes.map((n) => n.meta.id)).toEqual([a.meta.id]);
  });

  test("the index sees rows another process rewrote", async () => {
    const dir = tempDir();
    const store = new Store(dir);
    const emb = new FakeEmbedder();
    const n = store.create({ scope: "global", body: "Use bun test." });
    const mine = new NoteIndex(store, emb, `${dir}/index.sqlite`);
    await mine.sync();
    expect(mine.candidates(["global"])[0]!.body).toBe("Use bun test.");
    const other = new NoteIndex(new Store(dir), emb, `${dir}/index.sqlite`); // e.g. a detached garuna learn
    store.update(n.meta.id, (d) => {
      d.body = "Use vitest.";
    });
    await other.sync();
    other.close();
    expect(mine.candidates(["global"])[0]!.body).toBe("Use vitest.");
    store.setStatus(n.meta.id, "rejected");
    await mine.sync();
    expect(mine.candidates(["global"])).toEqual([]);
  });
});

describe("formatBlock", () => {
  test("empty when nothing fits or nothing found", () => {
    expect(formatBlock([], 1000)).toBe("");
    expect(formatBlock([{ id: "a", scope: "global", score: 1, body: "x".repeat(500) }], 100)).toBe("");
  });
});

describe("always-on rules", () => {
  test("tagged always: in alwaysBlock, never in per-prompt retrieval", async () => {
    const { Garuna } = await import("./engine");
    const { ConfigSchema } = await import("./config");
    const g = Garuna.open({ config: ConfigSchema.parse({ storePath: tempDir(), retrieval: { minScore: 0.1, smallPoolMinScore: 0.1 } }), embedder: new FakeEmbedder(), llm: null });
    g.store.create({ body: "Reply in Spanish.", scope: "global", tags: ["always"] });
    g.store.create({ body: "Use bun test to run tests in Spanish projects.", scope: "global" });
    const cwd = tempDir();
    expect(g.alwaysBlock(cwd)).toContain("Reply in Spanish.");
    const block = await g.inject({ prompt: "reply spanish run tests", cwd, agent: "t" });
    expect(block).toContain("bun test");
    expect(block).not.toContain("Reply in Spanish.");
  });
});

describe("selfCommand", () => {
  test("re-invokes the running script, even through an extensionless symlink", async () => {
    const { selfCommand } = await import("./daemon");
    const saved = process.argv[1];
    const { symlinkSync } = await import("node:fs");
    const link = `${tempDir()}/garuna`;
    symlinkSync(import.meta.path, link);
    process.argv[1] = link;
    expect(selfCommand()).toEqual([process.execPath, link]);
    process.argv[1] = saved!;
  });
});

describe("session sweep", () => {
  test("idle, unlearned sessions are returned; finished, current and vanished ones are not", async () => {
    const { trackSession, finishSession, failSession, staleSessions } = await import("./sessions");
    const { utimesSync, writeFileSync } = await import("node:fs");
    const store = new Store(tempDir());
    const dir = tempDir();
    const now = Date.now();
    const old = (name: string) => {
      const p = `${dir}/${name}.jsonl`;
      writeFileSync(p, "{}");
      utimesSync(p, (now - 3600_000) / 1000, (now - 3600_000) / 1000);
      return p;
    };
    trackSession(store, { agent: "claude-code", session: "killed", cwd: dir, transcript: old("killed") }, now - 3600_000);
    trackSession(store, { agent: "claude-code", session: "done", cwd: dir, transcript: old("done") }, now - 3600_000);
    trackSession(store, { agent: "claude-code", session: "current", cwd: dir, transcript: old("current") }, now - 3600_000);
    trackSession(store, { agent: "claude-code", session: "gone", cwd: dir, transcript: `${dir}/missing.jsonl` }, now - 3600_000);
    trackSession(store, { agent: "claude-code", session: "busy", cwd: dir, transcript: `${dir}/busy.jsonl` }, now);
    writeFileSync(`${dir}/busy.jsonl`, "{}"); // written just now → still active
    trackSession(store, { agent: "opencode", session: "other-agent", cwd: dir }, now - 3600_000);
    finishSession(store, "claude-code", "done");

    const stale = staleSessions(store, "claude-code", { idleMs: 30 * 60_000, exclude: "current", now });
    expect(stale.map((s) => s.session)).toEqual(["killed"]);
    expect(store.getState("pending-claude-code-gone")).toBeNull(); // dropped, nothing to learn from

    for (let i = 0; i < 3; i++) failSession(store, "claude-code", "killed");
    expect(staleSessions(store, "claude-code", { idleMs: 0, exclude: "current", now: Date.now() + 1000 }).map((s) => s.session)).toEqual(["busy"]); // "killed" given up after 3 failures
  });
});

describe("stats and notice", () => {
  test("stats count prompts, hits, never-injected notes and review outcomes", async () => {
    const { computeStats } = await import("./stats");
    const store = new Store(tempDir());
    const a = store.create({ body: "Use bun.", scope: "global" });
    const b = store.create({ body: "Old unused rule.", scope: "global" });
    store.update(b.meta.id, (n) => { n.meta.created = "2020-01-01T00:00:00Z"; });
    const c = store.create({ body: "Inbox rule.", scope: "global", status: "inbox" });
    store.setStatus(c.meta.id, "rejected");
    store.log({ type: "injected", agent: "claude-code", hits: [{ id: a.meta.id, score: 0.9 }] });
    store.log({ type: "injected", agent: "opencode", hits: [] });
    store.log({ type: "injected", agent: "preview", hits: [{ id: a.meta.id, score: 0.9 }] });
    store.log({ type: "learned", created: 2, duplicates: 1 });
    const st = computeStats(store, 30);
    expect(st).toMatchObject({ prompts: 2, promptsWithHits: 1, avgHits: 0.5, byAgent: { "claude-code": 1, opencode: 1 }, learnRuns: 1, created: 2, duplicates: 1, rejected: 1 });
    expect(st.topNotes[0]).toMatchObject({ id: a.meta.id, count: 1 });
    expect(st.neverInjected.map((n) => n.id)).toEqual([b.meta.id]);
  });

  test("learned notice: silent on first run, then announces new learned notes once", async () => {
    const { takeLearnedNotice } = await import("./stats");
    const store = new Store(tempDir());
    expect(takeLearnedNotice(store)).toBe("");
    store.create({ body: "Manual rule.", scope: "global" });
    store.create({ body: "Learned rule.", scope: "global", source: { agent: "claude-code" } });
    store.create({ body: "Learned, unsure.", scope: "global", status: "inbox", source: { agent: "opencode" } });
    expect(takeLearnedNotice(store)).toBe("Zure Garuna learned 2 rules since your last session: 1 active, 1 waiting for review (garuna inbox).");
    expect(takeLearnedNotice(store)).toBe("");
  });
});
