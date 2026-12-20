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
