/**
 * Finds out why a format, lint, type or guard check failed. Such a check names
 * no test, so the classifier and the rerun of test files
 * (`validation-merge-base-rerun.ts`) have nothing to say about it.
 *
 * Two things can tell, and neither needs to know the tool: which changed files
 * its errors name, and what the same command does on the commit the change
 * started from. That commit is checked out in a throwaway folder, with a copy of
 * the installed packages, and only the failed check runs there. Each check gets
 * such a folder of its own, so none sees what another wrote. The reviewed
 * worktree is never touched. See `docs/architecture/test-step.md`, "Why a check
 * failed".
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  VALIDATION_CHECK_CAUSE_TEXT_LENGTH,
  type ValidationCheckCause,
} from "@orkestrator/protocol/validation-failure-triage";
import type { EnvironmentCommandRunner } from "./commands/index.js";
import { isLockFile, isPackageManifest } from "./review/index.js";
import {
  CHECK_OUTPUT_BYTES,
  compareOutputs,
  errorExcerpt,
  isCut,
  mentionsOf,
  outputLines,
  type CheckOutput,
  type FileMention,
} from "./validation-check-output.js";
import type { MergeBaseRerunExec, MergeBaseRerunResult } from "./validation-merge-base-process.js";
import { CHECKOUT_SCRIPT, CLEANUP_SCRIPT } from "./validation-merge-base-rerun.js";

/** Most failed checks that are repeated on the base commit. The output of every one is read. */
export const MAX_CHECK_REPEATS = 12;
/** All repeats on the base commit together. */
export const CHECK_BASE_BUDGET_MS = 300_000;
const CHECKOUT_TIMEOUT_MS = 120_000;
const PACKAGES_TIMEOUT_MS = 120_000;
const CLEANUP_TIMEOUT_MS = 60_000;
const MIN_STEP_MS = 5_000;

/**
 * Gives the checkout the installed packages of the worktree, as copies: a link
 * would let its packages reach the changed code through the workspace links in
 * there. Files are cloned where the disk can, which takes no space. A package's
 * folder that is a link in the checkout could lead out of it, so nothing is
 * written through one and the step fails instead.
 */
const PACKAGES_SCRIPT = `
  cd "$1" || exit 1
  dest="$(cd "$2" && pwd -P)" || exit 1
  git ls-files --others --ignored --exclude-standard --directory -z |
    while IFS= read -r -d '' entry; do
      entry="\${entry%/}"
      case "$entry" in */node_modules/*|node_modules/*) continue ;; esac
      name="\${entry##*/}"
      case "$name" in node_modules|.venv|venv|vendor) ;; *) continue ;; esac
      case "$entry" in */*) parent="$dest/\${entry%/*}" ;; *) parent="$dest" ;; esac
      [ -d "$parent" ] || continue
      [ "$(cd "$parent" && pwd -P)" = "$parent" ] || exit 1
      if [ -e "$parent/$name" ] || [ -L "$parent/$name" ]; then continue; fi
      from="$entry"
      if [ -L "$entry" ]; then from="$(cd "$entry" && pwd -P)" || exit 1; fi
      if [ "$(uname)" = Darwin ]; then
        cp -cRp "$from" "$parent/$name" || exit 1
      else
        cp -a --reflink=auto "$from" "$parent/$name" 2>/dev/null ||
          { rm -rf -- "$parent/$name"; cp -a "$from" "$parent/$name"; } || exit 1
      fi
    done
  exit "\${PIPESTATUS[1]}"
`;

/** Runs the check as the validation worker does, and keeps the end of its output. */
const CHECK_SCRIPT = `
  cd "$1" || exit 126
  # A link in place of its folder could lead out of the checkout.
  case "$(pwd -P)/" in "$(cd "$3" && pwd -P)"/*) ;; *) exit 126 ;; esac
  # The supervisor puts its own Bun first, and the check has to find the project's.
  PATH="\${PATH#*:}"
  export PATH ORKESTRATOR_REVIEW_VALIDATION=1
  # mise refuses a configuration in a folder nobody trusted.
  export MISE_TRUSTED_CONFIG_PATHS="$3:$(cd "$3" && pwd -P)\${MISE_TRUSTED_CONFIG_PATHS:+:$MISE_TRUSTED_CONFIG_PATHS}"
  bash -lc 'eval "$1"' check "$2" 2>&1 | tail -c ${CHECK_OUTPUT_BYTES}
  exit "\${PIPESTATUS[0]}"
`;

export interface FailedCheck {
  /** As the package names it, with the folder it ran in. */
  key: string;
  /** What really ran, which need not be what was planned. Null when no record says so. */
  command: string | null;
  cwd: string;
  stdoutPath: string | null;
  stderrPath: string | null;
  /** What its output hashed to when it ended. One without a digest is not read. */
  stdoutSha256?: string;
  stderrSha256?: string;
  durationMs: number;
  /** The scheduler labels it held while it ran. A repeat has to hold them too. */
  resources?: readonly string[];
}

export interface ExplainFailedChecksOptions {
  checks: readonly FailedCheck[];
  /** Files the change adds, edits or deletes, and those of them that are new. */
  changedFiles: readonly string[];
  addedFiles: readonly string[];
  /** The commit the change started from; null when Git could not name it. */
  mergeBase: string | null;
  /** The reviewed worktree. */
  root: string;
  runner: EnvironmentCommandRunner;
  /** The end of what a check printed, one text per stream. Rejects unless it is what was recorded. */
  readOutput: (check: FailedCheck) => Promise<readonly string[]>;
  /**
   * Runs `use` with a way to start programs outside the worktree, once the
   * machine has room for it and the labels in `resources` are free. Answers why
   * not otherwise.
   */
  onBase: (
    use: (exec: MergeBaseRerunExec, checkoutDir: string) => Promise<void>,
    resources: readonly string[],
  ) => Promise<string | undefined>;
  budgetMs?: number;
  now?: () => number;
}

/** What one check's own output says, before anything else is tried. */
interface Reading {
  check: FailedCheck;
  lines: string[];
  cut: boolean;
  /** Its errors that name a changed file and can mean no other. */
  mentions: FileMention[];
  /** One of them, in a file that is new where there is one. */
  named?: FileMention;
  /** Nothing is known of its output. */
  unread?: true;
  /** What kept it from being searched for a changed file. */
  problem?: string;
}

type BaseRun = { lines: string[]; cut: boolean; passed: boolean } | { problem: string };

const clip = (text: string): string =>
  text.length <= VALIDATION_CHECK_CAUSE_TEXT_LENGTH
    ? text
    : `${text.slice(0, VALIDATION_CHECK_CAUSE_TEXT_LENGTH - 1)}…`;

/** A path as text, its end when it is long: that is what tells files apart. */
const shown = (file: string): string => `\`${file.length <= 90 ? file : `…${file.slice(-89)}`}\``;

/** The folder under every name its programs may print for it. */
function namesOf(folder: string): string[] {
  const names = new Set([folder]);
  try {
    names.add(realpathSync(folder));
  } catch {
    // A folder in a container has no other name here.
  }
  for (const name of names) if (/^\/(?:tmp|var)\//.test(name)) names.add(`/private${name}`);
  return [...names];
}

/** Whether another file of the repository ends in what the output printed. */
function isAmbiguous({ file, suffix }: FileMention, tracked: readonly string[]): boolean {
  return (
    suffix !== undefined &&
    tracked.some((other) => other !== file && (other === suffix || other.endsWith(`/${suffix}`)))
  );
}

/** What the output alone settles: an error in a file that is not there without the change. */
function fromOutput(
  reading: Reading,
  added: ReadonlySet<string>,
): ValidationCheckCause | undefined {
  const { named } = reading;
  return named && added.has(named.file)
    ? conclude(
        reading,
        "change",
        `Its error names ${shown(named.file)}, which this change added.`,
        [named.line],
      )
    : undefined;
}

function conclude(
  { check, lines }: Reading,
  cause: ValidationCheckCause["cause"],
  tried: string,
  at: readonly number[],
): ValidationCheckCause {
  const error = errorExcerpt(
    lines,
    at,
    VALIDATION_CHECK_CAUSE_TEXT_LENGTH,
    check.command ?? undefined,
  );
  return { cause, tried: clip(tried), ...(error ? { error } : {}) };
}

/** Puts what the output names and what the base commit showed together. */
export function judgeCheck(
  reading: Reading,
  base: BaseRun,
  changesPackages: boolean,
): ValidationCheckCause {
  const { lines, named } = reading;
  const at = named ? [named.line] : [];
  const byName = (why: string): ValidationCheckCause =>
    named
      ? conclude(
          reading,
          "change",
          `Its error names ${shown(named.file)}, which this change touches. ${why}`,
          at,
        )
      : conclude(
          reading,
          "unclear",
          `${reading.problem ?? "Its errors were searched for a file this change touches, and none was found."} ${why}`,
          at,
        );
  if ("problem" in base) return byName(base.problem);
  if (base.passed)
    return conclude(
      reading,
      "change",
      "It passes on the commit this change started from, and fails with the change.",
      at,
    );
  if (reading.unread)
    return byName("It fails on the target branch too, for a reason unknown here.");
  if (reading.cut || base.cut)
    return byName("It fails on the target branch too, with too much output to compare.");
  const { same, added, comparable } = compareOutputs(
    lines,
    base.lines,
    reading.check.command ?? undefined,
  );
  if (same)
    return changesPackages
      ? byName(
          "It fails the same way on the target branch, but with the packages of this change, which also edits the list of packages.",
        )
      : conclude(
          reading,
          "target",
          "It was repeated on the commit this change started from and fails there with the same errors.",
          at,
        );
  if (comparable && added.length > 0) {
    const fresh = reading.mentions.find((entry) => added.includes(entry.line));
    return conclude(
      reading,
      "change",
      fresh
        ? `It fails on the target branch too, but not with this error, which names ${shown(fresh.file)}.`
        : "It fails on the target branch too, but this change adds errors to it.",
      fresh ? [fresh.line] : added,
    );
  }
  return byName("It was repeated on the target branch and fails there for another reason.");
}

/** Reads what each check printed, and which changed files its errors name. */
async function readChecks(options: ExplainFailedChecksOptions): Promise<Reading[]> {
  const { runner, root, readOutput, changedFiles } = options;
  const roots = namesOf(root);
  const added = new Set(options.addedFiles);
  /** Every file of the repository; null when Git could not list them. */
  let tracked: string[] | null | undefined;
  const readings: Reading[] = [];
  for (const check of options.checks) {
    let streams: readonly string[];
    try {
      streams = await readOutput(check);
    } catch {
      readings.push({
        check,
        lines: [],
        cut: false,
        mentions: [],
        unread: true,
        problem: "Its output could not be read.",
      });
      continue;
    }
    const output: CheckOutput = { text: streams.filter(Boolean).join("\n\n"), roots };
    const lines = outputLines(output);
    const errors = mentionsOf(lines, changedFiles, check.command ?? undefined, output).filter(
      ({ weak }) => !weak,
    );
    if (errors.some(({ suffix }) => suffix !== undefined) && tracked === undefined)
      tracked = await runner("git", ["ls-files", "-z"], 60_000).then(
        (files) => files.split("\0").filter(Boolean),
        () => null,
      );
    const mentions = errors.filter(
      (entry) => entry.suffix === undefined || (tracked && !isAmbiguous(entry, tracked)),
    );
    const named = mentions.find((entry) => added.has(entry.file)) ?? mentions[0];
    readings.push({
      check,
      lines,
      cut: streams.some((text) => isCut({ text, roots })),
      mentions,
      ...(named ? { named } : {}),
      ...(errors.length > mentions.length && tracked === null
        ? {
            problem:
              "Its error may name a file of this change, but Git could not list the files it could mean.",
          }
        : {}),
    });
  }
  return readings;
}

/** Why each of these checks failed, by its key. Never rejects for what a check does. */
export async function explainFailedChecks(
  options: ExplainFailedChecksOptions,
): Promise<Map<string, ValidationCheckCause>> {
  const { mergeBase } = options;
  const causes = new Map<string, ValidationCheckCause>();
  const added = new Set(options.addedFiles);
  const changesPackages = options.changedFiles.some(
    (file) => isLockFile(file) || isPackageManifest(file),
  );
  const settle = (reading: Reading, base: BaseRun): void => {
    causes.set(reading.check.key, judgeCheck(reading, base, changesPackages));
  };
  const open: Repeat[] = [];
  for (const reading of await readChecks(options)) {
    const cause = fromOutput(reading, added);
    const { command } = reading.check;
    if (cause) causes.set(reading.check.key, cause);
    else if (!mergeBase)
      settle(reading, { problem: "The commit this change started from is unknown." });
    else if (command === null)
      settle(reading, {
        problem:
          "Another command ran in its place and its record does not say which, so it was not repeated.",
      });
    else if (open.length >= MAX_CHECK_REPEATS)
      settle(reading, {
        problem: `It was not repeated on the target branch, where at most ${MAX_CHECK_REPEATS} checks are.`,
      });
    else open.push({ reading, command });
  }
  if (!mergeBase || open.length === 0) return causes;
  const problem = await options.onBase(
    (exec, checkoutDir) => repeatOnBase({ ...options, mergeBase, exec, checkoutDir, open, settle }),
    [...new Set(open.flatMap(({ reading }) => reading.check.resources ?? []))],
  );
  for (const { reading } of open)
    if (!causes.has(reading.check.key))
      settle(reading, { problem: problem ?? "It could not be repeated on the target branch." });
  return causes;
}

/** A check that only the base commit can explain, with what to run there. */
interface Repeat {
  reading: Reading;
  command: string;
}

/**
 * Runs the open checks on the base commit, one after the other, and settles each.
 * Every one starts from a new checkout: a check may write files before it fails,
 * and the next one has to see what was committed.
 */
async function repeatOnBase({
  open,
  settle,
  exec,
  checkoutDir,
  mergeBase,
  root,
  budgetMs = CHECK_BASE_BUDGET_MS,
  now = () => performance.now(),
}: Pick<ExplainFailedChecksOptions, "root" | "budgetMs" | "now"> & {
  open: readonly Repeat[];
  settle: (reading: Reading, base: BaseRun) => void;
  exec: MergeBaseRerunExec;
  checkoutDir: string;
  mergeBase: string;
}): Promise<void> {
  const deadline = now() + budgetMs;
  const left = (cap = budgetMs) => Math.max(1, Math.min(cap, Math.floor(deadline - now())));
  const settled = new Set<Reading>();
  const give = (reading: Reading, base: BaseRun): void => {
    settled.add(reading);
    settle(reading, base);
  };
  const rest = (problem: string): void => {
    for (const { reading } of open) if (!settled.has(reading)) give(reading, { problem });
  };
  let quiescent = true;
  let started = false;
  const step: MergeBaseRerunExec = async (script, args, timeoutMs) => {
    quiescent = false;
    const result = await exec(script, args, timeoutMs);
    quiescent = result.quiescent !== false;
    return result;
  };
  const ok = (result: MergeBaseRerunResult): boolean =>
    quiescent && result.exitCode === 0 && !result.timedOut && !result.truncated;
  /** Runs one check in a new checkout, or answers that no check can have one. */
  const repeat = async ({ reading, command }: Repeat): Promise<string | undefined> => {
    const { cwd, durationMs } = reading.check;
    const late = (): boolean => {
      if (left() >= Math.max(MIN_STEP_MS, durationMs)) return false;
      give(reading, { problem: "There was not enough time to repeat it on the target branch." });
      return true;
    };
    if (late()) return undefined;
    started = true;
    const checkout = await step(
      CHECKOUT_SCRIPT,
      [checkoutDir, mergeBase],
      left(CHECKOUT_TIMEOUT_MS),
    );
    if (!ok(checkout) || checkout.output.trim() !== mergeBase)
      return "The commit this change started from could not be checked out to compare with.";
    const packages = await step(PACKAGES_SCRIPT, [root, checkoutDir], left(PACKAGES_TIMEOUT_MS));
    if (!ok(packages))
      return "The installed packages could not be copied to repeat it on the target branch.";
    if (late()) return undefined;
    const run = await step(
      CHECK_SCRIPT,
      [path.posix.join(checkoutDir, cwd), command, checkoutDir],
      left(),
    );
    if (run.timedOut || !quiescent || run.truncated || run.exitCode === null) {
      give(reading, { problem: "It was repeated on the target branch and did not finish there." });
      return undefined;
    }
    const output = { text: run.output, roots: namesOf(checkoutDir) };
    give(reading, {
      lines: outputLines(output),
      cut: isCut(output),
      passed: run.exitCode === 0,
    });
    return undefined;
  };
  for (const entry of open) {
    let problem: string | undefined;
    started = false;
    try {
      problem = await repeat(entry);
    } catch {
      problem = "It could not be repeated on the target branch.";
    }
    if (!started && problem === undefined) continue;
    // What may still be running could write there, so its folder stays.
    const removed =
      quiescent &&
      (await exec(CLEANUP_SCRIPT, [checkoutDir], CLEANUP_TIMEOUT_MS).then(
        (result) => result.exitCode === 0 && result.quiescent !== false,
        () => false,
      ));
    if (problem === undefined && removed) continue;
    rest(problem ?? "It could not be repeated on the target branch.");
    return;
  }
}
