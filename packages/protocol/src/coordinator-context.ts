import { COORDINATOR_ACTION_GUIDANCE } from "./coordinator-actions.js";
/**
 * The context block at the head of every coordinator prompt.
 *
 * Pure: the caller does every read (repository config, checkout update, node
 * role, scheduling, open work) and passes the answers in, so the block's
 * content and size can be checked without a running service. The rules
 * themselves live in `coordinator.ts`, because tool results and the Control MCP
 * instructions repeat some of them verbatim.
 *
 * Lines that change turn to turn stay at the end of the block, so a provider's
 * prompt cache keeps the stable part in front of them.
 */
import { AGENT_CHART_SPEC_SHAPES } from "./agent-system-instructions.js";
import { COORDINATOR_AGENTS_MD_RULE } from "./agents-md-orkestrator.js";
import type { GitHubRepositoryRef } from "./github-repository.js";
import {
  STANDING_INSTRUCTION_LIMITS,
  STANDING_INSTRUCTION_TOOL,
  type CoordinatorStandingInstruction,
  type CoordinatorStandingInstructionEnd,
} from "./coordinator-standing-instruction.js";
import {
  COORDINATOR_REQUEST_ID_RULE,
  COORDINATOR_ASYNC_CONTRACT,
  COORDINATOR_CONTEXT_CLOSE_TAG,
  COORDINATOR_CONTEXT_OPEN_TAG,
  COORDINATOR_ENVIRONMENT_CHOICE_RULE,
  COORDINATOR_ENVIRONMENT_LINK_RULE,
  COORDINATOR_LAUNCH_DEFAULTS_RULE,
  COORDINATOR_MAIL_ADDRESS,
  COORDINATOR_MESSAGING_OFF_NOTE,
  COORDINATOR_PARALLEL_WORK_RULE,
  COORDINATOR_PR_RULE,
  COORDINATOR_ROUTING_RULE,
  COORDINATOR_TIMERS_AND_ACCOUNTS_RULE,
  COORDINATOR_VALIDATION_RULE,
  COORDINATOR_WORKER_PROMPT_FORMAT_RULE,
  SHOW_IMAGES_TOOL_NAME,
  coordinatorDelegationBucket,
  coordinatorStandingWorkRule,
  type CoordinatorDelegation,
  type CoordinatorWorkflowAssociation,
} from "./coordinator.js";

/** How many worker names the "Waiting on" line spells out; the rest are a count. */
export const COORDINATOR_WAITING_ON_NAMES = 3;

const MAX_LABEL_LENGTH = 60;
const MAX_PATH_LENGTH = 300;

/**
 * Text from outside the backend inside the context block (commit subjects,
 * paths, project and worker names): keep it on one line, and never let it close
 * the block.
 */
export function inlineCoordinatorContextText(value: string): string {
  return value.replace(/\s+/g, " ").replaceAll("<", "‹").trim();
}

function bounded(value: string, length: number): string {
  const text = inlineCoordinatorContextText(value);
  return text.length > length ? `${text.slice(0, length - 1).trimEnd()}…` : text;
}

/** One worker a coordinator has an open delegation on. */
export interface CoordinatorOpenWorker {
  resourceId: string;
  nodeId?: string;
  /** The name recorded on the association, when it has one. */
  recordedName?: string;
  /** It waits for an answer nobody will be woken for again. */
  needsAnswer?: true;
}

/**
 * One record of a coordinator's open work, as the "Waiting on" line counts it
 * and `list_workflows` with `openOnly` lists it. `pending` is a sure wake,
 * `ready` a pull request waiting only for its merge; the others are the counts
 * of the same name on {@link CoordinatorWaitingOn}, and a worker that waits for
 * an answer is `stopped`.
 */
export interface CoordinatorOpenWorkItem {
  associationId: string;
  standing: "pending" | "stopped" | "quiet" | "unsure" | "ready";
  /** The worker's name, when this machine knows it. */
  name?: string;
}

/** Whether this record is a request its coordinator still waits on a worker for. */
function openDelegation(association: CoordinatorWorkflowAssociation, coordinatorId: string) {
  return association.coordinatorId === coordinatorId &&
    association.delegation !== undefined &&
    coordinatorDelegationBucket(association.delegation) !== "finished"
    ? association.delegation
    : undefined;
}

/** It waits for an answer that was already reported, or is never reported. */
function delegationNeedsAnswer(
  { waiting }: CoordinatorDelegation,
  options: { waitsReported: boolean },
): boolean {
  return Boolean(waiting && (waiting.notifiedAt || !options.waitsReported));
}

/** Every open request to a worker, one per message, as `list_workflows` lists them. */
export function coordinatorOpenWorkerRecords(
  associations: readonly CoordinatorWorkflowAssociation[],
  coordinatorId: string,
  options: { waitsReported: boolean },
): Array<{ association: CoordinatorWorkflowAssociation; needsAnswer: boolean }> {
  return associations.flatMap((association) => {
    const delegation = openDelegation(association, coordinatorId);
    return delegation
      ? [{ association, needsAnswer: delegationNeedsAnswer(delegation, options) }]
      : [];
  });
}

/**
 * The name recorded for a worker. A message to a build's worker has none of
 * its own, so the build that created the environment is asked as well.
 */
export function coordinatorRecordedWorkerName(
  associations: readonly CoordinatorWorkflowAssociation[],
  worker: Pick<CoordinatorWorkflowAssociation, "resourceId" | "nodeId">,
): string | undefined {
  return associations.findLast(
    (item) =>
      item.workerOutcome?.name &&
      item.nodeId === worker.nodeId &&
      [item.resourceId, item.workerOutcome.environmentId, item.createdEnvironmentId].includes(
        worker.resourceId,
      ),
  )?.workerOutcome?.name;
}

/**
 * The workers this coordinator is waiting on, newest request first. An
 * association is one request, so a worker asked twice appears once. A worker
 * needs an answer when each of its requests waits for one that was already
 * reported, or that is never reported (`waitsReported` false: status wakes off).
 */
export function coordinatorOpenWorkers(
  associations: readonly CoordinatorWorkflowAssociation[],
  coordinatorId: string,
  options: { waitsReported: boolean } = { waitsReported: true },
): CoordinatorOpenWorker[] {
  const open = associations
    .filter((association) => openDelegation(association, coordinatorId))
    .sort((a, b) => b.delegation!.requestedAt.localeCompare(a.delegation!.requestedAt));
  const seen = new Map<string, CoordinatorOpenWorker>();
  for (const association of open) {
    const key = `${association.nodeId ?? ""}\u0000${association.resourceId}`;
    const needsAnswer = delegationNeedsAnswer(association.delegation!, options);
    const known = seen.get(key);
    if (known) {
      if (!needsAnswer) delete known.needsAnswer;
      continue;
    }
    const recordedName = coordinatorRecordedWorkerName(associations, association);
    seen.set(key, {
      resourceId: association.resourceId,
      ...(association.nodeId ? { nodeId: association.nodeId } : {}),
      ...(recordedName ? { recordedName } : {}),
      ...(needsAnswer ? { needsAnswer: true as const } : {}),
    });
  }
  return [...seen.values()];
}

/** Kinds of pending work besides workers, in the order the line lists them. */
const PENDING_WORK_NAMES = {
  builds: ["build pipeline", "build pipelines"],
  reviews: ["Multi Review", "Multi Reviews"],
  pullRequests: ["followed pull request", "followed pull requests"],
  graphRuns: ["graph run", "graph runs"],
  featurePlans: ["feature plan", "feature plans"],
  suborks: ["subork call", "subork calls"],
  timers: ["timer", "timers"],
} as const;

export type CoordinatorPendingKind = keyof typeof PENDING_WORK_NAMES;
export type CoordinatorPendingCounts = Partial<Record<CoordinatorPendingKind, number>>;

/** The open work one main coordinator is told about. */
export interface CoordinatorWaitingOn {
  /** The first {@link COORDINATOR_WAITING_ON_NAMES} are spelled out. */
  names: readonly string[];
  /** Every open worker that will report back, named or not. */
  total: number;
  /** Open workers waiting for an answer, with no further notice to come. */
  workersNeedingAnswer?: number;
  /** Everything else that wakes the conversation without anyone acting. */
  pending?: CoordinatorPendingCounts;
  /** When the earliest of `pending.timers` fires (ISO). */
  nextTimerAt?: string;
  /** Followed pull requests with nothing left but the merge. */
  readyPullRequests?: number;
  /** The ones among them, counted here only, that the user already asked to merge. */
  requestedPullRequests?: number;
  /** Already reported, and it moves on only when someone acts (paused, conflicting, waiting). */
  stopped?: CoordinatorPendingCounts;
  /** Runs, but its updates are off in Settings (status wakes). */
  quiet?: CoordinatorPendingCounts;
  /** At work or waiting on checks, but it may end without a notice. */
  unsure?: CoordinatorPendingCounts;
  /** Active schedules that are not a timed reminder to this conversation. */
  otherSchedules?: number;
}

function plural(count: number, [one, many]: readonly [string, string]): string {
  return `${count} ${count === 1 ? one : many}`;
}

function pendingItems(counts: CoordinatorPendingCounts | undefined): string[] {
  return (Object.keys(PENDING_WORK_NAMES) as CoordinatorPendingKind[]).flatMap((kind) => {
    const count = counts?.[kind] ?? 0;
    return count > 0 ? [plural(count, PENDING_WORK_NAMES[kind])] : [];
  });
}

/**
 * What will wake this conversation, and what will not. Null means the state
 * could not be read, so nothing is claimed.
 */
function waitingOnLine(
  waitingOn: CoordinatorWaitingOn | null | undefined,
  autonomousMerge: boolean,
): string {
  if (!waitingOn) return "";
  const { total, pending = {}, readyPullRequests = 0, workersNeedingAnswer = 0 } = waitingOn;
  const wakes: string[] = [];
  if (total > 0) {
    const names = waitingOn.names
      .slice(0, COORDINATOR_WAITING_ON_NAMES)
      .map((name) => JSON.stringify(bounded(name, MAX_LABEL_LENGTH)));
    const rest = total - names.length;
    const spelled =
      names.join(", ") + (rest > 0 ? `${names.length > 0 ? " and " : ""}${rest} more` : "");
    wakes.push(`${plural(total, ["worker", "workers"])}: ${spelled}`);
  }
  const { timers = 0, suborks = 0, ...work } = pending;
  const workflows = pendingItems(work);
  // `list_workflows` shows neither suborks nor timers. Its full list is long;
  // with its filter it lists exactly the work counted here. Unsure work is
  // worth a look, because nothing may report it.
  const listed = [
    ...(total + workersNeedingAnswer > 0 ? ["worker's"] : []),
    ...(workflows.length + pendingItems(waitingOn.unsure).length > 0 ? ["workflow's"] : []),
  ].join(" and ");
  const hint = listed ? ` list_workflows with openOnly shows each ${listed} state.` : "";
  wakes.push(...workflows, ...pendingItems({ suborks }));
  if (timers > 0)
    wakes.push(
      plural(timers, PENDING_WORK_NAMES.timers) +
        (waitingOn.nextTimerAt ? ` (next ${waitingOn.nextTimerAt})` : ""),
    );
  const others = [
    ...(workersNeedingAnswer > 0
      ? [`${plural(workersNeedingAnswer, ["worker", "workers"])} waiting for an answer`]
      : []),
    ...(readyPullRequests > 0
      ? [
          plural(readyPullRequests, ["pull request", "pull requests"]) +
            (autonomousMerge ? " ready for you to merge" : " waiting only for the user's merge"),
        ]
      : []),
    ...(waitingOn.requestedPullRequests
      ? [
          plural(waitingOn.requestedPullRequests, ["pull request", "pull requests"]) +
            " ready for you to merge, as the user already asked",
        ]
      : []),
    ...pendingItems(waitingOn.stopped).map((item) => `${item} stopped until someone acts`),
    ...pendingItems(waitingOn.unsure).map((item) => `${item} that may not report back`),
    ...pendingItems(waitingOn.quiet).map((item) => `${item} with status wakes off`),
    ...(waitingOn.otherSchedules
      ? [plural(waitingOn.otherSchedules, ["other schedule", "other schedules"])]
      : []),
  ];
  // Only running work and timers are read: a message, such as another
  // coordinator's reply, can still arrive.
  return (
    (wakes.length > 0
      ? `Waiting on ${wakes.join("; ")}.`
      : others.length > 0
        ? "Nothing pending is sure to wake this conversation."
        : "No running work or timer will wake this conversation.") +
    hint +
    (others.length > 0 ? ` Not a sure wake: ${others.join("; ")}.` : "") +
    "\n"
  );
}

/**
 * What the block says about the user's standing instruction: it while it
 * counts, or, until one turn has carried it, that it stopped.
 */
export type CoordinatorStandingNotice =
  | { kind: "active"; instruction: CoordinatorStandingInstruction }
  | ({ kind: "ended" } & CoordinatorStandingInstructionEnd);

/**
 * One bounded, escaped line. It is in every turn's block, so a compaction
 * cannot lose it, and it sits before the open-work line, which stays last.
 * Its words are the user's, as the coordinator saved them: they are quoted, and
 * they grant nothing. Without worker controls (agent messaging off, or Control
 * MCP stopped) it still stands, but the line counts on no tool being there.
 */
function standingInstructionLine(
  notice: CoordinatorStandingNotice | null | undefined,
  workerControls: boolean,
): string {
  if (!notice) return "";
  if (notice.kind === "ended") {
    return `Standing instruction ended${notice.by === "user" ? ": the user cleared it" : ": its end time passed"} (${JSON.stringify(bounded(notice.summary, STANDING_INSTRUCTION_LIMITS.summaryMaxChars))}). Stop working through it unless the user asks again.\n`;
  }
  const { text, summary, savedAt, endsAt, endsWhen } = notice.instruction;
  const end = [
    endsAt ? `until ${endsAt}` : "",
    endsWhen
      ? `ends when: ${JSON.stringify(bounded(endsWhen, STANDING_INSTRUCTION_LIMITS.endsWhenMaxChars))}`
      : "",
  ]
    .filter(Boolean)
    .join(", ");
  return (
    `Standing instruction (the user's, since ${savedAt}${end ? `, ${end}` : ""}): ${JSON.stringify(bounded(summary, STANDING_INSTRUCTION_LIMITS.summaryMaxChars))}. ` +
    `Their words: ${JSON.stringify(bounded(text, STANDING_INSTRUCTION_LIMITS.contextTextChars))}. ` +
    (workerControls
      ? `Keep working through it; it grants no permission. When done, ${STANDING_INSTRUCTION_TOOL} finish; when only the user can go on, needs_user.\n`
      : `Keep working through it as far as you can here; it grants no permission. When done, ${STANDING_INSTRUCTION_TOOL} finish if you have that tool.\n`)
  );
}

/** The delegation part of the block; a conversation is exactly one of these. */
export type CoordinatorContextDelegation =
  /** A side agent: it reads and mails the main coordinator, and launches nothing. */
  | { kind: "side"; title: string; messagingEnabled: boolean }
  /** The main coordinator, with worker controls and a way to be woken. */
  | {
      kind: "main";
      /** The base branch whose latest commit workers start from. */
      baseBranch: string;
      authorizedMerge?: "off" | "on-request" | "autonomous";
      schedulingEnabled: boolean;
      /** Null or absent when it could not be read; the line is then left out. */
      waitingOn?: CoordinatorWaitingOn | null;
      /** The user's standing instruction, while it counts, or that it just ended. */
      standing?: CoordinatorStandingNotice | null;
    }
  /** The main coordinator without worker controls, or with no way to be woken. */
  | {
      kind: "unavailable";
      messagingEnabled: boolean;
      /** As on `main`: the instruction stands whether or not workers can be used. */
      standing?: CoordinatorStandingNotice | null;
    };

export interface CoordinatorContextInput {
  project: {
    id: string;
    name?: string | null;
    checkoutPath?: string | null;
    /** The repository the project's Git URL names, when it is on GitHub. */
    gitHubRepository?: GitHubRepositoryRef | null;
  };
  coordinatorId: string;
  repository: {
    contextRevision: number;
    branch?: string | null;
    headCommit?: string | null;
  };
  /** Already rendered, ending in a newline or empty. */
  researchLine: string;
  /** Already rendered, ending in a newline or empty. */
  nodeLine: string;
  /** Already rendered, ending in a newline or empty. */
  checkoutUpdate: string;
  delegation: CoordinatorContextDelegation;
}

function projectLine(project: CoordinatorContextInput["project"]): string {
  const repository = project.gitHubRepository;
  // Sent every turn, so shorter than a worker's `gitHubRepositoryInstruction`.
  return (
    projectNameLine(project) +
    (repository
      ? `GitHub repository: ${repository.owner}/${repository.name}. Use this owner and name in links, or a URL a tool returned.\n`
      : "")
  );
}

function projectNameLine(project: CoordinatorContextInput["project"]): string {
  const name = project.name?.trim() ? bounded(project.name, MAX_LABEL_LENGTH) : "";
  const path = project.checkoutPath?.trim() ? bounded(project.checkoutPath, MAX_PATH_LENGTH) : "";
  if (!name && !path) return `Project: ${project.id}\n`;
  return `Project: ${name || "unnamed"}${path ? ` at ${path}` : ""} (id ${project.id})\n`;
}

/**
 * A main coordinator can never write to another project's
 * (docs/architecture/agent-messaging.md, "Who can message whom"); without
 * this it promised to, and found out by being refused.
 */
const OTHER_PROJECTS_LINE =
  "Other projects: you cannot reach another project's coordinator. Ask the user or, for work Orkestrator delegated, send a question with report_project_work.";

function delegationLines(delegation: CoordinatorContextDelegation): string {
  if (delegation.kind === "side") {
    return (
      `${COORDINATOR_ACTION_GUIDANCE}\n` +
      `Side agent: you are ${bounded(delegation.title, MAX_LABEL_LENGTH)}, a side agent of this project's coordinator. You can read the project and Orkestrator state, including a worker's changes with get_worker_changes, but you cannot launch environments or jobs. ${COORDINATOR_ENVIRONMENT_LINK_RULE} ` +
      (delegation.messagingEnabled
        ? `Exchange mail only with the main coordinator: send_message to toEnvironmentId "${COORDINATOR_MAIL_ADDRESS}". Workers and other agents cannot reach you.\n`
        : `Agent messaging is off, so you cannot exchange mail with anyone until the user turns it on in Settings.\n`)
    );
  }
  if (delegation.kind === "unavailable") {
    return (
      `Delegation: Orkestrator worker controls are unavailable in this session. Provider sub-agents remain inside this coordinator session and are not worker environments; do not report them as workers.\n` +
      `Other projects: you cannot reach another project's coordinator. Ask the user.\n` +
      (delegation.messagingEnabled ? "" : `${COORDINATOR_MESSAGING_OFF_NOTE}\n`)
    );
  }
  const autonomousMerge = delegation.authorizedMerge === "autonomous";
  return (
    `Main coordinator: every worker in this project reports to you. Side agents may mail you; reach one, or a worker, with send_message to its environment id; toTabId is optional.\n` +
    `${OTHER_PROJECTS_LINE}\n` +
    `Delegation: create workers with the Orkestrator launch_environment tool, and report one as created only after it returns its environment id. Provider sub-agents stay inside this session and are not worker environments.\n` +
    `${coordinatorStandingWorkRule({ autonomousMerge, schedulingEnabled: delegation.schedulingEnabled })}\n` +
    `${COORDINATOR_ACTION_GUIDANCE}\n` +
    `${COORDINATOR_ROUTING_RULE}\n` +
    `${COORDINATOR_ENVIRONMENT_CHOICE_RULE}\n` +
    `${COORDINATOR_PARALLEL_WORK_RULE}\n` +
    `Actions: launch_multi_review runs the Multi Review button action; open_multi_review shows a review (addressFindings: its Address Findings). ${COORDINATOR_REQUEST_ID_RULE} Inspect outcome, ui and recovery before reporting completion.\n` +
    `${COORDINATOR_ENVIRONMENT_LINK_RULE}\n` +
    `Workers: verify reports with get_worker_changes (commits, files, diff). fork_worker starts from a worker's last commit.\n` +
    // Workers start where a normal environment would: the latest commit of the
    // configured base branch, not wherever this checkout happens to be.
    `Launch base: every launch_environment call must include baseBranch and baseCommit. By default use the latest commit of the base branch ${bounded(delegation.baseBranch, MAX_PATH_LENGTH)}: pass coordinatorBase.baseBranch and coordinatorBase.baseCommit from get_launch_options unchanged. ` +
    `Use checkoutBase, this checkout's branch and commit shown each turn, only when the user asks to build on the current checkout. If coordinatorBase is unavailable, say so; never guess values.\n` +
    `${COORDINATOR_WORKER_PROMPT_FORMAT_RULE}\n` +
    `${COORDINATOR_LAUNCH_DEFAULTS_RULE}\n` +
    `${COORDINATOR_PR_RULE}\n` +
    (delegation.authorizedMerge === "on-request" || delegation.authorizedMerge === "autonomous"
      ? (delegation.authorizedMerge === "on-request"
          ? "Authorized merge is On request. Merge only what this turn's Merge permission names, in its order, or a PR whose ready notice says the user already asked. Otherwise notify on readiness and wait. The user can name several or say “Merge them all”. Kind cancel-merge drops a request they take back. "
          : "Authorized merge is Autonomous. Merge ready PRs you or a pipeline raised here without asking. Follow through to completion. ") +
        "Use only github_write kind merge. Report PR, method, commit, report or refusal.\n"
      : "Authorized merge is Off. Never merge a pull request. Explain the project disallows it.\n") +
    `${COORDINATOR_VALIDATION_RULE}\n` +
    `${COORDINATOR_AGENTS_MD_RULE}\n` +
    (delegation.schedulingEnabled ? `${COORDINATOR_TIMERS_AND_ACCOUNTS_RULE}\n` : "") +
    `${COORDINATOR_ASYNC_CONTRACT}\n`
  );
}

const ROLE_LINE = `Role: read-only coordinator. You get the project's work done: research and plan here, then have workers make every file change, checkout-mutating command, build and fix in isolated environments through Orkestrator. Never alter the checkout directly.\n`;
// Cursor and Pi coordinators have a search tool and no shell. In a shell `git grep`
// comes with the checkout; `rg` is on no coordinator's path for sure.
const SCOPE_LINE = `Scope: keep your own work to quick reads and searches (in a shell \`git grep\`, not \`rg\`). Bigger work (multi-file investigation, builds, tests, reproducing bugs, coding or review) goes to a worker you launch, even if it only reads.\n`;
const TOOLS_LINE = `Tools: report a tool as unavailable or denied only after a call to it was refused.\n`;

/**
 * A coordinator gets no general visual block, so this names what it can show and how,
 * image files included: without it one told the user it could not show a picture.
 * It spells the chart fields out: when it only pointed at `create_artifact`'s
 * description, which Codex loads on demand, a coordinator wrote a Chart.js config.
 */
const VISUALS_LINE =
  "Visuals: flows as a `mermaid` fence, comparisons and trends as a `chart` fence of one JSON object, never a Chart.js config: " +
  `schemaVersion:1,kind:'bar'|'line'|'area'|'scatter'|'donut',title,description; ${AGENT_CHART_SPEC_SHAPES}. ` +
  "Custom or interactive: create_artifact, then publish_artifact; both write only here.\n" +
  `Images: ${SHOW_IMAGES_TOOL_NAME} puts picture files in your reply; never say you cannot. Look at one before describing it.\n`;

/** Opens the rules when they travel in the provider's system channel. */
export const COORDINATOR_RULES_HEADING =
  "Orkestrator coordinator rules. They apply to every turn of this conversation; each turn's coordinator context block gives the project, the checkout and the open work.";

/**
 * Stands in for the rules in a turn's block once the provider holds them in
 * its system channel (network-bytes 3007).
 */
export const COORDINATOR_RULES_POINTER =
  "Rules: the Orkestrator coordinator rules (role, scope, tools, delegation) are in your system instructions and apply to this turn.\n";

/**
 * Where a turn's block finds the rules: `inline` repeats them in the block,
 * `system` points at the provider's system channel, which holds them already.
 */
export type CoordinatorRulesPlacement = "inline" | "system";

/**
 * The fixed part of the block, for a provider's system channel: role, scope,
 * tools and delegation. It changes only with the delegation settings (base
 * branch, scheduling, messaging), never with the checkout or open work.
 */
export function buildCoordinatorRules(delegation: CoordinatorContextDelegation): string {
  return (
    `${COORDINATOR_RULES_HEADING}\n` +
    ROLE_LINE +
    SCOPE_LINE +
    TOOLS_LINE +
    VISUALS_LINE +
    delegationLines(delegation)
  ).trimEnd();
}

/**
 * The whole context block, tags included, with no trailing newline.
 *
 * With `rules: "system"` the block carries only what changes turn to turn
 * and a pointer to the rules, which the caller has confirmed the provider
 * holds in its system channel ({@link buildCoordinatorRules}).
 */
export function buildCoordinatorContext(
  input: CoordinatorContextInput,
  options: { rules?: CoordinatorRulesPlacement } = {},
): string {
  const inline = options.rules !== "system";
  return (
    `${COORDINATOR_CONTEXT_OPEN_TAG}\n` +
    projectLine(input.project) +
    `Coordinator: ${input.coordinatorId}\n` +
    (inline ? ROLE_LINE + SCOPE_LINE : COORDINATOR_RULES_POINTER) +
    input.researchLine +
    input.nodeLine +
    (inline ? TOOLS_LINE + VISUALS_LINE + delegationLines(input.delegation) : "") +
    `Repository context revision: ${input.repository.contextRevision}\n` +
    `Branch: ${inlineCoordinatorContextText(input.repository.branch ?? "unknown")}\n` +
    `Commit: ${input.repository.headCommit ?? "unknown"}\n` +
    input.checkoutUpdate +
    (input.delegation.kind === "side"
      ? ""
      : standingInstructionLine(input.delegation.standing, input.delegation.kind === "main")) +
    (input.delegation.kind === "main"
      ? waitingOnLine(input.delegation.waitingOn, input.delegation.authorizedMerge === "autonomous")
      : "") +
    COORDINATOR_CONTEXT_CLOSE_TAG
  );
}
