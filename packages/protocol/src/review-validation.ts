import { isHostTestQueueWait, type HostTestQueueWait } from "./host-test-queue.js";
import { hintJsonSchema } from "./json-schema-hint.js";
import {
  isReviewValidationMissingList,
  isReviewValidationTestSummary,
  type ReviewValidationMissing,
  type ReviewValidationTestSummary,
} from "./review-validation-tests.js";

/** The longest time limit one command may have; a project sets its own below it. */
export const REVIEW_VALIDATION_MAX_TIMEOUT_MS = 12 * 60 * 60_000;

/** Starts the error of a run whose worker no longer reports; what it left running is unknown. */
export const REVIEW_VALIDATION_WORKER_LOST = "Validation worker stopped reporting progress";

/**
 * How long a worker may give no sign of life before it counts as lost although
 * its process is still there. A healthy one writes twice a second. The longest
 * it is ever busy without writing is well under a minute (two reads of a slow
 * checkout, a wait for the test queue's lock), so this leaves room for a machine
 * under heavy load and still costs a build only minutes.
 */
export const REVIEW_VALIDATION_WORKER_SILENT_MS = 2 * 60_000;

/** What a queued command waits for, and who holds it: {@link HostTestQueueWait}. */
export type ReviewValidationQueueWait = HostTestQueueWait;

/**
 * What a planned command checks.
 *
 * - `changed`: only the tests this change adds or edits, or the tests that own
 *   the files it changes. The worker starts these first, and the sealed
 *   package's `validationReport` lists their results on their own, so a
 *   failing unrelated suite cannot hide whether the change's own tests passed.
 * - `general`: everything else (suites, static checks, builds).
 *
 * Absent on plans discovered before scopes existed; read as `general`.
 */
export const REVIEW_VALIDATION_SCOPES = ["changed", "general"] as const;
export type ReviewValidationScope = (typeof REVIEW_VALIDATION_SCOPES)[number];

/** A fresh, repository-specific plan. Never inferred from a package-manager name. */
export interface ReviewValidationPlan {
  headRef: string;
  commands: Array<{
    id: string;
    command: string;
    cwd: string;
    dependsOn: string[];
    /** workspace: scopes local resources; host: scopes cross-worktree resources. Legacy unprefixed resources remain host-scoped. */
    resources: string[];
    /** Internally parallel or memory-heavy commands (2) get a larger default reservation until measured. */
    weight: 1 | 2;
    timeoutMs: number;
    /** {@link ReviewValidationScope}; absent means `general`. */
    scope?: ReviewValidationScope;
    /**
     * Runs itself, even where the project's rules would leave it out, replace it
     * or let a wider suite stand for it: the ticket or a step asks for it by name.
     */
    always?: true;
    /**
     * Somebody repairs a failure of this suite while it still runs. So one that
     * asks for room for each of its groups is ended once a group failed and the
     * others only wait. Left out where nobody would, because the others would
     * then never run.
     */
    endsForFailure?: true;
  }>;
  limitations: string[];
}

/** What the plan's own check asks of these fields, in its refusals and the schema's. */
const PLAN_EXPECTS = {
  headRef: "the full 40-character lowercase SHA of the current HEAD (`git rev-parse HEAD`)",
  id: '1 to 64 letters, digits, "_" or "-"',
  timeoutMs: `whole milliseconds from 1000 to ${REVIEW_VALIDATION_MAX_TIMEOUT_MS}`,
};
/** A command the plan's own check accepts. */
const PLAN_COMMAND = {
  id: "typecheck",
  command: "<command>",
  cwd: ".",
  dependsOn: [],
  resources: [],
  weight: 1,
  timeoutMs: 600_000,
  scope: "general",
};
const PLAN_COMMAND_EXAMPLE = JSON.stringify(PLAN_COMMAND);

/**
 * The hints say what {@link reviewValidationPlanIssues} accepts where the
 * schema accepts more. Only the repository knows its HEAD, and only the plan
 * the ids it may depend on, so those have no example.
 */
function validationPlanSchema(withScope: boolean): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["headRef", "commands", "limitations"],
    properties: {
      headRef: hintJsonSchema(
        { type: "string" },
        { expects: PLAN_EXPECTS.headRef, example: undefined },
      ),
      commands: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: [
            "id",
            "command",
            "cwd",
            "dependsOn",
            "resources",
            "weight",
            "timeoutMs",
            ...(withScope ? ["scope"] : []),
          ],
          properties: {
            id: hintJsonSchema(
              { type: "string" },
              { expects: PLAN_EXPECTS.id, example: PLAN_COMMAND.id },
            ),
            command: { type: "string" },
            cwd: hintJsonSchema({ type: "string" }, { example: PLAN_COMMAND.cwd }),
            dependsOn: hintJsonSchema(
              { type: "array", items: hintJsonSchema({ type: "string" }, { example: undefined }) },
              { example: PLAN_COMMAND.dependsOn },
            ),
            resources: hintJsonSchema(
              { type: "array", items: { type: "string" } },
              { example: PLAN_COMMAND.resources },
            ),
            weight: { type: "integer", enum: [1, 2] },
            timeoutMs: hintJsonSchema(
              { type: "integer" },
              { expects: PLAN_EXPECTS.timeoutMs, example: PLAN_COMMAND.timeoutMs },
            ),
            ...(withScope
              ? {
                  scope: hintJsonSchema(
                    { type: "string", enum: [...REVIEW_VALIDATION_SCOPES] },
                    { example: PLAN_COMMAND.scope },
                  ),
                }
              : {}),
          },
        },
      },
      limitations: hintJsonSchema(
        { type: "array", items: hintJsonSchema({ type: "string" }, { example: undefined }) },
        { example: [] },
      ),
    },
  };
}

/**
 * Provider-facing schema review preparation's discovery turn answers with:
 * every command names its {@link ReviewValidationScope}.
 * {@link parseReviewValidationPlan} adds the domain checks.
 */
export const REVIEW_VALIDATION_PLAN_SCHEMA: Record<string, unknown> = validationPlanSchema(true);

/**
 * The plan shape before scopes, frozen as graph type `validation-plan@1`: a
 * versioned graph type never gains a required field, or its existing values
 * and producers would stop validating.
 */
export const REVIEW_VALIDATION_PLAN_V1_SCHEMA: Record<string, unknown> =
  validationPlanSchema(false);

export interface ReviewValidationResult {
  id: string;
  command: string;
  status: "pending" | "queued" | "running" | "passed" | "failed" | "skipped" | "incomplete";
  /** Actual command when the scheduler replaced the sealed command. */
  executedCommand?: string;
  /** The scheduler labels it held, when the project's policy replaced those of the plan. */
  resources?: string[];
  /** Everything it waited before it ran: {@link machineWaitMs} and its own run's waits. */
  queuedMs?: number;
  /**
   * The part of {@link queuedMs} spent in this machine's test queue. The rest
   * is its own run's: the command budget, resources and earlier commands. Kept
   * once it started and when it ended. Absent when nobody measured it: an older
   * worker, or a cooperative runner that never reported.
   */
  machineWaitMs?: number;
  /** Bounded scheduler explanation, persisted for inactive views. */
  queueReason?: string;
  /** The same as facts, for a view that words them: what it waits for and who holds the slots. */
  queueWait?: ReviewValidationQueueWait;
  /**
   * How long it has waited for the machine, or did before it gave up without
   * starting. Unlike `queuedMs` it leaves out the wait for its own run's other
   * commands. Absent once it started; `machineWaitMs` stays.
   */
  capacityWaitMs?: number;
  /** Authoritative execution clock, excluding pauses for host capacity. */
  executionUpdatedAt?: string;
  /** Last stdout/stderr receipt, persisted even while the review UI is inactive. */
  lastOutputAt?: string;
  exitCode: number | null;
  stdoutPath: string | null;
  stderrPath: string | null;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutSha256?: string;
  stderrSha256?: string;
  startedAt?: string;
  durationMs: number;
  /** CPU time of the command's reaped descendants; durationMs gives average cores. */
  cpuMs?: number;
  /** Host scheduler slots granted, which may be below the request when admitted partially. */
  reservedWorkers?: number;
  /**
   * Tests the command's output reported running (Bun's `Ran N tests` lines,
   * summed). Absent when it printed no recognizable count. A changed-scope
   * command that ran none is `failed`, with a limitation saying so.
   */
  testsRun?: number;
  /**
   * Counts of the per-test results the worker collected after the command
   * exited (`review-validation-tests.ts`); the list itself is read with
   * `get_review_validation_tests`. Absent when the command named no tests.
   */
  testSummary?: ReviewValidationTestSummary;
  /**
   * What a failed command's output names as missing where it stopped, as printed
   * and not looked up: evidence for the per-test reader and never a reason itself.
   */
  stoppedBy?: ReviewValidationMissing[];
  limitation: string | null;
}

/** Maximum tail returned for each validation output stream in one UI snapshot. */
export const REVIEW_VALIDATION_OUTPUT_MAX_BYTES = 512 * 1024;
/** Bounded evidence list of worktree paths observed dirty during validation. */
export const REVIEW_VALIDATION_ENVIRONMENT_CHANGES_MAX = 1024;
export const REVIEW_VALIDATION_ENVIRONMENT_CHANGE_PATH_MAX = 4096;

export interface ReviewValidationOutputStream {
  contentBase64: string;
  totalBytes: number;
  startOffset: number;
  /**
   * Additive (step 09). Digest of the last {@link REVIEW_VALIDATION_OUTPUT_ANCHOR_BYTES}
   * bytes before `totalBytes`: the client echoes it back to prove which file
   * content its held tail ends with. Absent from older backends.
   */
  anchor?: string;
  /**
   * Additive (step 09). `append`: `contentBase64` holds only the bytes from
   * the client's known `totalBytes` (= `startOffset`) to the end. `tail` or
   * absent: an authoritative bounded tail that replaces what the client holds.
   */
  mode?: "tail" | "append";
}

/** Bytes digested for a stream anchor; a mismatch means truncation or rotation. */
export const REVIEW_VALIDATION_OUTPUT_ANCHOR_BYTES = 64;

/** What a client already holds for one stream, echoed on a conditional read. */
export interface ReviewValidationOutputKnownStream {
  totalBytes: number;
  anchor: string;
}

export interface ReviewValidationOutputKnown {
  stdout?: ReviewValidationOutputKnownStream;
  stderr?: ReviewValidationOutputKnownStream;
}

export function isReviewValidationOutputAnchor(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

export interface ReviewValidationOutput {
  resultId: string;
  status: ReviewValidationResult["status"];
  stdout: ReviewValidationOutputStream | null;
  stderr: ReviewValidationOutputStream | null;
}

/**
 * The newest requests to start, read or stop a run got no answer. That says
 * nothing about the run, so it is asked again (`review/validation-status.ts`
 * in the backend). Kept on the run so that a restart goes on counting.
 */
export interface ReviewValidationUnread {
  /** Requests in a row without an answer. */
  tries: number;
  /** When it is asked again. */
  retryAt: string;
  /** The limit is reached: nothing asks again until someone resumes. */
  exhausted?: true;
}

/** Durable projection of an environment-owned process, independent of any agent session. */
export interface ReviewValidationRun {
  id: string;
  plan: ReviewValidationPlan;
  status: "planned" | "running" | "completed" | "cancelled" | "failed";
  startedAt: string;
  completedAt?: string;
  discoveryDurationMs?: number;
  sealingDurationMs?: number;
  error?: string;
  queueReason?: string;
  /**
   * Non-ignored paths that differ from the discovered HEAD snapshot.
   * Recorded as a note; they do not fail validation.
   */
  environmentChanges?: string[];
  /** Count of drifted paths omitted after `environmentChanges` hit its cap. */
  environmentChangesOmitted?: number;
  /** What the worker has to say about the whole run, whatever its commands' results. */
  limitations?: string[];
  /** Set while its state cannot be read; gone with the next answer. */
  unread?: ReviewValidationUnread;
  results: ReviewValidationResult[];
}

const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max = 4096): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max && !v.includes("\0");
const strings = (v: unknown, count = 32): v is string[] =>
  Array.isArray(v) && v.length <= count && v.every((s) => text(s));
const driftedPaths = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.length <= REVIEW_VALIDATION_ENVIRONMENT_CHANGES_MAX &&
  v.every(
    (s) =>
      typeof s === "string" &&
      s.length > 0 &&
      s.length <= REVIEW_VALIDATION_ENVIRONMENT_CHANGE_PATH_MAX &&
      !s.includes("\0"),
  );
const sha = (v: unknown) => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
const digest = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const date = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));
const uint = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;

/** What is wrong with one field of a plan. */
export interface ReviewValidationPlanIssue {
  /** `$.commands[2].dependsOn[0]`. */
  path: string;
  code: "invalid_value";
  /** Why it is refused, what is expected and, where a shape helps, a valid example. */
  message: string;
}

const PLAN_MAX_BYTES = 24_000;
const PLAN_MAX_COMMANDS = 32;
const PLAN_MAX_LIST = 32;
/** Issues one refusal names. */
const PLAN_MAX_ISSUES = 32;

const quoted = (v: unknown): string => {
  const json = JSON.stringify(v) ?? typeof v;
  return json.length > 80 ? `${json.slice(0, 80)}…` : json;
};

/**
 * Everything wrong with a plan, entry by entry; none for a valid one. This is
 * the only check of a plan: {@link isReviewValidationPlan} and
 * {@link parseReviewValidationPlan} both read it.
 */
export function reviewValidationPlanIssues(value: unknown): ReviewValidationPlanIssue[] {
  const issues: ReviewValidationPlanIssue[] = [];
  const refuse = (path: string, message: string) =>
    void issues.push({ path, code: "invalid_value", message });
  if (!object(value)) {
    refuse("$", "Expected an object { headRef, commands, limitations }.");
    return issues;
  }
  const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  if (bytes > PLAN_MAX_BYTES)
    refuse(
      "$",
      `The plan is ${bytes} bytes; at most ${PLAN_MAX_BYTES} are allowed. Shorten commands, for example by calling a script of the repository.`,
    );
  if (!sha(value.headRef))
    refuse("$.headRef", `Expected ${PLAN_EXPECTS.headRef}, received ${quoted(value.headRef)}.`);
  const list = (entries: unknown, path: string): entries is string[] => {
    if (!Array.isArray(entries)) {
      refuse(path, "Expected a list of strings; use [] for none.");
      return false;
    }
    if (entries.length > PLAN_MAX_LIST)
      refuse(path, `Has ${entries.length} entries; at most ${PLAN_MAX_LIST} are allowed.`);
    let valid = entries.length <= PLAN_MAX_LIST;
    entries.forEach((entry, index) => {
      if (text(entry)) return;
      valid = false;
      refuse(`${path}[${index}]`, "Expected non-empty text of at most 4096 characters.");
    });
    return valid;
  };
  const limitations: unknown = value.limitations;
  const withoutLimitations = list(limitations, "$.limitations") && limitations.length === 0;
  if (!Array.isArray(value.commands)) {
    refuse("$.commands", `Expected a list of commands. Example: [${PLAN_COMMAND_EXAMPLE}]`);
    return issues.slice(0, PLAN_MAX_ISSUES);
  }
  if (value.commands.length > PLAN_MAX_COMMANDS)
    refuse(
      "$.commands",
      `Has ${value.commands.length} commands; at most ${PLAN_MAX_COMMANDS} are allowed.`,
    );
  if (value.commands.length === 0 && withoutLimitations)
    refuse(
      "$.commands",
      "A plan without commands must say why in `limitations`. List at least one command, or one limitation.",
    );
  const ids = new Set<string>();
  const later = new Set(value.commands.map((cmd) => (object(cmd) ? cmd.id : undefined)));
  for (const [index, cmd] of value.commands.entries()) {
    if (issues.length >= PLAN_MAX_ISSUES) break;
    const at = `$.commands[${index}]`;
    if (!object(cmd)) {
      refuse(at, `Expected a command object. Example: ${PLAN_COMMAND_EXAMPLE}`);
      continue;
    }
    if (!text(cmd.id, 64) || !/^[a-zA-Z0-9_-]+$/.test(cmd.id))
      refuse(
        `${at}.id`,
        `Expected ${PLAN_EXPECTS.id}, received ${quoted(cmd.id)}. Example: "unit-tests"`,
      );
    else if (ids.has(cmd.id))
      refuse(
        `${at}.id`,
        `The id ${quoted(cmd.id)} is already used by an earlier command; every command needs its own.`,
      );
    if (!text(cmd.command, 8192))
      refuse(`${at}.command`, "Expected a shell command of 1 to 8192 characters.");
    if (
      !text(cmd.cwd, 1024) ||
      cmd.cwd.startsWith("/") ||
      cmd.cwd.includes("\\") ||
      cmd.cwd.split("/").includes("..")
    )
      refuse(
        `${at}.cwd`,
        `Expected a folder relative to the repository root, without ".." or "\\", received ${quoted(cmd.cwd)}. Example: "." or "packages/core"`,
      );
    if (list(cmd.dependsOn, `${at}.dependsOn`)) {
      const seen = new Set<string>();
      cmd.dependsOn.forEach((id, position) => {
        const where = `${at}.dependsOn[${position}]`;
        if (seen.has(id)) refuse(where, `Lists ${quoted(id)} twice; name each command once.`);
        else if (id === cmd.id) refuse(where, "A command cannot depend on itself.");
        else if (!ids.has(id))
          refuse(
            where,
            later.has(id)
              ? `The command ${quoted(id)} comes later in the list. List a command after every command it depends on.`
              : `No command has the id ${quoted(id)}. ${
                  ids.size > 0
                    ? `Ids listed before this command: ${[...ids]
                        .map((known) => quoted(known))
                        .join(", ")
                        .slice(0, 300)}.`
                    : "No command is listed before this one, so use []."
                }`,
          );
        seen.add(id);
      });
    }
    list(cmd.resources, `${at}.resources`);
    if (cmd.weight !== 1 && cmd.weight !== 2)
      refuse(
        `${at}.weight`,
        `Expected 1, or 2 for an internally parallel or memory-heavy command, received ${quoted(cmd.weight)}.`,
      );
    if (
      !Number.isSafeInteger(cmd.timeoutMs) ||
      (cmd.timeoutMs as number) < 1000 ||
      (cmd.timeoutMs as number) > REVIEW_VALIDATION_MAX_TIMEOUT_MS
    )
      refuse(
        `${at}.timeoutMs`,
        `Expected ${PLAN_EXPECTS.timeoutMs}, received ${quoted(cmd.timeoutMs)}. Example: ${PLAN_COMMAND.timeoutMs}`,
      );
    if (
      cmd.scope !== undefined &&
      !REVIEW_VALIDATION_SCOPES.includes(cmd.scope as ReviewValidationScope)
    )
      refuse(
        `${at}.scope`,
        `Expected one of ${REVIEW_VALIDATION_SCOPES.join(", ")}, received ${quoted(cmd.scope)}.`,
      );
    for (const flag of ["always", "endsForFailure"] as const)
      if (cmd[flag] !== undefined && cmd[flag] !== true)
        refuse(`${at}.${flag}`, "Expected true; leave the field out otherwise.");
    if (typeof cmd.id === "string") ids.add(cmd.id);
  }
  return issues.slice(0, PLAN_MAX_ISSUES);
}

export function isReviewValidationPlan(value: unknown): value is ReviewValidationPlan {
  return reviewValidationPlanIssues(value).length === 0;
}

/** A refused plan, with one issue per wrong entry. */
export class ReviewValidationPlanError extends Error {
  constructor(readonly issues: readonly ReviewValidationPlanIssue[]) {
    const named = issues.slice(0, 3).map(({ path, message }) => `${path}: ${message}`);
    const more = issues.length - named.length;
    super(
      `Invalid validation plan. ${named.join(" ")}${more > 0 ? ` (and ${more} more wrong ${more === 1 ? "entry" : "entries"})` : ""}`,
    );
    this.name = "ReviewValidationPlanError";
  }
}

export function parseReviewValidationPlan(value: unknown): ReviewValidationPlan {
  const issues = reviewValidationPlanIssues(value);
  if (issues.length > 0) throw new ReviewValidationPlanError(issues);
  return value as ReviewValidationPlan;
}

const isUnread = (v: unknown): v is ReviewValidationUnread =>
  object(v) &&
  uint(v.tries) &&
  Number(v.tries) > 0 &&
  date(v.retryAt) &&
  (v.exhausted === undefined || v.exhausted === true);

export function isReviewValidationRun(value: unknown): value is ReviewValidationRun {
  if (
    !object(value) ||
    !text(value.id, 200) ||
    !/^[a-zA-Z0-9_-]+$/.test(value.id) ||
    !isReviewValidationPlan(value.plan) ||
    !date(value.startedAt) ||
    !["planned", "running", "completed", "cancelled", "failed"].includes(String(value.status)) ||
    (value.completedAt !== undefined && !date(value.completedAt)) ||
    (value.discoveryDurationMs !== undefined && !uint(value.discoveryDurationMs)) ||
    (value.sealingDurationMs !== undefined && !uint(value.sealingDurationMs)) ||
    (value.error !== undefined && !text(value.error)) ||
    (value.queueReason !== undefined && !text(value.queueReason)) ||
    (value.environmentChanges !== undefined && !driftedPaths(value.environmentChanges)) ||
    (value.environmentChangesOmitted !== undefined &&
      (!Number.isSafeInteger(value.environmentChangesOmitted) ||
        (value.environmentChangesOmitted as number) < 1)) ||
    (value.limitations !== undefined && !strings(value.limitations)) ||
    (value.unread !== undefined && !isUnread(value.unread)) ||
    !Array.isArray(value.results) ||
    value.results.length !== value.plan.commands.length
  )
    return false;
  const plan = value.plan;
  return value.results.every(
    (r, i) =>
      object(r) &&
      r.id === plan.commands[i]!.id &&
      r.command === plan.commands[i]!.command &&
      (r.executedCommand === undefined || text(r.executedCommand, 8192)) &&
      (r.resources === undefined || strings(r.resources)) &&
      ["pending", "queued", "running", "passed", "failed", "skipped", "incomplete"].includes(
        String(r.status),
      ) &&
      (r.exitCode === null || Number.isSafeInteger(r.exitCode)) &&
      (r.stdoutPath === null || text(r.stdoutPath)) &&
      (r.stderrPath === null || text(r.stderrPath)) &&
      uint(r.stdoutBytes) &&
      uint(r.stderrBytes) &&
      uint(r.durationMs) &&
      (r.queuedMs === undefined || uint(r.queuedMs)) &&
      (r.machineWaitMs === undefined || uint(r.machineWaitMs)) &&
      (r.cpuMs === undefined || uint(r.cpuMs)) &&
      (r.testsRun === undefined || uint(r.testsRun)) &&
      (r.testSummary === undefined || isReviewValidationTestSummary(r.testSummary)) &&
      (r.stoppedBy === undefined || isReviewValidationMissingList(r.stoppedBy)) &&
      (r.reservedWorkers === undefined ||
        (Number.isSafeInteger(r.reservedWorkers) && (r.reservedWorkers as number) >= 1)) &&
      (r.queueReason === undefined || text(r.queueReason, 1024)) &&
      (r.queueWait === undefined || isHostTestQueueWait(r.queueWait)) &&
      (r.capacityWaitMs === undefined || uint(r.capacityWaitMs)) &&
      (r.executionUpdatedAt === undefined || date(r.executionUpdatedAt)) &&
      (r.lastOutputAt === undefined || date(r.lastOutputAt)) &&
      (r.limitation === null || text(r.limitation)) &&
      (r.startedAt === undefined || date(r.startedAt)) &&
      (r.stdoutSha256 === undefined || digest(r.stdoutSha256)) &&
      (r.stderrSha256 === undefined || digest(r.stderrSha256)) &&
      (r.status !== "passed" || r.exitCode === 0) &&
      (r.status !== "incomplete" || text(r.limitation)) &&
      (value.status !== "completed" ||
        ["passed", "failed", "skipped", "incomplete"].includes(String(r.status))),
  );
}

export function newReviewValidationRun(
  id: string,
  plan: ReviewValidationPlan,
): ReviewValidationRun {
  return {
    id,
    plan,
    status: "planned",
    startedAt: new Date().toISOString(),
    results: plan.commands.map((cmd) => ({
      id: cmd.id,
      command: cmd.command,
      status: "pending",
      exitCode: null,
      stdoutPath: null,
      stderrPath: null,
      stdoutBytes: 0,
      stderrBytes: 0,
      durationMs: 0,
      limitation: null,
    })),
  };
}
