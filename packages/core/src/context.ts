import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface ProjectContext {
  root: string;
  project: string; // slug, e.g. "acme/api"
  langs: string[];
  stacks: string[];
}

/** Walks up to the git root (or returns cwd). */
export function findRoot(cwd: string): string {
  let d = resolve(cwd);
  while (true) {
    if (existsSync(join(d, ".git"))) return d;
    const up = dirname(d);
    if (up === d) return resolve(cwd);
    d = up;
  }
}

/** owner/repo from a git remote URL; null if unparseable. */
export function slugFromRemote(url: string): string | null {
  const m = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1]!.toLowerCase() : null;
}

function readOriginUrl(root: string): string | null {
  // Read .git/config directly: no subprocess on the hot path.
  let gitDir = join(root, ".git");
  try {
    if (!existsSync(join(gitDir, "config"))) {
      // worktree / submodule: .git is a file "gitdir: <path>"
      const ptr = readFileSync(gitDir, "utf8").match(/gitdir:\s*(.+)/)?.[1]?.trim();
      if (!ptr) return null;
      gitDir = resolve(root, ptr);
      const common = join(gitDir, "commondir");
      if (existsSync(common)) gitDir = resolve(gitDir, readFileSync(common, "utf8").trim());
    }
    const cfg = readFileSync(join(gitDir, "config"), "utf8");
    return cfg.match(/\[remote "origin"\][^[]*?url\s*=\s*(\S+)/)?.[1] ?? null;
  } catch {
    return null;
  }
}

const MANIFESTS: [file: string, lang: string, stack?: (root: string) => string[]][] = [
  ["package.json", "typescript", nodeStacks],
  ["Gemfile", "ruby", (r) => (fileHas(join(r, "Gemfile"), /['"]rails['"]/) ? ["rails"] : [])],
  ["go.mod", "go"],
  ["Cargo.toml", "rust"],
  ["pyproject.toml", "python", pyStacks],
  ["requirements.txt", "python"],
  ["composer.json", "php", (r) => (fileHas(join(r, "composer.json"), /laravel\/framework/) ? ["laravel"] : [])],
  ["pom.xml", "java"],
  ["build.gradle", "java"],
  ["build.gradle.kts", "kotlin"],
  ["mix.exs", "elixir"],
  ["Package.swift", "swift"],
];

function fileHas(p: string, re: RegExp): boolean {
  try {
    return re.test(readFileSync(p, "utf8"));
  } catch {
    return false;
  }
}

function nodeStacks(root: string): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const out: string[] = [];
    for (const [dep, stack] of [
      ["react", "react"],
      ["next", "nextjs"],
      ["vue", "vue"],
      ["svelte", "svelte"],
      ["express", "express"],
      ["@nestjs/core", "nestjs"],
    ] as const)
      if (dep in deps) out.push(stack);
    if (existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb"))) out.push("bun");
    return out;
  } catch {
    return [];
  }
}

function pyStacks(root: string): string[] {
  const p = join(root, "pyproject.toml");
  return [
    ...(fileHas(p, /django/i) ? ["django"] : []),
    ...(fileHas(p, /fastapi/i) ? ["fastapi"] : []),
  ];
}

export function detectContext(cwd: string): ProjectContext {
  const root = findRoot(cwd);
  const url = readOriginUrl(root);
  const project = (url && slugFromRemote(url)) || basename(root).toLowerCase();
  const langs = new Set<string>();
  const stacks = new Set<string>();
  for (const [file, lang, st] of MANIFESTS) {
    if (!existsSync(join(root, file))) continue;
    langs.add(lang);
    for (const s of st?.(root) ?? []) stacks.add(s);
  }
  if (langs.has("typescript") && !existsSync(join(root, "tsconfig.json")) && !fileHas(join(root, "package.json"), /"(typescript|@types\/bun|@types\/node)"/)) {
    langs.delete("typescript");
    langs.add("javascript");
  }
  return { root, project, langs: [...langs], stacks: [...stacks] };
}

/** Scopes eligible for injection in this context. */
export function scopesFor(ctx: ProjectContext): string[] {
  return ["global", ...ctx.langs.map((l) => `lang:${l}`), ...ctx.stacks.map((s) => `stack:${s}`), `project:${ctx.project}`];
}
