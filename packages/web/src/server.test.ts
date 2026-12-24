import { describe, expect, test } from "bun:test";
import { ConfigSchema, Garuna } from "@zure-garuna/core";
import { FakeEmbedder, tempDir } from "../../core/src/testing";
import { createHandler } from "./server";

const PORT = 47999;
const TOKEN = "t0k";

function setup() {
  const config = ConfigSchema.parse({ storePath: tempDir(), retrieval: { minScore: 0.2, smallPoolMinScore: 0.2, calMin: 1 } });
  const g = Garuna.open({ config, embedder: new FakeEmbedder(), llm: null });
  const handle = createHandler(g, TOKEN, PORT);
  const call = (path: string, init: RequestInit & { host?: string; token?: string | null } = {}) =>
    handle(
      new Request(`http://127.0.0.1:${PORT}${path}`, {
        ...init,
        headers: {
          host: init.host ?? `127.0.0.1:${PORT}`,
          "content-type": "application/json",
          ...(init.token === null ? {} : { "x-garuna-token": init.token ?? TOKEN }),
        },
      }),
    );
  return { g, call };
}

describe("server security", () => {
  test("rejects foreign Host (DNS rebinding) even with token", async () => {
    const { call } = setup();
    expect((await call("/api/notes", { host: "evil.example:47999" })).status).toBe(403);
  });

  test("api requires token; health and page do not", async () => {
    const { call } = setup();
    expect((await call("/api/notes", { token: null })).status).toBe(401);
    expect((await call("/api/notes", { token: "wrong" })).status).toBe(401);
    expect((await call("/api/health", { token: null })).status).toBe(200);
    const page = await call("/", { token: null });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`const TOKEN = "${TOKEN}"`);
  });

  test("every page of the dashboard is served at its own path, so a reload stays there", async () => {
    const { call } = setup();
    for (const path of ["/", "/inbox", "/usage", "/retired", "/activity", "/list", "/list/01ABCDEF", "/rule/01ABCDEF"]) {
      const page = await call(path, { token: null });
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
    }
    expect((await call("/nope", { token: null })).status).toBe(404);
    expect((await call("/list/a/b", { token: null })).status).toBe(404);
    expect((await call("/inbox", { host: "evil.example" })).status).toBe(403);
  });

  test("path traversal in ids is impossible", async () => {
    const { call } = setup();
    expect((await call("/api/notes/..%2F..%2Fetc")).status).toBe(404);
  });
});

describe("server api", () => {
  test("add, list, edit, approve/reject, restore, search, events, stats", async () => {
    const { g, call } = setup();
    const created = await (await call("/api/notes", { method: "POST", body: JSON.stringify({ body: "Use bun test for unit tests.", tags: ["testing"] }) })).json();
    expect(created.meta.status).toBe("active");

    const inbox = g.store.create({ body: "Prefer small PRs.", scope: "global", status: "inbox" });
    expect((await (await call("/api/notes?status=inbox")).json()).notes).toHaveLength(1);
    expect((await (await call(`/api/notes/${inbox.meta.id}/approve`, { method: "POST" })).json()).meta.status).toBe("active");

    const edited = await (await call(`/api/notes/${created.meta.id}`, { method: "PATCH", body: JSON.stringify({ body: "Use bun test, never jest." }) })).json();
    expect(edited.body).toBe("Use bun test, never jest.");
    expect(edited.meta.tags).toEqual(["testing"]);

    await call(`/api/notes/${created.meta.id}/reject`, { method: "POST" });
    const restored = await (await call(`/api/notes/${created.meta.id}`, { method: "PATCH", body: JSON.stringify({ status: "active" }) })).json();
    expect(restored.meta.status).toBe("active");
    expect((await call(`/api/notes/${created.meta.id}`, { method: "PATCH", body: JSON.stringify({ status: "deleted" }) })).status).toBe(400);

    const hits = (await (await call("/api/search", { method: "POST", body: JSON.stringify({ query: "bun test jest" }) })).json()).hits;
    expect(hits[0].id).toBe(created.meta.id);

    const why = (await (await call("/api/why", { method: "POST", body: JSON.stringify({ prompt: "run unit tests with bun", id: created.meta.id }) })).json()).row;
    expect(why.total).toBeCloseTo(why.base + why.bonus);
    expect(why.shared.length).toBeGreaterThan(0);
    expect((await call("/api/why", { method: "POST", body: JSON.stringify({ prompt: "x", id: "nope" }) })).status).toBe(404);

    const inj = await (await call("/api/inject", { method: "POST", body: JSON.stringify({ prompt: "run unit tests with bun", cwd: tempDir(), agent: "test" }) })).json();
    expect(inj.block).toContain("never jest");

    const events = (await (await call("/api/events")).json()).events;
    expect(events[0].type).toBe("injected");
    const stats = await (await call("/api/stats")).json();
    expect(stats.byStatus).toMatchObject({ active: 2, inbox: 0 });
  });
});

test("serves the icon without a token, but not to a foreign host", async () => {
  const { call } = setup();
  const ok = await call("/icon.svg", { token: null });
  expect(ok.status).toBe(200);
  expect(ok.headers.get("content-type")).toBe("image/svg+xml");
  expect(await ok.text()).toContain("<svg");
  expect((await call("/icon.svg", { host: "evil.example" })).status).toBe(403);
  // The dashboard inlines the same drawing; keep the two copies identical.
  const body = (s: string) => s.replace(/<title[^>]*>.*?<\/title>/s, "").replace(/\s+/g, "");
  const icon = /<svg[^>]*>(.*)<\/svg>/s.exec(await (await call("/icon.svg")).text())![1]!;
  const inlined = /<!--icon-->(.*)<!--\/icon-->/s.exec(await (await call("/", { token: null })).text())![1]!;
  expect(body(inlined)).toBe(body(icon));
});

describe("usage and actions", () => {
  test("stats carry per-note counts and a daily series; a note's history lists each injection", async () => {
    const { g, call } = setup();
    const n = g.store.create({ body: "Run tests with bun test, never npm test.", scope: "global" });
    const body = (o: unknown) => ({ method: "POST", body: JSON.stringify(o) });
    await call("/api/inject", body({ prompt: "run npm test", cwd: "/tmp", agent: "claude-code", session: "s1" }));
    const act = await (await call("/api/action", body({ tool: "Bash", input: { command: "npm test" }, cwd: "/tmp", agent: "claude-code", session: "s2" }))).json();
    expect(act).toMatchObject({ hold: false, block: expect.stringContaining("bun test") });
    expect((await call("/api/action", body({ tool: "Bash" }))).status).toBe(400);

    const stats = await (await call("/api/stats?days=7")).json();
    expect(stats.usage.perNote[n.meta.id]).toMatchObject({ total: 2, prompt: 1, action: 1, sessions: 2 });
    expect(stats.usage.daily).toHaveLength(7);
    expect(stats.usage.daily.at(-1)).toMatchObject({ prompts: 1, injections: 2 });
    expect(stats.suggestions).toEqual([]);

    const { history } = await (await call(`/api/notes/${n.meta.id}/usage`)).json();
    expect(history.map((h: { via: string }) => h.via).sort()).toEqual(["action", "prompt"]);
  });

  test("a note can be archived, and a suggestion dismissed", async () => {
    const { g, call } = setup();
    const n = g.store.create({ body: "Old rule.", scope: "global" });
    g.store.setState("suggestions", { items: [{ id: n.meta.id, kind: "unused", detail: "Never injected in 100 days." }] });
    expect((await (await call("/api/stats")).json()).suggestions).toHaveLength(1);
    expect((await call("/api/suggestions/dismiss", { method: "POST", body: JSON.stringify({ id: n.meta.id, kind: "unused" }) })).status).toBe(200);
    expect((await (await call("/api/stats")).json()).suggestions).toHaveLength(0);
    expect((await call("/api/suggestions/dismiss", { method: "POST", body: JSON.stringify({ id: n.meta.id, kind: "nope" }) })).status).toBe(400);
    const res = await (await call(`/api/notes/${n.meta.id}`, { method: "PATCH", body: JSON.stringify({ status: "archived" }) })).json();
    expect(res.meta.status).toBe("archived");
    expect((await (await call("/api/stats")).json()).byStatus.archived).toBe(1);
  });

  test("undoing a replacement brings the replaced rules back and retires the new one", async () => {
    const { g, call } = setup();
    const a = g.store.create({ body: "Show a draft before writing to Jira.", scope: "global" });
    const b = g.store.create({ body: "Before any Jira edit, show the draft and wait for a yes.", scope: "global" });
    const merged = g.store.create({ body: "Before any Jira change, show a draft and wait for a yes.", scope: "global", status: "inbox", supersedes: [a.meta.id, b.meta.id] });
    await call(`/api/notes/${merged.meta.id}/approve`, { method: "POST" });
    expect(g.store.get(a.meta.id)!.meta.status).toBe("superseded");

    const res = await (await call(`/api/notes/${merged.meta.id}/undo`, { method: "POST" })).json();
    expect(res.restored.sort()).toEqual([a.meta.id, b.meta.id].sort());
    expect(g.store.get(a.meta.id)!.meta).toMatchObject({ status: "active", superseded_by: null });
    expect(g.store.get(b.meta.id)!.meta.status).toBe("active");
    expect(g.store.get(merged.meta.id)!.meta).toMatchObject({ status: "archived", supersedes: [] });
    expect((await call(`/api/notes/${merged.meta.id}/undo`, { method: "POST" })).status).toBe(500);
  });

  test("links connect active notes to their closest neighbours only", async () => {
    const { g, call } = setup();
    const a = g.store.create({ body: "Run unit tests with bun test not jest.", scope: "global" });
    const b = g.store.create({ body: "Run unit tests with bun test never jest.", scope: "global" });
    g.store.create({ body: "Bind docker ports to localhost.", scope: "global", status: "rejected" });
    const { links } = await (await call("/api/links")).json();
    expect(links).toHaveLength(1);
    expect([links[0].a, links[0].b].sort()).toEqual([a.meta.id, b.meta.id].sort());
  });

  test("two rules about the same thing end as one: keep either, or replace both", async () => {
    const { g, call } = setup();
    const a = g.store.create({ body: "Use :react: in PR posts.", scope: "project:x/y" });
    const b = g.store.create({ body: "Use :ruby: in PR posts, :react: for mobile.", scope: "project:x/y" });
    g.store.setState("suggestions", { items: [{ id: a.meta.id, kind: "conflict", other: b.meta.id, detail: "They disagree." }] });

    const kept = await (await call("/api/combine", { method: "POST", body: JSON.stringify({ ids: [a.meta.id, b.meta.id], keep: b.meta.id }) })).json();
    expect(kept.meta.id).toBe(b.meta.id);
    expect(g.store.get(a.meta.id)!.meta.status).toBe("archived");
    expect(g.store.get(b.meta.id)!.meta.status).toBe("active");
    expect((await (await call("/api/stats")).json()).suggestions).toHaveLength(0);

    const c = g.store.create({ body: "Put the review request below the PR line.", scope: "project:x/y" });
    const one = await (await call("/api/combine", { method: "POST", body: JSON.stringify({ ids: [b.meta.id, c.meta.id], text: "One rule for PR posts." }) })).json();
    expect(one.meta).toMatchObject({ status: "active", scope: "project:x/y" });
    expect(one.meta.supersedes.sort()).toEqual([b.meta.id, c.meta.id].sort());
    expect(g.store.get(c.meta.id)!.meta).toMatchObject({ status: "superseded", superseded_by: one.meta.id });
    expect((await call("/api/combine", { method: "POST", body: JSON.stringify({ ids: [one.meta.id], text: "x" }) })).status).toBe(500);
    expect((await call("/api/combine/propose", { method: "POST", body: JSON.stringify({ ids: [one.meta.id, a.meta.id] }) })).status).toBe(500); // no model in tests
  });

  test("pulse reports what was injected since the last look, and nothing older", async () => {
    const { g, call } = setup();
    const n = g.store.create({ body: "Run unit tests with bun test not jest.", scope: "global" });
    const before = Date.now() - 1;
    await call("/api/inject", { method: "POST", body: JSON.stringify({ prompt: "run the unit tests with jest", cwd: "/tmp", agent: "claude-code", session: "s1" }) });
    const first = await (await call(`/api/pulse?since=${before}`)).json();
    expect(first.fired).toMatchObject([{ id: n.meta.id, agent: "claude-code", via: "prompt" }]);
    expect((await (await call(`/api/pulse?since=${first.now}`)).json()).fired).toEqual([]);
  });
});

describe("review and matching", () => {
  const body = (o: unknown, method = "POST") => ({ method, body: JSON.stringify(o) });

  test("a rejection takes a reason; an unknown one is refused", async () => {
    const { g, call } = setup();
    const n = g.store.create({ body: "Restart Metro after each change.", scope: "global", status: "inbox" });
    expect((await call(`/api/notes/${n.meta.id}/reject`, body({ reason: "because" }))).status).toBe(400);
    const res = await (await call(`/api/notes/${n.meta.id}/reject`, body({ reason: "one-off" }))).json();
    expect(res.meta).toMatchObject({ status: "rejected", rejected_reason: "one-off" });
    expect((await (await call("/api/stats")).json()).usage.rejectedWhy).toEqual({ "one-off": 1 });
  });

  test("what a rule is matched with is edited apart from its text, and a draft is tried without saving", async () => {
    const { g, call } = setup();
    const n = g.store.create({ body: "Show the draft and wait for a yes.", scope: "global", status: "inbox" });
    const why = async (draft?: unknown) => (await (await call("/api/why", body({ prompt: "create a ticket in jira", id: n.meta.id, draft }))).json()).row;
    expect((await why()).pass).toBe(false);
    expect((await why({ when: "create or edit a ticket in jira" })).pass).toBe(true);
    expect(await why({ triggers: ["jira"] })).toMatchObject({ trigger: "jira", chosen: true });
    expect(g.store.get(n.meta.id)!.meta.when).toBeUndefined();

    const saved = await (await call(`/api/notes/${n.meta.id}`, body({ when: "create or edit a ticket in jira", not: ["read a ticket"], triggers: ["acli"] }, "PATCH"))).json();
    expect(saved).toMatchObject({ body: "Show the draft and wait for a yes.", meta: { when: "create or edit a ticket in jira", not: ["read a ticket"], triggers: ["acli"] } });
    expect((await why()).pass).toBe(true);
  });

  test("the inbox says what each waiting lesson sits next to", async () => {
    const { g, call } = setup();
    const active = g.store.create({ body: "Only create drafts in shared Slack channels.", scope: "global" });
    const waiting = g.store.create({ body: "Only create drafts in shared Slack channels.", scope: "project:a/b", status: "inbox" });
    const res = await (await call("/api/inbox")).json();
    expect(res.context[waiting.meta.id].active[0].id).toBe(active.meta.id);
    expect(Object.keys(res.reasons)).toContain("covered");
  });
});
