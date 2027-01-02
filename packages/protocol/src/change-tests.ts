/**
 * The tests one change needs: the list an agent hands over, the list
 * Orkestrator checked and extended, and what each entry's run recorded.
 *
 * Workflow-independent on purpose. The build pipeline's Test step
 * (`apps/backend/src/core/build-pipeline/test-step.ts`) and Multi Review's
 * (`apps/backend/src/core/review/test-step.ts`) each keep a
 * {@link ChangeTestState} on their own record. The logic that builds, runs and
 * settles a state lives in `apps/backend/src/core/test-selection/`.
 *
 * Browser-safe. See `docs/architecture/test-step.md`.
 */

import {
  VALIDATION_FAILURE_VERDICTS,
  type ValidationFailureVerdict,
} from "./validation-failure-triage.js";

export const CHANGE_TEST_LIMITS = Object.freeze({
  /** Entries an agent may submit. */
  submitted: 400,
  /** Test files a checked list grows to with those Orkestrator finds; the nearest stay. */
  items: 1_500,
  /** Test files it keeps when they were asked for by name, as a folder may hold very many. */
  requestedItems: 6_000,
  target: 1_024,
  command: 4_096,
  reason: 300,
  checks: 12,
  notes: 20,
  note: 600,
  /** Files a split suite names; one with more waits for every file on the list. */
  splitFiles: 200,
  /** Other commands for its suite an entry names. */
  otherForms: 10,
  /** Failing tests an entry keeps by name; one with more is judged as a whole. */
  failures: 100,
  /** Tests a Fix session may say cannot run here, and the length of a name in it. */
  cannotRunHere: 50,
  testName: 500,
  /** Names and sections of one file a part of it may have, and those of a whole list. */
  partNames: 200,
  submittedPartNames: 2_000,
  missingName: 300,
  runs: 20,
  /** Files and packages whose finished tests are kept while the rest still has to run. */
  partialRuns: 30,
  /** Tests one of them may hold, and the bytes of their names, for one and for all together. */
  partialTests: 5_000,
  partialBytes: 96_000,
  partialTotalBytes: 400_000,
});

/** One test an agent says the change needs. */
export interface SubmittedTest {
  /** `file`: a test file's repository path. `command`: a command to run as written. */
  kind: "file" | "command";
  target: string;
  reason: string;
  /**
   * Full names of the tests of the file to run. Without these and `section` all of it
   * runs, which is also what an older version does with both.
   */
  tests?: string[];
  /** One module, class or describe block of the file to run, by its full name. */
  section?: string;
}

/** A failing test an agent says this machine cannot run, and the one thing it lacks for it. */
export interface CannotRunHere {
  /** The test's name as the results give it, or the path of its file. */
  test: string;
  /** The missing program or library, by the name the test's own output gives it. */
  missing: string;
}

/**
 * The list a Build, Fix or review preparation turn hands over. Orkestrator treats it as a claim:
 * it adds what is missing and says what it could not check.
 */
export interface SubmittedTestList {
  tests: SubmittedTest[];
  /** The project's format, lint and type check commands. */
  checks: string[];
  /** How this project runs named test files, with `{files}` where they go. */
  testFilesCommand: string | null;
  /** The command that runs the project's whole test suite. */
  fullSuiteCommand: string | null;
  /**
   * The sentence that asks for the full suite for this change, word for word
   * from the project's instructions or the ticket; null when none does. Absent
   * from a list an older version recorded.
   */
  fullSuiteRequest?: string | null;
  /** What no listed test covers. */
  notCovered: string[];
  /** Why the list is empty; null when it is not. */
  noTestsReason: string | null;
  /**
   * Failing tests this machine cannot run. A claim like the rest: it counts only
   * once Orkestrator found the same. Absent from a list an older version recorded.
   */
  cannotRunHere?: CannotRunHere[];
}

export const SUBMITTED_TEST_LIST_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "tests",
    "checks",
    "testFilesCommand",
    "fullSuiteCommand",
    "fullSuiteRequest",
    "notCovered",
    "noTestsReason",
    "cannotRunHere",
  ],
  properties: {
    tests: {
      type: "array",
      description: "Every test the whole change needs, not only what this turn edited.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "target", "reason", "tests", "section"],
        properties: {
          kind: { type: "string", enum: ["file", "command"] },
          target: {
            type: "string",
            description:
              "A test file's path from the repository root, or a complete command run from the root.",
          },
          reason: { type: "string", description: "Why the change needs it, in one sentence." },
          tests: {
            type: ["array", "null"],
            items: { type: "string" },
            description:
              "Normally null: the whole file runs. For a large file of which the change clearly affects only some tests, their full names, groups included.",
          },
          section: {
            type: ["string", "null"],
            description: "The same with one module, class or describe block, by its full name.",
          },
        },
      },
    },
    checks: {
      type: "array",
      items: { type: "string" },
      description: "The project's format, lint and type check commands.",
    },
    testFilesCommand: {
      type: ["string", "null"],
      description: "How this project runs named test files, with {files} where the paths go.",
    },
    fullSuiteCommand: {
      type: ["string", "null"],
      description: "The command that runs the whole test suite. It is recorded, not run now.",
    },
    fullSuiteRequest: {
      type: ["string", "null"],
      description:
        "The sentence of the project's instructions or the ticket that asks for the full suite for this change, copied word for word. Null when nothing asks for it.",
    },
    notCovered: { type: "array", items: { type: "string" } },
    noTestsReason: {
      type: ["string", "null"],
      description: "Only for an empty list: why this change needs no test.",
    },
    cannotRunHere: {
      type: "array",
      description:
        "Failing tests that cannot run on this machine because a program or library is not installed on it. Empty when there are none.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["test", "missing"],
        properties: {
          test: { type: "string", description: "The failing test's name, as the results give it." },
          missing: {
            type: "string",
            description:
              "The name of one missing program or library, exactly as the test's output gives it, such as `ffmpeg` or `libgtk-4.so.1`.",
          },
        },
      },
    },
  },
};

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max && !value.includes("\0");
const filled = (value: unknown, max: number): value is string =>
  text(value, max) && value.trim().length > 0;
const uint = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const sha = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const date = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const optional = (value: unknown, check: (value: unknown) => boolean): boolean =>
  value === undefined || check(value);

/** A repository path that stays inside the repository. */
export function isRepositoryTestPath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith("/") &&
    !value.startsWith("-") &&
    !value.includes("\\") &&
    !/[\0\r\n]/.test(value) &&
    !value.split("/").some((part) => part === ".." || part === "")
  );
}

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;

/** The tests or the section a file's entry names; neither when all of it is to run. */
function submittedPart(
  entry: Record<string, unknown>,
  at: string,
): Pick<SubmittedTest, "tests" | "section"> {
  const { testName, partNames } = CHANGE_TEST_LIMITS;
  const named = entry.tests ?? [];
  if (!Array.isArray(named) || !named.every((name) => filled(name, testName))) {
    throw new Error(
      `${at}.tests must be null or the full names of tests, each of at most ${testName} characters`,
    );
  }
  if (named.length > partNames) {
    throw new Error(
      `${at}.tests may name at most ${partNames} tests. Name a section, or set both to null to run the whole file`,
    );
  }
  const section = typeof entry.section === "string" ? entry.section.trim() : entry.section;
  if (section && !filled(section, testName)) {
    throw new Error(`${at}.section must be null or the full name of one section of the file`);
  }
  if (entry.kind === "command" && (named.length > 0 || section)) {
    throw new Error(`${at} is a command, which runs as written: set its tests and section to null`);
  }
  const tests = [...new Set((named as string[]).map((name) => name.trim()))];
  return {
    ...(tests.length > 0 ? { tests } : {}),
    ...(section ? { section: section as string } : {}),
  };
}

/** Reads a submitted list, or throws with what to correct. */
export function parseSubmittedTestList(value: unknown): SubmittedTestList {
  if (!record(value)) throw new Error("testList must be an object");
  const limits = CHANGE_TEST_LIMITS;
  if (!Array.isArray(value.tests) || value.tests.length > limits.submitted) {
    throw new Error(`testList.tests must be an array of at most ${limits.submitted} entries`);
  }
  const tests = value.tests.map((entry: unknown, index): SubmittedTest => {
    if (
      !record(entry) ||
      (entry.kind !== "file" && entry.kind !== "command") ||
      !filled(entry.target, entry.kind === "file" ? limits.target : limits.command) ||
      typeof entry.reason !== "string"
    ) {
      throw new Error(`testList.tests[${index}] needs a kind, a target and a reason`);
    }
    // A command runs as written: without its `./` it is another program.
    const target =
      entry.kind === "file" ? entry.target.trim().replace(/^\.\//, "") : entry.target.trim();
    if (entry.kind === "file" && !isRepositoryTestPath(target)) {
      throw new Error(
        `testList.tests[${index}].target must be a path from the repository root, without ".."`,
      );
    }
    return {
      kind: entry.kind,
      target,
      reason: clip(entry.reason.trim(), limits.reason),
      ...submittedPart(entry, `testList.tests[${index}]`),
    };
  });
  const partNames = tests.reduce((sum, test) => sum + (test.tests?.length ?? 0), 0);
  if (partNames > limits.submittedPartNames) {
    throw new Error(
      `testList.tests names ${partNames} single tests, and ${limits.submittedPartNames} are the most. Name whole files instead`,
    );
  }
  const commands = (list: unknown, name: string, max: number, length: number): string[] => {
    if (!Array.isArray(list) || !list.every((entry) => typeof entry === "string")) {
      throw new Error(`testList.${name} must be an array of strings`);
    }
    return (list as string[])
      .map((entry) => clip(entry.trim(), length))
      .filter(Boolean)
      .slice(0, max);
  };
  const command = (candidate: unknown, name: string): string | null => {
    if (candidate === null || candidate === undefined) return null;
    if (!text(candidate, limits.command)) throw new Error(`testList.${name} is too long`);
    return candidate.trim() || null;
  };
  const testFilesCommand = command(value.testFilesCommand, "testFilesCommand");
  if (testFilesCommand && !testFilesCommand.includes("{files}")) {
    throw new Error("testList.testFilesCommand must contain {files} where the test paths go");
  }
  // What does not read as a claim is none, so it cannot spoil the list beside it.
  const cannotRunHere = (
    Array.isArray(value.cannotRunHere) ? (value.cannotRunHere as unknown[]) : []
  ).flatMap((entry): CannotRunHere[] => {
    if (!record(entry) || typeof entry.test !== "string" || typeof entry.missing !== "string") {
      return [];
    }
    const claim = {
      test: clip(entry.test.replaceAll("\0", "").trim(), limits.testName),
      missing: entry.missing.replace(/^[\s`'"]+|[\s`'"]+$/g, ""),
    };
    return claim.test && filled(claim.missing, limits.missingName) ? [claim] : [];
  });
  const noTestsReason =
    typeof value.noTestsReason === "string" && value.noTestsReason.trim()
      ? clip(value.noTestsReason.trim(), limits.note)
      : null;
  const fullSuiteRequest =
    typeof value.fullSuiteRequest === "string" && value.fullSuiteRequest.trim()
      ? clip(value.fullSuiteRequest.trim(), limits.note)
      : null;
  return {
    tests,
    checks: commands(value.checks, "checks", limits.checks, limits.command),
    testFilesCommand,
    fullSuiteCommand: command(value.fullSuiteCommand, "fullSuiteCommand"),
    ...(value.fullSuiteRequest === undefined ? {} : { fullSuiteRequest }),
    notCovered: commands(value.notCovered, "notCovered", limits.notes, limits.note),
    noTestsReason,
    ...(value.cannotRunHere === undefined
      ? {}
      : { cannotRunHere: cannotRunHere.slice(0, limits.cannotRunHere) }),
  };
}

/** Who put an entry on the list. Orkestrator's own entries cannot be removed by an agent. */
export const CHANGE_TEST_SOURCES = [
  "build",
  "prepare",
  "fix",
  "orkestrator",
  "project-rule",
] as const;
export type ChangeTestSource = (typeof CHANGE_TEST_SOURCES)[number];

/**
 * The steps that hand a list over: a build's Build and Fix, and a Multi
 * Review's Prepare and Address Findings. An entry one of them added is an
 * agent's claim.
 */
export const CHANGE_TEST_HANDOVER_STEPS = ["build", "prepare", "fix"] as const;
export type ChangeTestHandoverStep = (typeof CHANGE_TEST_HANDOVER_STEPS)[number];

export function isChangeTestHandoverStep(value: unknown): value is ChangeTestHandoverStep {
  return (CHANGE_TEST_HANDOVER_STEPS as readonly unknown[]).includes(value);
}

export const CHANGE_TEST_SOURCE_LABELS: Record<ChangeTestSource, string> = {
  build: "Build",
  prepare: "Prepare",
  fix: "Fix",
  orkestrator: "Orkestrator",
  "project-rule": "Project rule",
};

/**
 * - `pending`: has not run, or its result no longer applies.
 * - `skipped`: nothing in it ran. A file whose every test skipped itself still
 *   needs a result; a suite the project's own rules leave out for this change
 *   does not.
 * - `unfinished`: it started, or should have, and gave no result.
 */
export const CHANGE_TEST_STATUSES = [
  "pending",
  "passed",
  "failed",
  "skipped",
  "unfinished",
] as const;
export type ChangeTestStatus = (typeof CHANGE_TEST_STATUSES)[number];

/** One failing test of an entry, kept until it passes or proves not to be the change's. */
export interface ChangeTestFailure {
  file?: string;
  test: string;
  /** It failed in the entry's last run. One that did not may still have to pass. */
  open?: true;
  /** The change caused it, and no run has shown it pass since. */
  caused?: true;
  /** A Fix was asked about it. */
  asked?: true;
}

/**
 * The part of a test file a step asked for. Its pass is recorded as `unfinished` with
 * `passed`, never as `passed`: that one is for the whole file, and a version that does not
 * know parts then shows the file without a result and runs all of it.
 */
export interface ChangeTestPart {
  /** Full names of tests, as the step gave them. */
  tests: string[];
  /** Full names of modules, classes or describe blocks. */
  sections: string[];
  /** Why all of the file runs instead. It never becomes a part again. */
  whole?: string;
  /** It runs as a whole once more, whatever its tries say. */
  owed?: true;
  /** How many of the file's tests that are, once its tests were listed. */
  size?: ChangeTestPartSize;
  /** The run in progress, which the entry itself does not name (`commandId`). */
  run?: {
    runId: string;
    commandId: string;
    /** Every test it was asked for, by its id, and the command that runs the file. */
    asked: string[];
    command: string;
    cwd: string;
    /** The project's own rule runs it (`ChangeTestRunner.testsCommand`). */
    ruled?: true;
  };
  /**
   * The run in which every test of the part had its result and none failed. The entry of
   * one in which each of them skipped itself is `skipped`, and `passed` is then 0 here.
   */
  passed?: { runId: string; commandId: string; passed: number; skipped: number };
}

export interface ChangeTestPartSize {
  tests: number;
  total: number;
  /** The runner lists a whole package at once, so `total` is the package's. */
  package?: true;
}

export interface ChangeTestItem {
  /** Stable within a state. */
  id: string;
  /** `check` is a format, lint or type check; `command` a suite or a named command. */
  kind: "file" | "command" | "check";
  target: string;
  addedBy: ChangeTestSource;
  reason: string;
  status: ChangeTestStatus;
  /** The commit the result is for. */
  headRef?: string;
  /** The validation run and command that gave the result. */
  runId?: string;
  commandId?: string;
  durationMs?: number;
  /** Times it started. */
  attempts?: number;
  /** Why it ran, or has to run, more than once. */
  rerunReason?: string;
  /** The failure triage's worst verdict on a failed entry; `unrelated` was not caused by the change. */
  verdict?: ValidationFailureVerdict;
  /** What went wrong, or what the status leaves out. */
  detail?: string;
  /** What was tried to find the cause of a failure that stayed unclear, in whole sentences. */
  causeTried?: string;
  /**
   * A failed check the change caused, which the last Fix there was to ask left
   * failing. The build goes on with it, but its pull request is not ready.
   */
  unrepaired?: true;
  /** The suite entry whose run includes this file, so it is not run on its own. */
  coveredBy?: string;
  /**
   * Other commands on the list that run the same suite, inside a wrapper the
   * project's rules declare or without it. They do not run: this entry's result
   * counts for them.
   */
  otherForms?: string[];
  /** The files that failed in this suite and are entries of their own (`splitSuiteDetail`). */
  failedFiles?: string[];
  /** Every failure in it also happens without the change, on the target branch. */
  alreadyBroken?: true;
  /**
   * Its last finished run failed only in what fails on the target branch too. It
   * stays while the entry waits to run again, unlike the result itself.
   */
  knownBroken?: true;
  /**
   * The ticket names it. An entry no agent handed over is `addedBy`
   * `orkestrator`, the closest source older readers know.
   */
  ticket?: true;
  /** What on this machine, and not in the code, kept it from giving a result. */
  machineProblem?: string;
  /** It already ran a second time because of a machine problem. */
  machineRetried?: true;
  /**
   * How long it has waited for room on the machine without starting, over all
   * runs since it last had a result. Waiting is no result: it stays `pending`.
   */
  capacityWaitMs?: number;
  /**
   * Runs in a row that ended before it could start, how the last one ended, and
   * what kept it from starting.
   */
  unstarted?: { runs: number; reason: string; cause?: ChangeTestStopCause };
  /**
   * It was stopped partway, and later runs held only its tests without a result
   * ({@link PartialTestRun}). `kept` counts the tests the last run did not repeat, and
   * `ran` those it was asked for. Its own totals may hold others, because some runners
   * report what a filter left out as skipped.
   */
  continued?: {
    runs: number;
    /** Tests the later runs were asked for, of all it holds. */
    rest: number;
    total: number;
    kept: { passed: number; skipped: number };
    ran?: { passed: number; skipped: number };
  };
  /** A step asked for a part of this file only. Absent when all of it was asked for. */
  part?: ChangeTestPart;
  /** Runs that ended at this time limit at one commit, unchanged. */
  timedOut?: { headRef: string; limitMs: number; runs: number };
  /**
   * Every test in this file skipped itself in a command that then failed with
   * this exit code, although nothing it reported failed. From then on the file
   * runs without the others, which shows whether its skip is why. `refused`: it
   * then failed alone with the same exit code, and with nothing but skipped tests.
   */
  skipCheck?: { runId: string; commandId: string; exitCode: number; refused?: true };
  /**
   * It passed in such a command, so its pass is in doubt while it is unfinished.
   * It counts once these files that skipped themselves are `refused` alone and
   * `control`, a file that passed beside it, passes alone. All are entry ids.
   */
  besideSkip?: { skipped: string[]; control: string };
  /**
   * The change caused a failure of it, and it has not passed since, nor failed
   * for a reason that is not the change's. It cannot become a gap by not
   * running any more, or by failing in a way the evidence cannot place.
   */
  caused?: true;
  /**
   * Which of its tests that is, so that the others of a suite are judged by
   * themselves once those pass. Absent when the failures have no names, are too
   * many, or were recorded by an older version: then the entry answers as a whole.
   */
  failures?: ChangeTestFailure[];
  /** A Fix was asked for it once, which is all a gap gets. */
  fixAsked?: true;
  /** The change's own edit of the test rules leaves it out; the target branch's rules do not. */
  waived?: true;
  /**
   * It has no pass and does not hold the change: a test gap, with its reason in
   * words. Only the backend writes it.
   */
  gap?: string;
}

/**
 * How a list is judged. `required`: requested tests run for every change, and
 * an entry without a pass that no Fix settles is recorded as a gap instead of
 * stopping the workflow (`docs/architecture/test-step.md`, "Required checks").
 * A state without it was started before these rules and finishes without them.
 */
export type ChangeTestRules = "required";

/**
 * A test file, or a package its runner only takes whole, whose command was stopped
 * before all of it ran. Its entries have no result meanwhile, so a version that does
 * not know this runs them again as a whole. The finished tests count only at the
 * same commit, with the same command and the same packages and settings.
 */
export interface PartialTestRun {
  /** The entries one command settles together. */
  items: string[];
  headRef: string;
  /** The command, with `{files}` where the entries go, and where it runs. */
  command: string;
  cwd: string;
  /** The command runs a whole package, so its entries stay together. */
  package?: true;
  /** What was installed and set up when those tests ran (`environment-state.ts`). */
  environment: string;
  /** The tests that passed or skipped themselves, as their runner names them. */
  done: string[];
  /** Those of them that skipped themselves. */
  skipped: string[];
  /** Tests the first continued run was asked for, and all there are, once they were listed. */
  rest?: number;
  total?: number;
  /** A hash of the names in that list. Another list is one of another file. */
  listed?: string;
  durationMs: number;
  /** Runs that continued it, without those a person stopped. */
  runs: number;
  /** The continued run in progress, and every test it was asked for. */
  run?: { runId: string; commandId: string; asked: string[] };
  /** It gets one more run, whatever its tries say. */
  owed?: true;
  /** Why it runs as a whole from now on. Nothing is continued any more at this commit. */
  whole?: string;
}

/** A list handed over by one step and not checked yet. */
export interface ChangeTestHandover {
  by: ChangeTestHandoverStep;
  list: SubmittedTestList;
}

export interface ChangeTestRun {
  runId: string;
  headRef: string;
  startedAt: string;
  completedAt?: string;
  /** Entries it was started for. */
  items: number;
  /** Why this run was needed after an earlier one. */
  reason?: string;
  /**
   * Its worker gives no sign of life and it is not certain yet that nothing of it
   * still runs. How often it was told to end, when that is tried (again), and the
   * last sign of life while it does not answer.
   */
  lost?: {
    tries: number;
    retryAt: string;
    since?: string;
    /** Its process was seen to have ended. */
    ended?: true;
    /** It was told to end while its process was still there, so it did hang. */
    hung?: true;
  };
  /**
   * It was ended while its last tests only waited for room, because another one
   * had failed and Fix need not wait for them.
   */
  endedEarly?: true;
  /**
   * The commands that waited for room when it was ended so, and for how long
   * (ms). One can have run a part before that; it goes on waiting all the same.
   */
  stillQueued?: Array<{ commandId: string; waitedMs: number }>;
  /** It did not say that it ended so: how often it was told to, and when it is told again. */
  endAgain?: { tries: number; at: string };
  /** What was installed and set up when it started (`environment-state.ts`). */
  environment?: string;
  /**
   * Its commands whose tests can be continued after a stop, with `{files}` in them.
   * `package`: it runs a whole package, however many of its files are listed.
   */
  partable?: Array<{ commandId: string; command: string; cwd: string; package?: true }>;
}

/**
 * Why a Test step ended although listed tests had not run: the machine had no
 * room, their runner was lost, the machine's test queue did not answer, or
 * something else kept them from starting.
 */
export const CHANGE_TEST_STOP_CAUSES = [
  "no-room",
  "runner-lost",
  "queue-broken",
  "not-started",
] as const;
export type ChangeTestStopCause = (typeof CHANGE_TEST_STOP_CAUSES)[number];

/** A stop's cause for every surface that has no space for its reason. */
export interface ChangeTestStopWords {
  /** After "Not completed: ". */
  short: string;
  /** What the step does now. */
  step: string;
  /** After "The tests have not run: ". */
  because: string;
}

const STOP_WORDS: Record<ChangeTestStopCause, ChangeTestStopWords> = {
  "no-room": {
    short: "no room",
    step: "Waiting for room",
    because: "the machine had no room for them",
  },
  "runner-lost": {
    short: "runner lost",
    step: "Waiting for a new runner",
    because: "their runner was lost before they could start",
  },
  "queue-broken": {
    short: "test queue stuck",
    step: "Waiting for the test queue",
    because: "the machine's test queue did not answer",
  },
  "not-started": {
    short: "could not start",
    step: "Waiting to start again",
    because: "they could not start",
  },
};

/** A stop recorded without a cause is one for lack of room, the only one there was. */
export function changeTestStopWords(stop: { cause?: ChangeTestStopCause }): ChangeTestStopWords {
  return STOP_WORDS[stop.cause ?? "no-room"];
}

/** While the runner of the run in progress gives no sign of life. It is replaced by itself. */
const SILENT_RUNNER_WORDS: ChangeTestStopWords = {
  short: "runner hangs",
  step: "Runner does not answer",
  because: "their test runner does not answer",
};

/** A file a step named as a test although no test runner of the project takes it for one. */
export interface LeftOutTest {
  target: string;
  /** The step that named it. */
  addedBy: ChangeTestSource;
  /** Why that step said the change needs it. */
  reason: string;
}

/** A {@link CannotRunHere} and what Orkestrator made of it. */
export interface ChangeTestClaim extends CannotRunHere {
  /** Why it does not count. Absent while it was not checked, and once it holds. */
  problem?: string;
  /** The last results that held its test bore it out. */
  holds?: true;
}

export interface ChangeTestState {
  version: 1;
  rules?: ChangeTestRules;
  /** `finished` once every entry has a result, or no further run can give one. */
  status: "listed" | "running" | "finished";
  /** The commit the list was checked against. */
  headRef?: string;
  items: ChangeTestItem[];
  /** Files the whole suite has, for the list's size against it. */
  suiteFiles?: number;
  /** Why the list has the size it has. */
  notes: string[];
  /** What no listed test covers, or could not be checked. */
  notCovered: string[];
  /** Files left off the list because they are no tests. Later checks look at them again. */
  leftOut?: LeftOutTest[];
  runs: ChangeTestRun[];
  /** Entries that were stopped partway, with the tests that need no other run. */
  partial?: PartialTestRun[];
  /** Runs since the last code change, bounded so a test that never ends stops the step. */
  attempts: number;
  /** The checked list as it was handed over: its commands say how to run the entries. */
  submission?: SubmittedTestList;
  /** Lists handed over since the last check, oldest first, at most one per step. */
  handovers?: ChangeTestHandover[];
  /** What Fix sessions said this machine cannot run, newest last. */
  cannotRunHere?: ChangeTestClaim[];
  /** The failures the last repair was asked for, so the same ones are not sent round again. */
  repair?: { headRef: string; targets: string[] };
  /** What is wrong with the handed-over list, once a step was asked to correct it. */
  listProblem?: string;
  /** Why the change goes on without any test, in the words of the step that said so. */
  noTestsReason?: string;
  /** A step was asked to correct the list and did not, so it is not asked again. */
  listAsked?: true;
  /** What the list itself still lacks after that: a gap no entry stands for. */
  listGap?: string;
  /**
   * The machine had no room for a listed test within the overall limit, or the
   * test could not start in several runs in a row (`cause`), so the step ended
   * without testing the change. It starts again by itself at `retryAt`. Until
   * those tests ran, the change does not count as tested.
   */
  capacityStop?: { reason: string; at: string; retryAt: string; cause?: ChangeTestStopCause };
  /** The next run waits until then, because the last ones ended before a test could start. */
  startAfter?: string;
  /** Fix rounds asked for gaps alone, which do not count towards the round limit. */
  gapRounds?: number;
  /** The build rounds those were, so a rewind drops the ones it takes back. */
  gapIterations?: number[];
}

/** Keeps a newly handed-over list until it is checked; a step's newer list replaces its older one. */
export function handOverTests(
  state: ChangeTestState | undefined,
  by: ChangeTestHandover["by"],
  list: SubmittedTestList,
): ChangeTestState {
  const base = state ?? newChangeTestState();
  const claims = list.cannotRunHere ?? [];
  const known = (base.cannotRunHere ?? []).filter(
    (claim) => !claims.some((one) => one.test === claim.test && one.missing === claim.missing),
  );
  return {
    ...base,
    // A claim made again is checked again.
    ...(claims.length > 0
      ? { cannotRunHere: [...known, ...claims].slice(-CHANGE_TEST_LIMITS.cannotRunHere) }
      : {}),
    handovers: [...(base.handovers ?? []).filter((entry) => entry.by !== by), { by, list }],
  };
}

export function newChangeTestState(rules?: ChangeTestRules): ChangeTestState {
  return {
    version: 1,
    ...(rules ? { rules } : {}),
    status: "listed",
    items: [],
    notes: [],
    notCovered: [],
    runs: [],
    attempts: 0,
  };
}

const isStopCause = (value: unknown): boolean =>
  (CHANGE_TEST_STOP_CAUSES as readonly unknown[]).includes(value);

const names = (value: unknown, limit: number = CHANGE_TEST_LIMITS.partialTests): boolean =>
  Array.isArray(value) && value.length <= limit && value.every((name) => filled(name, 8_192));

const isTestSplit = (value: unknown): boolean =>
  record(value) && uint(value.passed) && uint(value.skipped);

function isPartialTestRun(value: unknown): value is PartialTestRun {
  const limits = CHANGE_TEST_LIMITS;
  return (
    record(value) &&
    names(value.items, limits.requestedItems) &&
    sha(value.headRef) &&
    filled(value.command, limits.command) &&
    filled(value.cwd, limits.target) &&
    optional(value.package, (flag) => flag === true) &&
    filled(value.environment, 200) &&
    names(value.done) &&
    names(value.skipped) &&
    optional(value.rest, uint) &&
    optional(value.total, uint) &&
    optional(value.listed, (hash) => filled(hash, 200)) &&
    uint(value.durationMs) &&
    uint(value.runs) &&
    optional(
      value.run,
      (run) =>
        record(run) && filled(run.runId, 200) && filled(run.commandId, 64) && names(run.asked),
    ) &&
    optional(value.owed, (entry) => entry === true) &&
    optional(value.whole, (entry) => filled(entry, limits.note))
  );
}

const isCount = (value: unknown): boolean =>
  record(value) && uint(value.tests) && uint(value.total);
const isRunOf = (value: unknown): value is Record<string, unknown> =>
  record(value) && filled(value.runId, 200) && filled(value.commandId, 64);

function isChangeTestPart(value: unknown): value is ChangeTestPart {
  const limits = CHANGE_TEST_LIMITS;
  return (
    record(value) &&
    names(value.tests) &&
    names(value.sections) &&
    optional(value.whole, (entry) => filled(entry, limits.note)) &&
    optional(value.owed, (entry) => entry === true) &&
    optional(value.size, isCount) &&
    optional(
      value.run,
      (run) =>
        isRunOf(run) &&
        names(run.asked) &&
        filled(run.command, limits.command) &&
        filled(run.cwd, limits.target) &&
        optional(run.ruled, (flag) => flag === true),
    ) &&
    optional(
      value.passed,
      (passed) => isRunOf(passed) && uint(passed.passed) && uint(passed.skipped),
    )
  );
}

function isChangeTestItem(value: unknown): value is ChangeTestItem {
  const limits = CHANGE_TEST_LIMITS;
  return (
    record(value) &&
    filled(value.id, 64) &&
    (value.kind === "file" || value.kind === "command" || value.kind === "check") &&
    filled(value.target, limits.command) &&
    CHANGE_TEST_SOURCES.includes(value.addedBy as ChangeTestSource) &&
    text(value.reason, limits.reason) &&
    CHANGE_TEST_STATUSES.includes(value.status as ChangeTestStatus) &&
    optional(value.headRef, sha) &&
    optional(value.runId, (entry) => filled(entry, 200)) &&
    optional(value.commandId, (entry) => filled(entry, 64)) &&
    optional(value.durationMs, uint) &&
    optional(value.attempts, uint) &&
    optional(value.rerunReason, (entry) => text(entry, limits.reason)) &&
    optional(value.verdict, (entry) =>
      VALIDATION_FAILURE_VERDICTS.includes(entry as ValidationFailureVerdict),
    ) &&
    optional(value.detail, (entry) => text(entry, limits.note)) &&
    optional(value.causeTried, (entry) => filled(entry, limits.note)) &&
    optional(value.unrepaired, (entry) => entry === true) &&
    optional(value.coveredBy, (entry) => filled(entry, 64)) &&
    optional(
      value.otherForms,
      (entry) =>
        Array.isArray(entry) &&
        entry.length <= limits.otherForms &&
        entry.every((form) => filled(form, limits.command)),
    ) &&
    optional(
      value.failedFiles,
      (entry) =>
        Array.isArray(entry) &&
        entry.length <= limits.splitFiles &&
        entry.every((file) => filled(file, limits.command)),
    ) &&
    optional(value.alreadyBroken, (entry) => entry === true) &&
    optional(value.knownBroken, (entry) => entry === true) &&
    optional(value.ticket, (entry) => entry === true) &&
    optional(value.machineProblem, (entry) => filled(entry, limits.note)) &&
    optional(value.machineRetried, (entry) => entry === true) &&
    optional(value.capacityWaitMs, uint) &&
    optional(
      value.unstarted,
      (entry) =>
        record(entry) &&
        uint(entry.runs) &&
        filled(entry.reason, limits.note) &&
        optional(entry.cause, isStopCause),
    ) &&
    optional(
      value.continued,
      (entry) =>
        record(entry) &&
        [entry.runs, entry.rest, entry.total].every(uint) &&
        isTestSplit(entry.kept) &&
        optional(entry.ran, isTestSplit),
    ) &&
    optional(value.part, isChangeTestPart) &&
    optional(
      value.timedOut,
      (entry) => record(entry) && sha(entry.headRef) && uint(entry.limitMs) && uint(entry.runs),
    ) &&
    optional(
      value.skipCheck,
      (entry) =>
        record(entry) &&
        filled(entry.runId, 200) &&
        filled(entry.commandId, 64) &&
        Number.isSafeInteger(entry.exitCode) &&
        optional(entry.refused, (flag) => flag === true),
    ) &&
    optional(
      value.besideSkip,
      (entry) =>
        record(entry) &&
        filled(entry.control, 64) &&
        Array.isArray(entry.skipped) &&
        entry.skipped.length > 0 &&
        entry.skipped.length <= limits.requestedItems &&
        entry.skipped.every((id) => filled(id, 64)),
    ) &&
    optional(value.caused, (entry) => entry === true) &&
    optional(
      value.failures,
      (entries) =>
        Array.isArray(entries) &&
        entries.length <= limits.failures &&
        entries.every(
          (entry) =>
            record(entry) &&
            filled(entry.test, limits.testName) &&
            optional(entry.file, (file) => filled(file, limits.target)) &&
            [entry.open, entry.caused, entry.asked].every((flag) =>
              optional(flag, (set) => set === true),
            ),
        ),
    ) &&
    optional(value.fixAsked, (entry) => entry === true) &&
    optional(value.waived, (entry) => entry === true) &&
    optional(value.gap, (entry) => filled(entry, limits.note))
  );
}

function isSubmittedTestList(value: unknown): value is SubmittedTestList {
  try {
    parseSubmittedTestList(value);
    return true;
  } catch {
    return false;
  }
}

export function isChangeTestState(value: unknown): value is ChangeTestState {
  const limits = CHANGE_TEST_LIMITS;
  const notes = (list: unknown): boolean =>
    Array.isArray(list) &&
    list.length <= limits.notes &&
    list.every((entry) => text(entry, limits.note));
  return (
    record(value) &&
    value.version === 1 &&
    optional(value.rules, (entry) => entry === "required") &&
    (value.status === "listed" || value.status === "running" || value.status === "finished") &&
    optional(value.headRef, sha) &&
    Array.isArray(value.items) &&
    // Suites, checks and Rust packages come on top of the bounded file list.
    value.items.length <= limits.requestedItems + limits.items &&
    value.items.every(isChangeTestItem) &&
    new Set(value.items.map((item) => item.id)).size === value.items.length &&
    optional(value.suiteFiles, uint) &&
    notes(value.notes) &&
    notes(value.notCovered) &&
    Array.isArray(value.runs) &&
    value.runs.length <= limits.runs &&
    value.runs.every(
      (run) =>
        record(run) &&
        filled(run.runId, 200) &&
        sha(run.headRef) &&
        date(run.startedAt) &&
        optional(run.completedAt, date) &&
        uint(run.items) &&
        optional(run.reason, (entry) => text(entry, limits.note)) &&
        optional(
          run.lost,
          (entry) =>
            record(entry) &&
            uint(entry.tries) &&
            date(entry.retryAt) &&
            optional(entry.since, date) &&
            optional(entry.ended, (seen) => seen === true) &&
            optional(entry.hung, (seen) => seen === true),
        ) &&
        optional(run.endedEarly, (entry) => entry === true) &&
        optional(
          run.stillQueued,
          (entries) =>
            Array.isArray(entries) &&
            entries.length <= 32 &&
            entries.every(
              (entry) => record(entry) && filled(entry.commandId, 64) && uint(entry.waitedMs),
            ),
        ) &&
        optional(run.endAgain, (entry) => record(entry) && uint(entry.tries) && date(entry.at)) &&
        optional(run.environment, (entry) => filled(entry, 200)) &&
        optional(
          run.partable,
          (entries) =>
            Array.isArray(entries) &&
            entries.length <= 32 &&
            entries.every(
              (entry) =>
                record(entry) &&
                filled(entry.commandId, 64) &&
                filled(entry.command, limits.command) &&
                filled(entry.cwd, limits.target) &&
                optional(entry.package, (flag) => flag === true),
            ),
        ),
    ) &&
    optional(
      value.partial,
      (entries) =>
        Array.isArray(entries) &&
        entries.length <= limits.partialRuns &&
        entries.every(isPartialTestRun),
    ) &&
    uint(value.attempts) &&
    optional(
      value.leftOut,
      (entries) =>
        Array.isArray(entries) &&
        entries.length <= limits.requestedItems &&
        entries.every(
          (entry) =>
            record(entry) &&
            filled(entry.target, limits.command) &&
            CHANGE_TEST_SOURCES.includes(entry.addedBy as ChangeTestSource) &&
            text(entry.reason, limits.reason),
        ),
    ) &&
    optional(value.submission, isSubmittedTestList) &&
    optional(
      value.handovers,
      (entries) =>
        Array.isArray(entries) &&
        entries.length <= 2 &&
        entries.every(
          (entry) =>
            record(entry) && isChangeTestHandoverStep(entry.by) && isSubmittedTestList(entry.list),
        ),
    ) &&
    optional(
      value.cannotRunHere,
      (entries) =>
        Array.isArray(entries) &&
        entries.length <= limits.cannotRunHere &&
        entries.every(
          (entry) =>
            record(entry) &&
            filled(entry.test, limits.testName) &&
            filled(entry.missing, limits.missingName) &&
            optional(entry.problem, (problem) => filled(problem, limits.note)) &&
            optional(entry.holds, (holds) => holds === true),
        ),
    ) &&
    optional(
      value.repair,
      (entry) =>
        record(entry) &&
        sha(entry.headRef) &&
        Array.isArray(entry.targets) &&
        entry.targets.length <= limits.requestedItems + limits.items &&
        entry.targets.every((target) => filled(target, limits.command)),
    ) &&
    optional(value.listProblem, (entry) => text(entry, limits.note)) &&
    optional(value.noTestsReason, (entry) => filled(entry, limits.note)) &&
    optional(value.listAsked, (entry) => entry === true) &&
    optional(value.listGap, (entry) => filled(entry, limits.note)) &&
    optional(
      value.capacityStop,
      (entry) =>
        record(entry) &&
        filled(entry.reason, limits.note) &&
        date(entry.at) &&
        date(entry.retryAt) &&
        optional(entry.cause, isStopCause),
    ) &&
    optional(value.startAfter, date) &&
    optional(value.gapRounds, uint) &&
    optional(
      value.gapIterations,
      (entry) => Array.isArray(entry) && entry.length <= 100 && entry.every(uint),
    )
  );
}

/** The part of its file an entry runs; undefined once all of it runs. */
export function changeTestPart(item: ChangeTestItem): ChangeTestPart | undefined {
  return item.part && !item.part.whole ? item.part : undefined;
}

/**
 * Whether the part of a file an entry asked for passed. That says nothing about the rest of
 * the file, so it is no pass of it. One that ran again since has another run to answer for.
 */
export function isPassedPart(item: ChangeTestItem): boolean {
  const passed = changeTestPart(item)?.passed;
  return (
    passed !== undefined &&
    item.status === "unfinished" &&
    !item.gap &&
    passed.runId === item.runId &&
    passed.commandId === item.commandId
  );
}

/** Names and sections of a part that a prompt or a page spells out. */
const SHOWN_PART_NAMES = 20;

/** The first names of a part, its section before its tests, and how many more it has. */
export function shownPartNames({ sections, tests }: Pick<ChangeTestPart, "sections" | "tests">): {
  names: string[];
  more: number;
} {
  const all = [...sections, ...tests];
  const names = all.slice(0, SHOWN_PART_NAMES);
  return { names, more: all.length - names.length };
}

/** "orders, cart > adds and 4 more" */
export function partNamesText(part: Pick<ChangeTestPart, "sections" | "tests">): string {
  const { names, more } = shownPartNames(part);
  return `${names.join(", ")}${more > 0 ? ` and ${more.toLocaleString("en-US")} more` : ""}`;
}

/** "12 of 750 tests in objects"; undefined for a whole file, or before its tests were listed. */
export function changeTestPartText(item: ChangeTestItem): string | undefined {
  const size = changeTestPart(item)?.size;
  if (!size) return undefined;
  const number = (value: number) => value.toLocaleString("en-US");
  const name = item.target.slice(item.target.lastIndexOf("/") + 1);
  const where = size.package
    ? "its package"
    : name.replace(/(?:[._](?:test|spec))?\.[^.]+$/i, "").replace(/^test_/, "") || name;
  return `${number(size.tests)} of ${number(size.total)} tests in ${where}`;
}

/** Whether every test of a listed file skipped itself, so nothing was tested. */
export function isSkippedTestFile(item: ChangeTestItem): boolean {
  return item.kind === "file" && item.status === "skipped";
}

const SPLIT_SUITE = "Every test passed except in ";

/** Whether files that failed in a suite marked as passed are entries of their own. */
export function isSplitSuite(item: ChangeTestItem): boolean {
  return item.kind === "command" && item.detail?.startsWith(SPLIT_SUITE) === true;
}

/** What a failed suite says once the files that failed in it are entries of their own. */
export function splitSuiteDetail(files: number): string {
  return `${SPLIT_SUITE}${files} ${files === 1 ? "file" : "files"}, listed separately.`;
}

/**
 * Whether a suite marked as passed really passed as a whole: the files that
 * failed in it are listed on their own, and one of them may still be open.
 * Other files say nothing about it. A record that does not name its files, one
 * of an older version or with too many, waits for every file on the list.
 */
export function suitePassedWhole(state: ChangeTestState, item: ChangeTestItem): boolean {
  if (item.status !== "passed") return false;
  if (!isSplitSuite(item)) return true;
  const own = item.failedFiles && new Set(item.failedFiles);
  return state.items.every(
    (entry) =>
      entry.kind !== "file" || entry.status === "passed" || own?.has(entry.target) === false,
  );
}

/**
 * Whether an entry is a command of the ticket that Orkestrator may not or
 * cannot run as written, so it never started.
 */
export function isRefusedTicketCheck(item: ChangeTestItem): boolean {
  return item.ticket === true && item.status === "unfinished" && item.runId === undefined;
}

/** Whether the list is judged by the rules for required checks. */
export function requiresChangeTests(state: Pick<ChangeTestState, "rules"> | undefined): boolean {
  return state?.rules === "required";
}

/**
 * Entries without a result that are not recorded as a gap. A part that passed has the result
 * it was asked for, although its file has none.
 */
export function unsettledChangeTests(state: ChangeTestState): ChangeTestItem[] {
  return state.items.filter(
    (item) =>
      !item.gap &&
      !isPassedPart(item) &&
      (item.status === "pending" || item.status === "unfinished" || isSkippedTestFile(item)),
  );
}

/** A failed entry the evidence says was already broken, or is not the change's. */
export function isPreExistingChangeTestFailure(item: ChangeTestItem): boolean {
  return item.status === "failed" && item.verdict === "unrelated";
}

/** Failures the change has to answer for, or that the evidence cannot place. */
export function blockingChangeTestFailures(state: ChangeTestState): ChangeTestItem[] {
  return state.items.filter(
    (item) => !item.gap && item.status === "failed" && !isPreExistingChangeTestFailure(item),
  );
}

/**
 * The failures Fix can start on although other tests have not run yet: those the
 * change has to answer for, and those the evidence cannot place, of which Fix gets
 * one look. Only under the rules for required checks.
 */
export function changeTestFailuresForFix(state: ChangeTestState): ChangeTestItem[] {
  if (!requiresChangeTests(state)) return [];
  return blockingChangeTestFailures(state).filter(
    (item) =>
      !isUnrepairedCheck(item) &&
      (needsChangeTestPass(item) || (item.fixAsked !== true && item.machineProblem === undefined)),
  );
}

/** Whether the build goes on although this check still fails because of the change. */
export function isUnrepairedCheck(item: ChangeTestItem): boolean {
  return item.unrepaired === true && item.kind === "check" && item.status === "failed";
}

/** The checks a build goes on with although the change makes them fail. */
export function unrepairedChecks(state: ChangeTestState | undefined): ChangeTestItem[] {
  return state?.items.filter(isUnrepairedCheck) ?? [];
}

/** Since when the runner of the run in progress has not answered, or undefined while it does. */
export function silentTestRunner(state: ChangeTestState | undefined): string | undefined {
  const run = state?.runs.at(-1);
  return run?.completedAt === undefined ? run?.lost?.since : undefined;
}

/** Why the step's tests are not running now, or undefined while nothing is in their way. */
export function changeTestHoldWords(
  state: ChangeTestState | undefined,
): ChangeTestStopWords | undefined {
  if (state?.capacityStop) return changeTestStopWords(state.capacityStop);
  return silentTestRunner(state) === undefined ? undefined : SILENT_RUNNER_WORDS;
}

/** Everything without a pass that is neither a gap nor the target branch's own failure. */
export function openChangeTests(state: ChangeTestState): ChangeTestItem[] {
  return [...unsettledChangeTests(state), ...blockingChangeTestFailures(state)];
}

/** What of it still holds the build. A check no Fix is left for holds only the merge. */
export function holdingChangeTests(state: ChangeTestState): ChangeTestItem[] {
  return openChangeTests(state).filter((item) => !isUnrepairedCheck(item));
}

/** Records that a Fix is asked for these entries, and which of their tests it is shown. */
export function askFixFor(items: readonly ChangeTestItem[]): void {
  for (const item of items) {
    if (item.alreadyBroken) continue;
    item.fixAsked = true;
    for (const failure of item.failures ?? []) failure.asked = true;
  }
}

/** Forgets that a Fix was asked for an entry, so that it may be asked once more. */
export function forgetFixAsked(item: ChangeTestItem): void {
  delete item.fixAsked;
  for (const failure of item.failures ?? []) delete failure.asked;
}

/**
 * Whether the change has to answer for an entry without a pass, so it goes to
 * Fix until it passes or the rounds are used up. Everything else that is open
 * becomes a gap. A caused failure that no longer runs, or whose next failure
 * the evidence cannot place, is still one, unless a problem of the machine
 * keeps it from running. A suite answers only until the tests in it that failed
 * because of the change passed (`failures`), whatever else fails in it.
 */
export function needsChangeTestPass(item: ChangeTestItem): boolean {
  if (item.gap || (item.status === "failed" && item.machineProblem !== undefined)) return false;
  if (item.status === "failed") {
    return item.verdict === "related" || (item.caused === true && item.verdict !== "unrelated");
  }
  return (
    item.caused === true &&
    item.machineProblem === undefined &&
    (item.status === "unfinished" || isSkippedTestFile(item))
  );
}

export interface ChangeTestCounts {
  files: number;
  commands: number;
  checks: number;
  /** Without a suite one of whose files is still open: that file is counted. */
  passed: number;
  failed: number;
  /** Not caused by the change. One that is a gap as well is counted there. */
  preExisting: number;
  /** Suites the project's rules leave out for this change. */
  skipped: number;
  /** Entries without a result that are no gap, files that skipped themselves included. */
  unsettled: number;
  /** Entries recorded as a gap: none of them passed. */
  gaps: number;
  addedByOrkestrator: number;
  /** Files of which only a part ran, and passed. They are in no other count but `files`. */
  parts?: number;
}

export function countChangeTests(state: ChangeTestState): ChangeTestCounts {
  const count = (test: (item: ChangeTestItem) => boolean) => state.items.filter(test).length;
  const parts = count(isPassedPart);
  return {
    files: count((item) => item.kind === "file"),
    commands: count((item) => item.kind === "command"),
    checks: count((item) => item.kind === "check"),
    passed: count((item) => suitePassedWhole(state, item)),
    failed: blockingChangeTestFailures(state).length,
    preExisting: count((item) => !item.gap && isPreExistingChangeTestFailure(item)),
    skipped: count((item) => item.status === "skipped" && !isSkippedTestFile(item)),
    unsettled: unsettledChangeTests(state).length,
    gaps: count((item) => item.gap !== undefined),
    addedByOrkestrator: count(
      (item) => item.addedBy === "orkestrator" || item.addedBy === "project-rule",
    ),
    ...(parts > 0 ? { parts } : {}),
  };
}

/** "Runs 12 of 5,208 test files, 1 suite and 3 checks." */
export function changeTestSizeText(state: ChangeTestState): string {
  const counts = countChangeTests(state);
  const number = (value: number) => value.toLocaleString("en-US");
  const files = state.suiteFiles
    ? `${number(counts.files)} of ${number(state.suiteFiles)} test files`
    : `${number(counts.files)} test ${counts.files === 1 ? "file" : "files"}`;
  const inPart = state.items.filter((item) => changeTestPart(item) !== undefined).length;
  const parts = [inPart > 0 ? `${files} (${number(inPart)} only in part)` : files];
  if (counts.commands) {
    parts.push(
      `${counts.commands} ${counts.commands === 1 ? "suite or command" : "suites or commands"}`,
    );
  }
  if (counts.checks) parts.push(`${counts.checks} ${counts.checks === 1 ? "check" : "checks"}`);
  const last = parts.pop()!;
  const size = parts.length ? `${parts.join(", ")} and ${last}` : last;
  // Checked, so a missing size is one nobody knows.
  return state.headRef && state.suiteFiles === undefined
    ? `${size}; how many tests the whole project has is unknown`
    : size;
}
