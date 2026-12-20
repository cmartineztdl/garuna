import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigSchema, Garuna } from "@zure-garuna/core";
import { FakeEmbedder, tempDir } from "../../core/src/testing";
import { handleHook } from "./hooks";
import { ACTION_MATCHER, EVENTS, updateSettingsFile, withGaruna, withoutGaruna } from "./settings";

describe("settings merge", () => {
  const user = {
    model: "opus",
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "my-own-hook.sh" }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }],
    },
  };

  test("adds garuna hooks without touching user hooks, idempotently", () => {
    const once = withGaruna(user);
    const twice = withGaruna(once);
    expect(twice).toEqual(once);
    expect(once.hooks!.UserPromptSubmit).toHaveLength(2);
    expect(once.hooks!.UserPromptSubmit![0]!.hooks[0]!.command).toBe("my-own-hook.sh");
    // The user's own PreToolUse hook stays first and untouched; ours is added after it.
    expect(once.hooks!.PreToolUse).toHaveLength(2);
    expect(once.hooks!.PreToolUse![0]).toEqual(user.hooks.PreToolUse[0]!);
    expect(once.hooks!.PreToolUse![1]!.matcher).toBe(ACTION_MATCHER);
    expect(once.model).toBe("opus");
  });

  test("uninstall restores the original", () => {
    expect(withoutGaruna(withGaruna(user))).toEqual(user);
    expect(withoutGaruna(withGaruna({}))).toEqual({});
  });

  test("file update is atomic and keeps a backup", () => {
    const p = join(tempDir(), "settings.json");
    updateSettingsFile(p, (s) => withGaruna(s));
    const { backup } = updateSettingsFile(p, (s) => withoutGaruna(s));
    expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({});
    expect(JSON.parse(readFileSync(backup!, "utf8")).hooks.SessionEnd).toHaveLength(1);
  });
});

describe("hooks", () => {
  afterEach(() => {
    delete process.env.GARUNA_SKIP;
  });

  const config = ConfigSchema.parse({ storePath: tempDir(), retrieval: { minScore: 0.2, smallPoolMinScore: 0.2, calMin: 1 } });
  const g = Garuna.open({ config, embedder: new FakeEmbedder(), llm: null });
  g.store.create({ body: "Use bun test for unit tests.", scope: "global" });

  test("user-prompt-submit returns additionalContext JSON", async () => {
    const out = await handleHook("user-prompt-submit", { prompt: "run unit tests with bun", cwd: tempDir() }, { config, garuna: () => g });
    const parsed = JSON.parse(out);
    expect(parsed.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(parsed.hookSpecificOutput.additionalContext).toContain("Use bun test");
  });

  test("no hits → empty output", async () => {
    expect(await handleHook("user-prompt-submit", { prompt: "zzz qqq", cwd: tempDir() }, { config, garuna: () => g })).toBe("");
  });

  test("GARUNA_SKIP short-circuits (recursion guard)", async () => {
    process.env.GARUNA_SKIP = "1";
    expect(await handleHook("user-prompt-submit", { prompt: "run unit tests with bun" }, { config, garuna: () => g })).toBe("");
  });

  test("errors never escape", async () => {
    const out = await handleHook("user-prompt-submit", { prompt: "x" }, {
      config,
      garuna: () => {
        throw new Error("boom");
      },
    });
    expect(out).toBe("");
    expect(readFileSync(join(config.storePath, "logs", "garuna.log"), "utf8")).toContain("boom");
  });
});

describe("session-start sweep", () => {
  test("records the session and spawns learning for an idle, unlearned one", async () => {
    const { writeFileSync, utimesSync } = await import("node:fs");
    const { trackSession } = await import("@zure-garuna/core");
    const config = ConfigSchema.parse({ storePath: tempDir() });
    const g = Garuna.open({ config, embedder: new FakeEmbedder(), llm: null });
    const dir = tempDir();
    const killed = join(dir, "killed.jsonl");
    writeFileSync(killed, "{}");
    const hourAgo = (Date.now() - 3600_000) / 1000;
    utimesSync(killed, hourAgo, hourAgo);
    trackSession(g.store, { agent: "claude-code", session: "killed", transcript: killed, cwd: dir }, Date.now() - 3600_000);

    const spawned: string[][] = [];
    await handleHook("session-start", { session_id: "now", transcript_path: join(dir, "now.jsonl"), cwd: dir }, { config, garuna: () => g, spawn: (a) => spawned.push(a) });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toEqual(expect.arrayContaining(["learn", "--session", "killed", "--transcript", killed]));
    expect(g.store.getState("pending-claude-code-now")).toMatchObject({ session: "now", cwd: dir });
  });
});

test("session-start shows the user what was learned, and gives the model the always-rules", async () => {
  const config = ConfigSchema.parse({ storePath: tempDir() });
  const g = Garuna.open({ config, embedder: new FakeEmbedder(), llm: null });
  const deps = { config, garuna: () => g, spawn: () => {} };
  expect(await handleHook("session-start", { source: "startup", cwd: tempDir() }, deps)).toBe(""); // first run sets the marker
  g.store.create({ body: "Answer in Spanish.", scope: "global", tags: ["always"], source: { agent: "opencode" } });
  const out = JSON.parse(await handleHook("session-start", { source: "startup", cwd: tempDir() }, deps));
  expect(out.systemMessage).toBe("Zure Garuna learned 1 rule since your last session: 1 active.");
  expect(out.hookSpecificOutput).toMatchObject({ hookEventName: "SessionStart", additionalContext: expect.stringContaining("Answer in Spanish.") });
  // After compaction: rules again, no repeated notice.
  expect(JSON.parse(await handleHook("session-start", { source: "compact", cwd: tempDir() }, deps)).systemMessage).toBeUndefined();
});

describe("memory at action time", () => {
  const config = ConfigSchema.parse({ storePath: tempDir(), retrieval: { minScore: 0.2, smallPoolMinScore: 0.2, calMin: 1 } });
  const g = Garuna.open({ config, embedder: new FakeEmbedder(), llm: null });
  g.store.create({ body: "Run tests with bun test, never npm test.", scope: "global" });
  g.store.create({ body: "Keep every Slack message brief and informal.", scope: "global" });
  const deps = { config, garuna: () => g };

  test("a shell command gets the rule as context, with no permission decision", async () => {
    const out = JSON.parse(await handleHook("pre-tool-use", { tool_name: "Bash", tool_input: { command: "npm test" }, cwd: tempDir(), session_id: "s" }, deps));
    expect(out.hookSpecificOutput).toEqual({ hookEventName: "PreToolUse", additionalContext: expect.stringContaining("bun test") });
  });

  test("an outward call is denied once with the rule, then goes through", async () => {
    const input = { tool_name: "mcp__slack__slack_send_message", tool_input: { message: "A long formal Slack message to everyone" }, cwd: tempDir(), session_id: "s" };
    const out = JSON.parse(await handleHook("pre-tool-use", input, deps));
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("brief and informal");
    expect(await handleHook("pre-tool-use", input, deps)).toBe("");
  });

  test("nothing relevant, other tools, or the feature off → no output", async () => {
    expect(await handleHook("pre-tool-use", { tool_name: "Bash", tool_input: { command: "ls -la" }, cwd: tempDir() }, deps)).toBe("");
    expect(await handleHook("pre-tool-use", { tool_name: "Read", tool_input: { file_path: "/x" }, cwd: tempDir() }, deps)).toBe("");
    const off = ConfigSchema.parse({ storePath: config.storePath, actions: { enabled: false } });
    expect(await handleHook("pre-tool-use", { tool_name: "Bash", tool_input: { command: "npm test" }, cwd: tempDir() }, { config: off, garuna: () => g })).toBe("");
  });
});

describe("learning during a session", () => {
  const setup = () => {
    const config = ConfigSchema.parse({ storePath: tempDir(), learn: { midSession: { everyMinutes: 20 } } });
    const g = Garuna.open({ config, embedder: new FakeEmbedder(), llm: null });
    const spawned: string[][] = [];
    return { g, spawned, deps: { config, garuna: () => g, spawn: (a: string[]) => void spawned.push(a) } };
  };
  const input = { session_id: "s", transcript_path: "/tmp/s.jsonl", cwd: tempDir() };

  test("stop learns at most every N minutes, and keeps the session recorded", async () => {
    const { g, spawned, deps } = setup();
    await handleHook("stop", input, deps); // first sight of the session: starts the clock
    expect(spawned).toHaveLength(0);
    g.store.setState("mid-claude-code-s", { at: Date.now() - 21 * 60_000 });
    await handleHook("stop", input, deps);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toEqual(expect.arrayContaining(["learn", "--session", "s", "--keep"]));
    await handleHook("stop", input, deps); // the clock was reset
    expect(spawned).toHaveLength(1);
  });

  test("the clock starts when the session does", async () => {
    const { g, spawned, deps } = setup();
    const { trackSession } = await import("@zure-garuna/core");
    trackSession(g.store, { agent: "claude-code", session: "s", transcript: input.transcript_path, cwd: input.cwd }, Date.now() - 30 * 60_000);
    await handleHook("stop", input, deps);
    expect(spawned).toHaveLength(1);
  });

  test("before compaction it always learns; off or denied never does", async () => {
    const { spawned, deps } = setup();
    await handleHook("pre-compact", input, deps);
    expect(spawned).toHaveLength(1);
    const off = ConfigSchema.parse({ storePath: tempDir(), learn: { midSession: { enabled: false } } });
    await handleHook("pre-compact", input, { ...deps, config: off });
    const denied = ConfigSchema.parse({ storePath: tempDir(), privacy: { denylist: [input.cwd] } });
    await handleHook("pre-compact", input, { ...deps, config: denied });
    expect(spawned).toHaveLength(1);
  });
});

test("hooks.json and the settings.json merge install the same hooks", () => {
  const plugin = JSON.parse(readFileSync(join(import.meta.dir, "..", "hooks", "hooks.json"), "utf8")).hooks;
  const merged = withGaruna({}).hooks!;
  expect(Object.keys(plugin)).toEqual(EVENTS.map((e) => e.event));
  expect(plugin).toEqual(merged);
});

test("past sessions are listed newest first with the directory they ran in", async () => {
  const { mkdirSync, writeFileSync, utimesSync } = await import("node:fs");
  const { listClaudeSessions } = await import("./history");
  const root = tempDir();
  mkdirSync(join(root, "-Users-x-proj"));
  const a = join(root, "-Users-x-proj", "aaa.jsonl");
  const b = join(root, "-Users-x-proj", "bbb.jsonl");
  writeFileSync(a, `${JSON.stringify({ type: "summary" })}\n${JSON.stringify({ type: "user", cwd: "/Users/x/proj" })}\n`);
  writeFileSync(b, "not json\n");
  writeFileSync(join(root, "-Users-x-proj", "notes.txt"), "x");
  const old = (Date.now() - 10 * 86_400_000) / 1000;
  utimesSync(b, old, old);
  expect(listClaudeSessions({ root })).toMatchObject([{ session: "aaa", cwd: "/Users/x/proj" }, { session: "bbb", cwd: "" }]);
  expect(listClaudeSessions({ root, sinceMs: Date.now() - 86_400_000 })).toHaveLength(1);
  expect(listClaudeSessions({ root: join(root, "missing") })).toEqual([]);
});
