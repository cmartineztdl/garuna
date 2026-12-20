import { expect, test } from "bun:test";
import { InjectionCache, toTurns } from "./plugin";

test("toTurns keeps user text and assistant text parts, strips injected memory", () => {
  expect(
    toTurns([
      { type: "user", text: "run the tests" },
      { type: "assistant", content: [{ type: "reasoning", text: "hmm" }, { type: "text", text: "Running jest" }, { type: "tool" }] },
      { type: "synthetic", text: "ignored" },
      { type: "user", text: "<garuna-memory>- x</garuna-memory>no, use bun test" },
      { type: "user", text: "please" },
    ]),
  ).toEqual([
    { role: "user", text: "run the tests" },
    { role: "assistant", text: "Running jest" },
    { role: "user", text: "no, use bun test\nplease" },
  ]);
});

test("injection cache is per session and bounded", () => {
  const c = new InjectionCache();
  c.set("a", "A");
  expect(c.get("a")).toBe("A");
  expect(c.get("b")).toBe("");
  for (let i = 0; i < 600; i++) c.set(`s${i}`, "x");
  expect(c.get("a")).toBe("");
});

test("toTurns summarises shell and edit actions and marks refused tool calls", () => {
  expect(
    toTurns([
      { type: "user", text: "add lodash" },
      {
        type: "assistant",
        content: [
          { type: "tool", name: "bash", state: { status: "error", input: { command: "npm install lodash" }, error: { type: "PermissionRejected", message: "user rejected" } } },
          { type: "tool", name: "read", state: { status: "completed", input: { filePath: "/x/package.json" } } },
          { type: "tool", name: "edit", state: { status: "completed", input: { filePath: "/x/src/a.ts" } } },
        ],
      },
      { type: "user", text: "we use bun here" },
    ]),
  ).toEqual([
    { role: "user", text: "add lodash" },
    { role: "assistant", text: "[ran: npm install lodash]\n[user rejected the tool call]\n[edited /x/src/a.ts]" },
    { role: "user", text: "we use bun here" },
  ]);
});
