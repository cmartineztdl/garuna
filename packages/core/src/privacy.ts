import { resolve, sep } from "node:path";

/** True if cwd is inside a denylisted path. Entries are path prefixes or globs. */
export function isDenied(cwd: string, denylist: string[]): boolean {
  const p = resolve(cwd);
  for (const entry of denylist) {
    if (/[*?[]/.test(entry)) {
      const g = new Bun.Glob(entry);
      // Match the dir itself or any ancestor (so /work/** style and /work/* both cover subdirs).
      let d = p;
      while (true) {
        if (g.match(d)) return true;
        const up = resolve(d, "..");
        if (up === d) break;
        d = up;
      }
    } else {
      const base = resolve(entry);
      if (p === base || p.startsWith(base.endsWith(sep) ? base : base + sep)) return true;
    }
  }
  return false;
}

const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED:private-key]"],
  [/\b(?:sk-ant-|sk-proj-|sk-)[A-Za-z0-9_-]{20,}/g, "[REDACTED:api-key]"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, "[REDACTED:github-token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, "[REDACTED:github-token]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[REDACTED:slack-token]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:aws-key]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED:google-key]"],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, "[REDACTED:stripe-key]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED:jwt]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, "$1[REDACTED:credentials]@"],
  // key=value / "key": "value" style secrets
  [
    /\b((?:api[_-]?key|secret|token|passw(?:or)?d|pwd|auth|access[_-]?key|private[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi,
    "$1[REDACTED]",
  ],
];

function entropy(s: string): number {
  const f = new Map<string, number>();
  for (const c of s) f.set(c, (f.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of f.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
}

/** Removes likely secrets. Conservative: false positives are fine, leaks are not. */
export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  // Long high-entropy tokens with mixed classes (generic secrets, hashes of keys).
  out = out.replace(/[A-Za-z0-9+/_=-]{32,}/g, (tok) =>
    /[a-z]/.test(tok) && /[A-Z]/.test(tok) && /\d/.test(tok) && entropy(tok) > 4.0 ? "[REDACTED:high-entropy]" : tok,
  );
  return out;
}
