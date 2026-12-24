import { Garuna, type NoteUsage, REJECT_REASONS, type Status, type StoredNote, usageByNote } from "@zure-garuna/core";

const TABS: Status[] = ["inbox", "active", "superseded", "rejected", "archived"];
const ESC = "\x1b[";
const c = {
  dim: (s: string) => `${ESC}2m${s}${ESC}22m`,
  bold: (s: string) => `${ESC}1m${s}${ESC}22m`,
  inv: (s: string) => `${ESC}7m${s}${ESC}27m`,
  green: (s: string) => `${ESC}32m${s}${ESC}39m`,
  yellow: (s: string) => `${ESC}33m${s}${ESC}39m`,
  red: (s: string) => `${ESC}31m${s}${ESC}39m`,
  // The icon's materials, in 256 colours: grey stone, oak, moss.
  stone: (s: string) => `${ESC}38;5;245m${s}${ESC}39m`,
  wood: (s: string) => `${ESC}38;5;137m${s}${ESC}39m`,
  moss: (s: string) => `${ESC}38;5;107m${s}${ESC}39m`,
  onWood: (s: string) => `${ESC}48;5;137m${ESC}38;5;232m${s}${ESC}39m${ESC}49m`,
};

/** The mark in two characters: a stone hemisphere and a wooden one. */
export const MARK = c.stone("◖") + c.wood("◗");

/** Strips control characters so note text can never inject terminal escapes. */
const clean = (s: string) => s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").replace(/\s+/g, " ");

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of clean(text).split(" ")) {
    if ((line + " " + word).trim().length > width) {
      if (line) out.push(line);
      line = word.slice(0, width);
    } else line = (line + " " + word).trim();
  }
  if (line) out.push(line);
  return out;
}

export interface TuiState {
  tab: number;
  cursor: number;
  detail: boolean;
  message: string;
  /** Order the list by how often each note was injected. */
  byUse?: boolean;
  /** The note being rejected, while the reason is asked for. */
  asking?: string;
}

/** The question after `r`: one key per reason, enter for none. */
export const REJECT_PROMPT = `why? ${REJECT_REASONS.map((r, i) => `${i + 1} ${r}`).join(" · ")} · enter no reason · esc cancel`;

/** Notes of the current tab, in display order. */
function tabItems(state: TuiState, notes: StoredNote[], usage: Record<string, NoteUsage>): StoredNote[] {
  const items = notes.filter((n) => n.meta.status === TABS[state.tab]);
  return state.byUse ? [...items].sort((a, b) => (usage[b.meta.id]?.total ?? 0) - (usage[a.meta.id]?.total ?? 0)) : items;
}

/** Pure render: state + notes → screen text (tested without a terminal). */
export function renderScreen(state: TuiState, notes: StoredNote[], cols: number, rows: number, usage: Record<string, NoteUsage> = {}): string {
  const tabs = TABS.map((t, i) => {
    const label = ` ${t[0]!.toUpperCase()}${t.slice(1)} (${notes.filter((n) => n.meta.status === t).length}) `;
    return i === state.tab ? c.onWood(label) : c.stone(label);
  }).join(" ");
  const lines = [` ${MARK} ${c.bold("Zure Garuna")}  ${tabs}`, ""];
  const items = tabItems(state, notes, usage);
  const width = Math.max(20, cols - 4);

  if (state.detail && items[state.cursor]) {
    const n = items[state.cursor]!;
    lines.push(...wrap(n.body, width).map((l) => "  " + l), "");
    const s = n.meta.source;
    const u = usage[n.meta.id];
    for (const [k, v] of [
      ["injected", u ? `${u.total} times (7 days: ${u.d7}, 30 days: ${u.d30}) in ${u.sessions} sessions · last ${u.last.slice(0, 10)}` : n.meta.status === "active" ? "never" : ""],
      ["routes", u ? `prompt ${u.prompt} · action ${u.action} · session start ${u.session}` : ""],
      ["why", n.meta.reason ?? ""],
      ["turned down", n.meta.rejected_reason ?? ""],
      ["when", n.meta.when ?? ""],
      ["triggers", (n.meta.triggers ?? []).join(", ")],
      ["kind", n.meta.kind ?? ""],
      ["expires", n.meta.expires ?? ""],
      ["id", n.meta.id],
      ["scope", n.meta.scope],
      ["status", n.meta.status],
      ["tags", n.meta.tags.join(", ")],
      ["confidence", n.meta.confidence.toFixed(2)],
      ["source", [s.agent, s.project, s.session, s.date].filter(Boolean).join(" · ")],
      ["supersedes", n.meta.supersedes.join(", ")],
      ["superseded by", n.meta.superseded_by ?? ""],
      ["file", n.path],
    ])
      if (v) lines.push(`  ${c.stone(String(k).padEnd(14))}${clean(String(v))}`);
  } else if (items.length === 0) {
    lines.push(c.dim("  Nothing here."));
  } else {
    const visible = Math.max(1, rows - 5);
    const start = Math.min(Math.max(0, state.cursor - Math.floor(visible / 2)), Math.max(0, items.length - visible));
    items.slice(start, start + visible).forEach((n, i) => {
      const idx = start + i;
      const scope = n.meta.scope.padEnd(18).slice(0, 18);
      const text = clean(n.body).slice(0, Math.max(10, width - 31));
      // How many times the note reached an agent, so unused and overused rules stand out.
      const used = `${usage[n.meta.id]?.total ?? 0}×`.padStart(6);
      lines.push(idx === state.cursor ? c.inv(`› ${used} ${scope} ${text}`) : `  ${c.wood(used)} ${c.stone(scope)} ${text}`);
    });
  }
  while (lines.length < rows - 2) lines.push("");
  const keys = state.detail
    ? "esc back · a approve · r reject · x archive · u restore · q quit"
    : `←/→ tab · ↑/↓ move · enter details · s sort (${state.byUse ? "most injected" : "newest"}) · a approve · r reject · x archive · u restore · q quit`;
  lines.push(state.asking ? c.wood(" " + REJECT_PROMPT) : state.message ? c.wood(" " + clean(state.message)) : "", c.dim(" " + keys));
  return lines.slice(0, rows).join("\n");
}

export async function runTui(g: Garuna = Garuna.open({ llm: null })): Promise<void> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Error("garuna tui needs an interactive terminal");
  const state: TuiState = { tab: 0, cursor: 0, detail: false, message: "" };
  let notes = g.store.list().notes.reverse();
  let usage = usageByNote(g.store);

  const draw = () => {
    const items = tabItems(state, notes, usage);
    state.cursor = Math.min(state.cursor, Math.max(0, items.length - 1));
    stdout.write(`${ESC}H${ESC}2J` + renderScreen(state, notes, stdout.columns ?? 80, stdout.rows ?? 24, usage));
  };
  const reload = () => {
    notes = g.store.list().notes.reverse();
    usage = usageByNote(g.store);
  };
  const current = () => tabItems(state, notes, usage)[state.cursor];

  stdout.write(`${ESC}?1049h${ESC}?25l`); // alt screen, hide cursor
  stdin.setRawMode(true);
  stdin.resume();
  const done = new Promise<void>((resolve) => {
    const quit = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write(`${ESC}?25h${ESC}?1049l`);
      stdin.off("data", onKey);
      resolve();
    };
    const act = async (fn: (id: string) => Promise<unknown>, label: string) => {
      const n = current();
      if (!n) return;
      try {
        await fn(n.meta.id);
        state.message = `${label}: ${n.body.slice(0, 60)}`;
      } catch (e) {
        state.message = (e as Error).message;
      }
      reload();
      draw();
    };
    const onKey = (buf: Buffer) => {
      const k = buf.toString();
      state.message = "";
      if (state.asking) {
        // A reason is one keypress; it is what the extractor is later shown.
        const id = state.asking;
        const reason = REJECT_REASONS[Number(k) - 1];
        state.asking = undefined;
        if (reason || k === "\r") return void act(() => g.reject(id, reason), reason ? `rejected (${reason})` : "rejected");
        return draw();
      }
      if (k === "q" || k === "\x03") return quit();
      if (k === "\x1b" || k === "\x1b[D" && state.detail) state.detail = false;
      else if (k === "\x1b[C" || k === "\t") (state.tab = (state.tab + 1) % TABS.length), (state.cursor = 0), (state.detail = false);
      else if (k === "\x1b[D") (state.tab = (state.tab + TABS.length - 1) % TABS.length), (state.cursor = 0);
      else if (k === "\x1b[B" || k === "j") state.cursor++;
      else if (k === "\x1b[A" || k === "k") state.cursor = Math.max(0, state.cursor - 1);
      else if (k === "\r") state.detail = !state.detail;
      else if (k === "s") (state.byUse = !state.byUse), (state.cursor = 0);
      else if (k === "x") return void act(async (id) => g.store.setStatus(id, "archived", { via: "tui" }), "archived");
      else if (k === "a") return void act((id) => g.approve(id), "approved");
      else if (k === "r") state.asking = current()?.meta.id;
      else if (k === "u") return void act(async (id) => g.store.setStatus(id, "active", { via: "tui" }), "restored");
      draw();
    };
    stdin.on("data", onKey);
    stdout.on("resize", draw);
  });
  draw();
  await done;
}
