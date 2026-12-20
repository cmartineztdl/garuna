import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigSchema, Garuna } from "@zure-garuna/core";
import { FakeEmbedder, tempDir } from "../../core/src/testing";
import { handleHook } from "./hooks";
import { updateSettingsFile, withGaruna, withoutGaruna } from "./settings";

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
    expect(once.hooks!.PreToolUse).toEqual(user.hooks.PreToolUse);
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
