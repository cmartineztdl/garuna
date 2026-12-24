import type { Relation } from "../../src";

/** A new lesson, the rules it is compared with, and what the judge should say about each. Synthetic. */
export interface JudgeCase {
  neu: string;
  olds: { text: string; expect: Relation }[];
}

export const JUDGE_CASES: JudgeCase[] = [
  // Additions to a rule: a detail, an exception, a stricter condition, the reason.
  { neu: "Before any Jira write, show the full draft and wait for an explicit yes; answers to refinement questions do not count as approval.", olds: [{ text: "Before creating or editing a Jira ticket, show the draft and wait for the user's yes.", expect: "refines" }] },
  { neu: "Run the unit tests with bun test, and pass --bail in CI.", olds: [{ text: "Run the unit tests with bun test, not jest.", expect: "refines" }] },
  { neu: "Never force-push to main, except to remove a leaked secret, and ask first even then.", olds: [{ text: "Never force-push to main.", expect: "refines" }] },
  { neu: "Keep Slack messages short, and in #incidents start with the severity.", olds: [{ text: "Keep Slack messages brief and to the point.", expect: "refines" }] },
  { neu: "Do not edit token.ts because the mobile app imports the same file.", olds: [{ text: "Do not edit token.ts.", expect: "refines" }] },
  { neu: "Ask before adding a dependency, and never add one that has no types.", olds: [{ text: "Ask before adding new dependencies.", expect: "refines" }] },
  // The same rule in other words.
  { neu: "Use bun test to run the tests; jest is not used here.", olds: [{ text: "Run the unit tests with bun test, not jest.", expect: "duplicate" }] },
  { neu: "Don't push with --force to the main branch.", olds: [{ text: "Never force-push to main.", expect: "duplicate" }] },
  { neu: "Check with the user before you add any new dependency.", olds: [{ text: "Ask before adding new dependencies.", expect: "duplicate" }] },
  { neu: "Write commit messages following Conventional Commits.", olds: [{ text: "Use Conventional Commits for every commit message.", expect: "duplicate" }] },
  // Following the new one means not following the old one.
  { neu: "Always answer in English.", olds: [{ text: "Always answer in Spanish.", expect: "contradicts" }] },
  { neu: "Install packages with bun.", olds: [{ text: "Install packages with pnpm.", expect: "contradicts" }] },
  { neu: "Commit straight to main; do not open pull requests in this repository.", olds: [{ text: "Never commit to main: open a pull request for every change.", expect: "contradicts" }] },
  { neu: "Send Slack messages yourself without asking.", olds: [{ text: "Only create Slack drafts; the user sends every message.", expect: "contradicts" }] },
  // Same tool or topic, another situation: these must stay separate rules.
  { neu: "Read Jira comments with acli view --fields comment, not comment list.", olds: [{ text: "Before creating or editing a Jira ticket, show the draft and wait for the user's yes.", expect: "unrelated" }] },
  { neu: "In the OPS Jira project use Story as the issue type.", olds: [{ text: "In acli, give the assignee as an account ID, never @me.", expect: "unrelated" }] },
  { neu: "Run the end-to-end tests against the staging database, never production.", olds: [{ text: "Run the unit tests with bun test, not jest.", expect: "unrelated" }] },
  { neu: "Use only real Slack permalinks in notes; never build links by hand.", olds: [{ text: "Keep Slack messages brief and to the point.", expect: "unrelated" }] },
  { neu: "Squash commits before merging a pull request.", olds: [{ text: "Use Conventional Commits for every commit message.", expect: "unrelated" }] },
  { neu: "Never print the values in config/secrets.env.", olds: [{ text: "Do not edit the project's .env file; tell the user which line to change.", expect: "unrelated" }] },
  { neu: "Shut down the simulators when the test that needed them ends.", olds: [{ text: "Run at most two heavy local processes at the same time.", expect: "unrelated" }] },
  { neu: "Before publishing a PR, run the review skill and fix its findings.", olds: [{ text: "Never merge or approve a PR opened by the release bot.", expect: "unrelated" }] },
  // Several neighbours at once, as learn() sends them.
  {
    neu: "Before any Jira write, show the draft and wait for a yes, also for comments and transitions.",
    olds: [
      { text: "Before creating or editing a Jira ticket, show the draft and wait for the user's yes.", expect: "refines" },
      { text: "If the Jira ticket already exists, add the missing information instead of creating a new one.", expect: "unrelated" },
      { text: "Read Jira comments with acli view --fields comment, not comment list.", expect: "unrelated" },
    ],
  },
  {
    neu: "Install packages with bun.",
    olds: [
      { text: "Install packages with pnpm.", expect: "contradicts" },
      { text: "Ask before adding new dependencies.", expect: "unrelated" },
      { text: "Use bun to install packages.", expect: "duplicate" },
    ],
  },
];
