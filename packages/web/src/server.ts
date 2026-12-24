import { existsSync, readFileSync } from "node:fs";
import { computeStats, dismissSuggestion, ensureToken, Garuna, noteHistory, readSuggestions, REJECT_REASON_TEXT, type Status, STATUSES, type StoredNote } from "@zure-garuna/core";

const HTML_PATH = new URL("./dashboard.html", import.meta.url);
const ICON_PATH = new URL("./garuna.svg", import.meta.url);

export interface ServeOptions {
  port?: number;
  quiet?: boolean;
}

const PAGES = /^\/(?:inbox|usage|retired|activity|list(?:\/[0-9A-Za-z_-]+)?|rule\/[0-9A-Za-z_-]+)?$/;

const json = (data: unknown, status = 200) => Response.json(data, { status });
const err = (status: number, message: string) => json({ error: message }, status);

function view(n: StoredNote) {
  const { path: _p, mtimeMs: _m, hash: _h, ...rest } = n;
  return rest;
}

function readEvents(path: string, limit: number): unknown[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  return lines
    .slice(-limit)
    .reverse()
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
}

/** Builds the request handler (exported for tests). */
export function createHandler(g: Garuna, token: string, port: number) {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const html = () => readFileSync(HTML_PATH, "utf8").replace("__GARUNA_TOKEN__", token);

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    // DNS-rebinding guard: only answer to our own loopback host names.
    if (!allowedHosts.has(req.headers.get("host") ?? "")) return err(403, "bad host");
    if (url.pathname === "/api/health") return json({ ok: true, store: g.config.storePath });
    if (PAGES.test(url.pathname) && req.method === "GET")
      return new Response(html(), {
        headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'self' 'unsafe-inline'; connect-src 'self'", "x-frame-options": "DENY" },
      });
    if (url.pathname === "/icon.svg" && req.method === "GET")
      return new Response(readFileSync(ICON_PATH), { headers: { "content-type": "image/svg+xml", "cache-control": "max-age=3600" } });
    if (!url.pathname.startsWith("/api/")) return err(404, "not found");
    if (req.headers.get("x-garuna-token") !== token) return err(401, "missing or bad token");

    try {
      const body = req.method === "GET" ? {} : ((await req.json().catch(() => ({}))) as Record<string, any>);
      const m = /^\/api\/notes\/([0-9A-Za-z_-]+)(?:\/(approve|reject|usage|undo))?$/.exec(url.pathname);

      if (url.pathname === "/api/inject" && req.method === "POST") {
        if (typeof body.prompt !== "string" || typeof body.cwd !== "string") return err(400, "prompt and cwd required");
        const session = typeof body.session === "string" ? body.session : undefined;
        return json({ block: await g.inject({ prompt: body.prompt, cwd: body.cwd, agent: String(body.agent ?? "unknown"), session, dedupe: body.dedupe === true }) });
      }
      if (url.pathname === "/api/action" && req.method === "POST") {
        if (typeof body.tool !== "string" || typeof body.cwd !== "string") return err(400, "tool and cwd required");
        return json(await g.injectAction({ tool: body.tool, input: body.input, cwd: body.cwd, agent: String(body.agent ?? "unknown"), session: typeof body.session === "string" ? body.session : undefined }));
      }
      if (url.pathname === "/api/session/reset" && req.method === "POST") {
        if (typeof body.session !== "string") return err(400, "session required");
        g.resetSession(body.session);
        return json({ ok: true });
      }
      if (url.pathname === "/api/notes" && req.method === "GET") {
        const status = url.searchParams.get("status");
        const notes = g.store.list().notes.filter((n) => !status || n.meta.status === status);
        return json({ notes: notes.reverse().map(view) });
      }
      if (url.pathname === "/api/notes" && req.method === "POST") {
        if (typeof body.body !== "string" || !body.body.trim()) return err(400, "body required");
        const n = g.store.create({ body: body.body.trim(), scope: String(body.scope ?? "global"), tags: Array.isArray(body.tags) ? body.tags.map(String) : [], source: { agent: "dashboard", date: new Date().toISOString().slice(0, 10) } });
        return json(view(n), 201);
      }
      if (m && m[2] === "usage" && req.method === "GET") return json({ history: noteHistory(g.store, m[1]!) });
      if (m && m[2] === "undo" && req.method === "POST") return json(await g.undoReplace(m[1]!));
      if (url.pathname === "/api/combine/propose" && req.method === "POST") {
        if (!Array.isArray(body.ids) || body.ids.length < 2) return err(400, "ids required");
        return json({ text: await g.proposeCombined(body.ids.map(String)) });
      }
      if (url.pathname === "/api/combine" && req.method === "POST") {
        if (!Array.isArray(body.ids) || (typeof body.keep !== "string" && typeof body.text !== "string")) return err(400, "ids and keep or text required");
        return json(view(await g.combine(body.ids.map(String), typeof body.keep === "string" ? { keep: body.keep } : { text: body.text })));
      }
      // What was just put into an agent's context, for the dashboard to light up as it happens.
      // The log is shared by every garuna process, so cold hooks and other agents show too.
      if (url.pathname === "/api/pulse" && req.method === "GET") {
        const since = Number(url.searchParams.get("since")) || Date.now();
        const fired = g.store
          .events(since)
          .filter((e) => e.type === "injected" && Date.parse(String(e.ts)) > since && Array.isArray(e.hits))
          .flatMap((e) => (e.hits as { id: string }[]).map((hit) => ({ id: hit.id, ts: e.ts, agent: e.agent, via: e.via ?? "prompt" })));
        return json({ now: Date.now(), fired });
      }
      if (url.pathname === "/api/tidy" && req.method === "POST") {
        const res = await g.tidy();
        return json({ expired: res.expired.length, suggestions: res.suggestions.length, proposals: res.proposals.filter((p) => p.id).length });
      }
      if (url.pathname === "/api/links" && req.method === "GET") return json({ links: await g.links() });
      if (url.pathname === "/api/inbox" && req.method === "GET") return json({ context: await g.inboxContext(), reasons: REJECT_REASON_TEXT });
      if (m && m[2] && m[2] !== "usage" && req.method === "POST") {
        if (m[2] === "reject" && body.reason !== undefined && !(String(body.reason) in REJECT_REASON_TEXT)) return err(400, "bad reason");
        const n = m[2] === "approve" ? await g.approve(m[1]!) : await g.reject(m[1]!, body.reason === undefined ? undefined : String(body.reason));
        return json(view(n));
      }
      if (m && req.method === "GET") {
        const n = g.store.get(m[1]!);
        return n ? json(view(n)) : err(404, "not found");
      }
      if (m && req.method === "PATCH") {
        if (!g.store.get(m[1]!)) return err(404, "not found");
        if (body.status !== undefined && !STATUSES.includes(body.status)) return err(400, "bad status");
        const strings = (v: unknown) => (Array.isArray(v) ? v.map(String) : undefined);
        await g.edit(m[1]!, { body: typeof body.body === "string" ? body.body : undefined, scope: typeof body.scope === "string" ? body.scope : undefined, tags: strings(body.tags), when: typeof body.when === "string" ? body.when : undefined, examples: strings(body.examples), not: strings(body.not), triggers: strings(body.triggers) }, "dashboard");
        if (body.status) g.store.setStatus(m[1]!, body.status as Status, { via: "dashboard" });
        return json(view(g.store.get(m[1]!)!));
      }
      if (url.pathname === "/api/search" && req.method === "POST") {
        if (typeof body.query !== "string") return err(400, "query required");
        const hits = await g.search(body.query, { statuses: ["active", "inbox"], limit: 20 });
        return json({ hits: hits.map((h) => ({ id: h.note.id, score: h.score })) });
      }
      // How one rule scores for a prompt: the dashboard's "try a prompt". Nothing is logged.
      if (url.pathname === "/api/why" && req.method === "POST") {
        if (typeof body.prompt !== "string" || !body.prompt.trim() || typeof body.id !== "string") return err(400, "prompt and id required");
        const note = g.store.get(body.id);
        if (!note) return err(404, "not found");
        // `draft`: what the rule would be matched with, tried before it is saved.
        const d = (body.draft && typeof body.draft === "object" ? body.draft : {}) as Record<string, unknown>;
        const strings = (v: unknown) => (Array.isArray(v) ? v.map(String).slice(0, 12) : undefined);
        const draft = Object.fromEntries(Object.entries({ when: typeof d.when === "string" ? d.when : undefined, examples: strings(d.examples), not: strings(d.not), triggers: strings(d.triggers) }).filter(([, v]) => v !== undefined));
        const row = await g.explainNote(body.prompt, note.meta.id, draft);
        const r = g.config.retrieval;
        return json({ row: row && { cos: row.cos, base: row.base, bonus: row.bonus, shared: row.shared, total: row.z, need: row.need, pass: row.pass, chosen: row.chosen, far: row.cos < r.minScore, trigger: row.trigger, blocked: row.blocked === true } });
      }
      if (url.pathname === "/api/events" && req.method === "GET") {
        return json({ events: readEvents(g.store.eventsPath, Math.min(Number(url.searchParams.get("limit") ?? 200), 2000)) });
      }
      if (url.pathname === "/api/suggestions/dismiss" && req.method === "POST") {
        if (typeof body.id !== "string" || (body.kind !== "unused" && body.kind !== "graduate" && body.kind !== "conflict")) return err(400, "id and kind required");
        dismissSuggestion(g.store, body.id, body.kind);
        return json({ ok: true });
      }
      if (url.pathname === "/api/stats" && req.method === "GET") {
        const { notes, errors } = g.store.list();
        const byStatus = Object.fromEntries(STATUSES.map((s) => [s, notes.filter((n) => n.meta.status === s).length]));
        const scopes = [...new Set(notes.map((n) => n.meta.scope))].sort();
        const usage = computeStats(g.store, Number(url.searchParams.get("days") ?? 30), Date.now(), g.config.costs);
        return json({ byStatus, scopes, errors, storePath: g.config.storePath, embedding: g.embedder.modelId, usage, suggestions: readSuggestions(g.store), tidy: { auto: g.config.tidy.auto, at: g.store.getState<{ at: number }>("tidy-mark")?.at ?? null } });
      }
      return err(404, "not found");
    } catch (e) {
      return err(500, (e as Error).message);
    }
  };
}

/** Starts the server. Resolves to null if another garuna server already owns the port. */
export async function serve(opts: ServeOptions = {}): Promise<{ url: string; stop: () => void } | null> {
  const g = Garuna.open();
  const port = opts.port ?? g.config.server.port;
  const token = ensureToken(g.config);
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({ hostname: "127.0.0.1", port, fetch: createHandler(g, token, port) });
  } catch (e) {
    if ((e as { code?: string }).code === "EADDRINUSE") {
      g.close();
      return null;
    }
    throw e;
  }
  // Warm the embedding model so the first hook call is fast.
  g.embedder.embed(["warmup"], "query").catch(() => {});
  const url = `http://127.0.0.1:${port}/`;
  if (!opts.quiet) console.log(`garuna dashboard → ${url}`);
  return {
    url,
    stop: () => {
      server.stop();
      g.close();
    },
  };
}
