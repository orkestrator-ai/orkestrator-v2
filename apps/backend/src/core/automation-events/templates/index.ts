import { AGENT_PLATFORM_LABELS, AGENT_PLATFORMS } from "@orkestrator/protocol/agent-platforms";
import type { AutomationTemplate } from "@orkestrator/protocol/automation-templates";

// The ready-made automations. Data only: each is a trigger and an action
// anyone could put together by hand, with places left open. What an event
// means stays in its source. Its own entry point, imported only by the
// composition root. How to add one is in `docs/architecture/automations.md`.

/** Starting limits for watching something that is worked on over and over. */
const WATCH_LIMITS = { withoutProgress: 10, failedReads: 8, quietMinutes: 15 };

export const AUTOMATION_TEMPLATES: readonly AutomationTemplate[] = [
  {
    id: "watch-pull-request",
    label: "Watch this pull request",
    description:
      "Tells the agent tab that opened a pull request when a required check fails, with the failed part of the log, and when it conflicts with its base branch. Choose one pull request, which is watched until it is merged or closed, or a whole project to watch every pull request in it.",
    name: "Watch pull requests",
    inputs: [
      {
        kind: "field",
        name: "pullRequest",
        label: "Pull request",
        description: "The pull request to watch, by its GitHub address",
        event: "pr.checks-failed",
        field: "pullRequest",
        optional: true,
        empty: "Every pull request in the project",
      },
      {
        kind: "field",
        name: "project",
        label: "Project",
        description: "The project whose pull requests are all watched",
        event: "pr.checks-failed",
        field: "project",
        unless: "pullRequest",
      },
    ],
    on: {
      events: [
        {
          event: "pr.checks-failed",
          where: { pullRequest: { $input: "pullRequest" }, project: { $input: "project" } },
        },
        {
          event: "pr.conflicts",
          where: { pullRequest: { $input: "pullRequest" }, project: { $input: "project" } },
        },
      ],
      repeat: true,
      until: [
        {
          $if: "pullRequest",
          event: "pr.merged",
          where: { pullRequest: { $input: "pullRequest" } },
        },
        {
          $if: "pullRequest",
          event: "pr.closed",
          where: { pullRequest: { $input: "pullRequest" } },
        },
      ],
      limits: WATCH_LIMITS,
    },
    action: {
      kind: "tell",
      to: { kind: "event", role: "opener" },
      message:
        "A pull request you opened needs work. What happened is below. Find the cause, fix it on the same branch and push. If your change did not cause it, say so instead of changing unrelated code.",
    },
  },
  {
    id: "agents-finished",
    label: "Tell me when all of these agents finish",
    description:
      "Waits until every agent you choose has stopped working, then tells you once. With a time limit it tells you when that runs out, and which agents had not finished.",
    name: "Agents finished",
    inputs: [
      {
        kind: "field",
        name: "agents",
        label: "Agents",
        description: "The agent tabs to wait for",
        event: "turn.ended",
        field: "session",
        many: true,
      },
      {
        kind: "minutes",
        name: "minutes",
        label: "Tell me anyway after (minutes)",
        description: "Minutes to wait at most",
        optional: true,
        empty: "Keep waiting",
      },
    ],
    on: {
      events: [{ event: "turn.ended", where: { session: { $input: "agents" } } }],
      wait: "all",
      deadlineMinutes: { $input: "minutes" },
    },
    action: {
      kind: "tell",
      to: { kind: "owner" },
      message: "You asked to be told when these agents finish.",
    },
  },
  {
    id: "launch-after-merge",
    label: "When this pull request merges, launch an environment",
    description:
      "Launches an environment with an agent and your prompt once the pull request is merged. It starts from the newest commit of the project's base branch.",
    name: "After merge",
    inputs: [
      {
        kind: "field",
        name: "pullRequest",
        label: "Pull request",
        description: "The pull request to wait for, by its GitHub address",
        event: "pr.merged",
        field: "pullRequest",
      },
      {
        kind: "field",
        name: "project",
        label: "Launch in project",
        description: "The project to launch in",
        event: "pr.merged",
        field: "project",
      },
      {
        kind: "choice",
        name: "agent",
        label: "Agent",
        description: "Which agent to start",
        choices: AGENT_PLATFORMS.map((value) => ({ value, label: AGENT_PLATFORM_LABELS[value] })),
        initial: "claude",
      },
      {
        kind: "choice",
        name: "type",
        label: "Runs in",
        description: "Where the environment runs",
        choices: [
          { value: "local", label: "A local worktree" },
          { value: "container", label: "A container" },
        ],
        initial: "local",
      },
      {
        kind: "text",
        name: "prompt",
        label: "Prompt",
        description: "What the agent should do",
      },
    ],
    on: { events: [{ event: "pr.merged", where: { pullRequest: { $input: "pullRequest" } } }] },
    action: {
      kind: "launch",
      projectId: { $input: "project" },
      agent: { $input: "agent" },
      type: { $input: "type" },
      prompt: { $input: "prompt" },
    },
  },
];
