import { expect, test } from "bun:test";
import { ConfigSchema, Garuna } from "@zure-garuna/core";
import { FakeEmbedder, tempDir } from "../../core/src/testing";
import { renderScreen } from "./tui";

const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

test("renders tabs with counts, list and details; strips control chars from notes", () => {
  const g = Garuna.open({ config: ConfigSchema.parse({ storePath: tempDir() }), embedder: new FakeEmbedder(), llm: null });
  g.store.create({ body: "Prefer small PRs.", scope: "global", status: "inbox" });
  g.store.create({ body: "Evil \x1b[2Jtext", scope: "project:a/b", status: "inbox" });
  g.store.create({ body: "Use bun test.", scope: "global" });
  const notes = g.store.list().notes;

  const list = strip(renderScreen({ tab: 0, cursor: 0, detail: false, message: "" }, notes, 100, 20));
  expect(list).toContain("Inbox (2)");
  expect(list).toContain("Active (1)");
  expect(list).toContain("◖◗ Zure Garuna");
  expect(list).toContain("Prefer small PRs.");
  expect(list).not.toContain("Use bun test.");
  expect(renderScreen({ tab: 0, cursor: 0, detail: false, message: "" }, notes, 100, 20)).not.toContain("\x1b[2J");

  const detail = strip(renderScreen({ tab: 1, cursor: 0, detail: true, message: "" }, notes, 100, 20));
  expect(detail).toContain("Use bun test.");
  expect(detail).toContain("scope");
  expect(detail.split("\n")).toHaveLength(20);
});

test("shows how often each note was injected, and can sort by it", async () => {
  const { usageByNote } = await import("@zure-garuna/core");
  const g = Garuna.open({ config: ConfigSchema.parse({ storePath: tempDir() }), embedder: new FakeEmbedder(), llm: null });
  g.store.create({ body: "Rarely needed rule.", scope: "global" });
  const often = g.store.create({ body: "Often needed rule.", scope: "global" });
  for (const session of ["a", "b", "c"]) g.store.log({ type: "injected", agent: "claude-code", session, hits: [{ id: often.meta.id, score: 0.9 }] });
  const notes = g.store.list().notes;
  const usage = usageByNote(g.store);

  const list = strip(renderScreen({ tab: 1, cursor: 0, detail: false, message: "", byUse: true }, notes, 100, 20, usage)).split("\n");
  const row = (text: string) => list.findIndex((l) => l.includes(text));
  expect(list[row("Often needed rule.")]).toContain("3×");
  expect(list[row("Rarely needed rule.")]).toContain("0×");
  expect(row("Often needed rule.")).toBeLessThan(row("Rarely needed rule."));
  expect(list.at(-1)).toContain("s sort (most injected)");

  const detail = strip(renderScreen({ tab: 1, cursor: 0, detail: true, message: "", byUse: true }, notes, 100, 20, usage));
  expect(detail).toContain("3 times (7 days: 3, 30 days: 3) in 3 sessions");
  expect(strip(renderScreen({ tab: 4, cursor: 0, detail: false, message: "" }, notes, 120, 20))).toContain("Archived (0)");
});
