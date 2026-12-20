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
