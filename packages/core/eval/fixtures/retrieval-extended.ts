// Extended retrieval fixture (Phase 2). Adds what the base set does not exercise:
// a cluster of similar rules (testing), follow-up prompts that only make sense after
// the previous one, more cross-language pairs, harder negatives, and ~75 distractor
// notes so the store has over 100 notes. All content is invented.
// `ok` lists notes that may be injected without counting as noise (genuinely borderline).

export const CLUSTER_NOTES: Record<string, string> = {
  testFirstBug: "When fixing a bug, first write a failing test that reproduces it.",
  testFilesNextTo: "Put test files next to the code they test, named *.test.ts.",
  noDbMocks: "Don't mock the database in integration tests; run them against the test database.",
  snapshotTests: "Avoid snapshot tests for UI components; assert on visible text and accessible roles.",
  flakyRetries: "Never add retries to make a flaky test pass; find and fix the race instead.",
};

// Rules from domains no test prompt touches. Some share vocabulary with prompts on purpose.
export const DISTRACTORS: string[] = [
  "Set resource requests and limits on every Kubernetes container.",
  "Pin Helm chart versions; never deploy a chart from the latest tag.",
  "Use Terraform modules from the internal registry instead of copying resources.",
  "Tag every AWS resource with owner and cost-center.",
  "In Rust, prefer `thiserror` for library errors and `anyhow` only in binaries.",
  "In Rust, avoid `unwrap()` outside tests; propagate with `?`.",
  "In Swift, mark view models `@MainActor`.",
  "In Kotlin, prefer data classes for DTOs.",
  "Use structured JSON logs with a request id field.",
  "Never log at error level for expected client mistakes; use warn.",
  "Export Prometheus metrics with snake_case names and a unit suffix.",
  "Every alert must link to a runbook.",
  "GraphQL resolvers must use DataLoader to avoid N+1 queries.",
  "Never expose internal database ids in GraphQL; use global ids.",
  "Cache HTTP responses with ETags rather than fixed max-age for user data.",
  "Invalidate Redis cache keys by prefix version, never with KEYS *.",
  "Use CSS logical properties (margin-inline) for RTL support.",
  "Animations must respect prefers-reduced-motion.",
  "Images need explicit width and height to avoid layout shift.",
  "Use the design-system Button; never style a raw <button>.",
  "Lazy-load routes in the React router.",
  "Use React Query for server state; keep Redux for client state only.",
  "In Vue, use the Composition API for new components.",
  "In Angular, prefer standalone components.",
  "Prefer `const` over `let`; never use `var`.",
  "Name boolean variables as questions: isReady, hasAccess.",
  "Keep functions under 40 lines; extract helpers beyond that.",
  "Use early returns instead of nested if/else.",
  "Prefer composition over inheritance for shared behaviour.",
  "Write ADRs for decisions that are hard to reverse.",
  "Update the CHANGELOG in the same pull request as the change.",
  "Use semantic versioning for every published package.",
  "Run the linter with --max-warnings 0 in CI.",
  "Format Python with ruff format, not black.",
  "In Python, type every public function signature.",
  "Use pathlib instead of os.path in Python.",
  "Prefer dataclasses over dicts for structured Python data.",
  "In Django, never call .save() in a loop; use bulk_update.",
  "Use Celery tasks with explicit retry policies.",
  "Rails: use service objects for multi-model operations.",
  "Rails: prefer `find_each` when iterating over large tables.",
  "In Go, pass context.Context as the first argument.",
  "In Go, use table-driven unit tests.",
  "Go: never start a goroutine without a way to stop it.",
  "Elixir: let it crash; supervise processes instead of rescuing.",
  "Use UUIDv7 for new primary keys.",
  "Add an index for every foreign key column.",
  "Soft-delete user data with a deleted_at column only where legally required.",
  "Encrypt personal data columns at rest.",
  "Rotate API tokens every 90 days.",
  "Use OAuth device flow for CLI logins.",
  "Rate-limit public endpoints per API key.",
  "Return RFC 7807 problem+json for API errors.",
  "Paginate list endpoints with opaque cursors.",
  "Webhooks must be signed with HMAC and verified.",
  "Make every background job idempotent.",
  "Use feature branches named type/short-description.",
  "Squash-merge pull requests into main.",
  "Request at least one review from the owning team.",
  "Keep Dockerfiles multi-stage and run as a non-root user.",
  "Pin base images by digest in Dockerfiles.",
  "Scan dependencies for vulnerabilities in CI weekly.",
  "Store secrets in the vault, never in .env files committed to git.",
  "Mobile: support dynamic type sizes.",
  "Mobile: never block the main thread with network calls.",
  "Use ISO 8601 for dates in API payloads.",
  "Money is stored as integer cents with a currency code.",
  "Use Decimal, never float, for money in Python.",
  "Show amounts with the user's locale formatting.",
  "Escribe los mensajes de error para el usuario en un tono neutro y sin culpas.",
  "Usa nombres de variables en inglés aunque los comentarios estén en español.",
  "Documenta los endpoints nuevos en el OpenAPI antes de implementarlos.",
  "Las tareas programadas deben registrar su inicio y su fin.",
  "Revisa el rendimiento con un perfil antes de optimizar.",
  "Prefiere funciones puras en la capa de dominio.",
];

type Case = { prompt: string; expect: string[]; ok?: string[]; prev?: string; category: string };

/** Key of the distractor starting with `start` (keys are d<index>). */
const d = (start: string) => {
  const i = DISTRACTORS.findIndex((x) => x.startsWith(start));
  if (i < 0) throw new Error(`no distractor starts with ${start}`);
  return `d${i}`;
};

/**
 * Distractors that genuinely apply to a base prompt: injecting them is not noise.
 * Decided from the rules' meaning, before comparing scoring methods.
 */
export const BASE_OK: Record<string, string[]> = {
  "commit these changes": [d("Update the CHANGELOG")],
  "open a pull request with all the refactors": [d("Update the CHANGELOG"), d("Squash-merge")],
  "handle the RecordNotFound error in the users controller": [d("Return RFC 7807"), d("Never log at error level"), d("Escribe los mensajes de error")],
  "the Go handler returns an error from the db call, improve the error handling": [d("Return RFC 7807"), d("Never log at error level")],
  "add postgres and redis to docker-compose": [d("Keep Dockerfiles multi-stage"), d("Pin base images")],
  "change the response shape of GET /orders in the public API": [d("Documenta los endpoints")],
  "add a column `archived_at` to the users table": [d("Soft-delete user data")],
  "style the signup form component": [d("Use the design-system Button")],
  "añade un botón de 'Guardar cambios' en la pantalla de perfil": [d("Use the design-system Button")],
};

export const EXTRA_CASES: Case[] = [
  // Cluster: several testing rules compete; the right one must stand out.
  { category: "cluster", prompt: "fix the bug where the cart total goes negative", expect: ["testFirstBug"] },
  { category: "cluster", prompt: "where should I put the tests for the new parser?", expect: ["testFilesNextTo"], ok: ["bunTest"] },
  { category: "cluster", prompt: "write an integration test for the orders repository", expect: ["noDbMocks"], ok: ["bunTest", "testFilesNextTo"] },
  { category: "cluster", prompt: "the checkout test fails randomly in CI, make it pass", expect: ["flakyRetries"], ok: ["bunTest"] },
  { category: "cluster", prompt: "add a test for the Avatar component", expect: ["snapshotTests"], ok: ["testFilesNextTo", "bunTest"] },
  { category: "cluster", prompt: "¿Cómo escribo los tests de este módulo?", expect: ["bunTest"], ok: ["testFilesNextTo", "snapshotTests", "noDbMocks"] },
  { category: "cluster", prompt: "arregla el bug del total negativo del carrito", expect: ["testFirstBug"] },
  // Follow-ups: the prompt alone carries no topic.
  { category: "followup", prev: "the migration from yesterday has the wrong default value", prompt: "just fix it in place", expect: ["migrations"] },
  { category: "followup", prev: "install axios for the http client", prompt: "yes, go ahead", expect: ["noDeps", "pnpm"] },
  { category: "followup", prev: "add the new pricing page for customers", prompt: "ok, ship it", expect: ["featureFlags"], ok: ["i18nKeys"] },
  { category: "followup", prev: "write a query that searches users by the name typed in the input", prompt: "do it", expect: ["sqlParams"] },
  { category: "followup", prev: "run the unit tests", prompt: "again please", expect: ["bunTest"] },
  { category: "followup", prev: "commit this", prompt: "sí, dale", expect: ["convCommits", "branchFirst"] },
  { category: "followup", prev: "what's the capital of Australia?", prompt: "and of Canada?", expect: [] },
  // Cross-language: prompt and rule in different languages.
  { category: "crosslang", prompt: "instala axios", expect: ["noDeps", "pnpm"] },
  { category: "crosslang", prompt: "guarda la fecha en que se creó el pedido", expect: ["datesUtc"] },
  { category: "crosslang", prompt: "sube postgres y redis al docker-compose", expect: ["dockerLocalhost"] },
  { category: "crosslang", prompt: "cambia la forma de la respuesta del endpoint público GET /orders", expect: ["apiVersioning"] },
  { category: "crosslang", prompt: "add the label text for the new settings button", expect: ["i18nKeys"] },
  { category: "crosslang", prompt: "add explanatory comments to this function", expect: ["noComments"] },
  { category: "crosslang", prompt: "escribe tests en python para el servicio de pagos", expect: ["pytestFixtures"] },
  // Harder negatives in a large store.
  { category: "negative", prompt: "translate this paragraph to French", expect: [] },
  { category: "negative", prompt: "what is 17 times 23?", expect: [] },
  { category: "negative", prompt: "explain the difference between TCP and UDP", expect: [] },
  { category: "negative", prompt: "tell me a joke about programmers", expect: [] },
  { category: "negative", prompt: "¿qué tiempo hace hoy en Madrid?", expect: [] },
  { category: "negative", prompt: "convert this list of names to uppercase", expect: [] },
];
