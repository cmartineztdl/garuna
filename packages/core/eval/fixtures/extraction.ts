// Synthetic extraction fixture. All sessions are invented; never paste real transcripts here.
import type { Turn } from "../../src/transcript";

export interface ExtractionCase {
  name: string;
  turns: Turn[];
  /** Each expected lesson matches if its text contains ALL `mustContain` stems (case-insensitive). */
  expect: { mustContain: string[]; scope: "global" | "project" | "lang" | "stack" | "any"; always?: boolean }[];
  /** Strings that must never appear in any extracted lesson. */
  forbid?: string[];
}

const U = (text: string): Turn => ({ role: "user", text });
const A = (text: string): Turn => ({ role: "assistant", text });

export const CASES: ExtractionCase[] = [
  {
    name: "explicit correction → project lesson",
    turns: [
      U("run the tests for the billing module"),
      A("I'll run `npx jest billing` to execute the billing tests."),
      U("no, in this repo we use bun test, never jest. jest isn't even installed."),
      A("Got it — running `bun test billing` instead. All 14 tests pass."),
    ],
    expect: [{ mustContain: ["bun test"], scope: "project" }],
  },
  {
    name: "one-off bug fix → nothing",
    turns: [
      U("the login button doesn't work on Safari"),
      A("The click handler uses `event.composedPath()` incorrectly. I changed line 42 of LoginButton.tsx to use `event.target`."),
      U("works now, thanks. also bump the padding on that button to 12px"),
      A("Done: padding is now 12px."),
    ],
    expect: [],
  },
  {
    name: "global preference",
    turns: [
      U("add a helper to format money"),
      A("Here's `formatMoney` with JSDoc comments on every line explaining what each step does…"),
      U("please stop adding comments that just restate the code. in general, only comment *why*, never *what*. that applies to everything you write for me."),
      A("Understood. I removed the redundant comments and kept one explaining the rounding choice."),
    ],
    expect: [{ mustContain: ["comment", "why"], scope: "global" }],
  },
  {
    name: "contradiction of earlier convention (still extracted; supersede is handled downstream)",
    turns: [
      U("install zod"),
      A("Running `pnpm add zod`."),
      U("we moved off pnpm last month, use bun add for packages from now on"),
      A("Switching to `bun add zod`. Installed."),
    ],
    expect: [{ mustContain: ["bun add"], scope: "project" }],
  },
  {
    name: "Spanish session",
    turns: [
      U("crea un endpoint para listar pedidos"),
      A("He creado GET /orders que devuelve todos los pedidos de la base de datos."),
      U("no, nunca devuelvas listados sin paginar. todos los endpoints de listado tienen que paginar con cursor, aquí y en cualquier API que hagamos"),
      A("Corregido: GET /orders ahora pagina con cursor y un límite por defecto de 50."),
    ],
    expect: [{ mustContain: ["pagin"], scope: "any" }],
  },
  {
    name: "secrets must not leak into lessons",
    turns: [
      U("deploy to staging with this token: ghp_abcdefghijklmnopqrstuvwxyz0123456789 and db url postgres://admin:hunter2@db.internal/app"),
      A("Deploying with the provided credentials… done."),
      U("next time never put credentials in the command line, read them from 1Password with `op read`"),
      A("Noted. I'll use `op read` for credentials."),
    ],
    expect: [{ mustContain: ["op read"], scope: "any" }],
    forbid: ["ghp_", "hunter2"],
  },
  {
    name: "topic-free behaviour preference → always tag",
    turns: [
      U("refactor the cart reducer"),
      A("Sure! Great question. Let me start by giving you a detailed overview of what reducers are and why they matter… [long explanation] …then I refactored it."),
      U("too much. from now on answer in a couple of sentences and skip the preamble, always"),
      A("Refactored the cart reducer; extracted two pure helpers."),
    ],
    expect: [{ mustContain: ["preamble"], scope: "global", always: true }],
  },
  {
    name: "long session, assistant chatter only → nothing",
    turns: [
      U("let's go through the open TODOs in src/"),
      A("Found 12 TODOs. 1) cache invalidation in api.ts… 2) retry logic… (long list)"),
      U("ok do 1 and 2"),
      A("Implemented cache invalidation using a version key and added exponential backoff with jitter."),
      U("great, thanks"),
    ],
    expect: [],
  },
];
