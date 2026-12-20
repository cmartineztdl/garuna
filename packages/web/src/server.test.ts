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
