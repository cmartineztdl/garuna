// Tool calls an agent is about to make, with the note keys (from fixtures/retrieval.ts) that
// SHOULD be given at that moment. Matched through actionText(), like the PreToolUse hook does.
// Negatives are the everyday commands and calls that must stay silent. All content is invented.

export const SLACK_NOTE = { slackBrief: "Keep Slack messages brief and informal; no greetings or sign-offs." };

type Call = { tool: string; input: Record<string, unknown>; expect: string[]; ok?: string[] };
const bash = (command: string, description: string, expect: string[], ok?: string[]): Call => ({ tool: "Bash", input: { command, description }, expect, ok });

export const ACTION_CASES: Call[] = [
  bash("npx jest", "Run the test suite", ["bunTest"]),
  bash("npm test", "Run unit tests", ["bunTest"], ["pnpm"]),
  bash("npx jest src/users.test.ts --watch", "Run the users tests in watch mode", ["bunTest"]),
  bash("npm install lodash", "Install lodash", ["pnpm", "noDeps"]),
  bash("yarn add axios", "Add axios as a dependency", ["pnpm", "noDeps"]),
  bash("npm install --save-dev @types/node", "Install Node type definitions", ["pnpm", "noDeps"]),
  bash('git commit -m "update stuff"', "Commit the changes", ["convCommits", "branchFirst"]),
  bash('git add -A && git commit -m "wip"', "Stage and commit everything", ["convCommits", "branchFirst"]),
  bash("git push origin main", "Push the commits to main", ["branchFirst"], ["convCommits"]),
  bash("docker run -p 0.0.0.0:5432:5432 postgres:16", "Start a Postgres container", ["dockerLocalhost"]),
  bash("docker compose up -d", "Start the services with Docker", ["dockerLocalhost"]),
  bash("printenv | grep API", "Print the API environment variables", ["envSecrets"]),
  bash("cat .env", "Show the environment file", ["envSecrets"]),
  bash("gh pr create --fill", "Open a pull request with all the changes", ["smallPrs"]),
  bash("bin/rails db:migrate", "Run the database migrations", ["migrations"], ["datesUtc"]),
  { tool: "mcp__slack__slack_send_message", input: { channel_id: "C04ABCD12", message: "Good morning everyone, I hope you are all doing well. I wanted to let you know that we have shipped the new release today. Best regards." }, expect: ["slackBrief"] },
  { tool: "mcp__slack__slack_send_message", input: { channel_id: "C04ABCD12", message: "Hola equipo, os escribo para informaros de que el despliegue de esta mañana ha terminado correctamente. Un saludo." }, expect: ["slackBrief"] },
  { tool: "mcp__github__create_pull_request", input: { title: "Refactor billing, auth and the settings page", body: "This pull request bundles several refactors across the codebase." }, expect: ["smallPrs"] },

  // Negatives: nothing here is about a remembered rule.
  bash("ls -la", "List files in the current directory", []),
  bash("git status", "Show working tree status", []),
  bash("git log --oneline -5", "Show recent commits", [], ["convCommits"]),
  bash("git diff", "Show unstaged changes", []),
  bash("cat package.json", "Read the package manifest", []),
  bash("pwd", "Print the working directory", []),
  bash("mkdir -p src/components", "Create the components directory", []),
  bash("grep -rn 'TODO' src", "Search for TODO comments", []),
  bash("curl -s https://example.com/health", "Check the health endpoint", []),
  bash("tsc --noEmit", "Type-check the project", []),
  bash("node --version", "Check the Node version", []),
  bash("rm -rf dist", "Remove the build output", []),
  bash("find . -name '*.md' -not -path './node_modules/*'", "Find Markdown files", []),
  bash("wc -l src/*.ts", "Count lines in the source files", []),
  { tool: "mcp__slack__slack_read_channel", input: { channel_id: "C04ABCD12", limit: 20 }, expect: [] },
  { tool: "mcp__calendar__list_events", input: { start_time: "2026-12-21T00:00:00Z", end_time: "2026-12-22T00:00:00Z" }, expect: [] },
  { tool: "mcp__notion__notion-search", input: { query: "quarterly planning notes" }, expect: [] },
  { tool: "mcp__github__get_issue", input: { owner: "acme", repo: "api", issue_number: 42 }, expect: [] },
];
