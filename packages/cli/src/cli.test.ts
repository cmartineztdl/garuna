import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Store } from "@zure-garuna/core";
import { tempDir } from "../../core/src/testing";

const ENTRY = join(import.meta.dir, "index.ts");

function setup() {
  const dir = tempDir();
  const store = join(dir, "store");
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ storePath: store, extractor: { provider: "none" } }));
  return { dir, store: new Store(store), env: { ...process.env, GARUNA_CONFIG: config, GARUNA_STORE: "", CLAUDECODE: "" } };
}

async function run(args: string[], env: Record<string, string | undefined>, stdin?: string) {
  const env2 = Object.fromEntries(Object.entries(env).filter(([, v]) => v)) as Record<string, string>;
  const p = Bun.spawn(["bun", ENTRY, ...args], { env: env2, stdout: "pipe", stderr: "pipe", stdin: stdin ? new TextEncoder().encode(stdin) : "ignore" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

describe("cli", () => {
  test("version and help", async () => {
    const { env } = setup();
    expect((await run(["--version"], env)).out.trim()).toMatch(/^\d+\.\d+\.\d+$/);
    expect((await run(["help"], env)).out).toContain("garuna stats".replace("garuna ", ""));
  });

  test("list, inbox and show read the store", async () => {
    const { env, store } = setup();
    const a = store.create({ body: "Use bun test.", scope: "global" });
    store.create({ body: "Maybe prefer tabs.", scope: "global", status: "inbox" });
    const list = await run(["list", "--json"], env);
    expect(JSON.parse(list.out).map((n: { body: string }) => n.body)).toEqual(["Use bun test.", "Maybe prefer tabs."]);
    expect((await run(["inbox"], env)).out).toContain("Maybe prefer tabs.");
    expect((await run(["show", a.meta.id.slice(-6)], env)).out).toContain("Use bun test.");
  });

  test("stats summarises the event log", async () => {
    const { env, store } = setup();
    const a = store.create({ body: "Use bun test.", scope: "global" });
    store.log({ type: "injected", agent: "claude-code", hits: [{ id: a.meta.id, score: 0.9 }] });
    const st = JSON.parse((await run(["stats", "--json", "--days", "7"], env)).out);
    expect(st).toMatchObject({ days: 7, prompts: 1, promptsWithHits: 1 });
    expect((await run(["stats"], env)).out).toContain("Most injected");
  });

  test("unknown commands fail; hooks never do", async () => {
    const { env } = setup();
    expect((await run(["nope"], env)).code).not.toBe(0);
    const hook = await run(["hook", "claude", "user-prompt-submit"], { ...env, GARUNA_CONFIG: "/nonexistent/dir/x.json", GARUNA_STORE: "/dev/null/x" }, "{not json");
    expect(hook.code).toBe(0);
    expect((await run(["hook", "claude", "user-prompt-submit"], { ...env, GARUNA_SKIP: "1" }, JSON.stringify({ prompt: "hi" }))).out).toBe("");
  });
});
