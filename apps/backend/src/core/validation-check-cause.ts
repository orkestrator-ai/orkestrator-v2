/**
 * Finds out why a format, lint, type or guard check failed. Such a check names
 * no test, so the classifier and the rerun of test files
 * (`validation-merge-base-rerun.ts`) have nothing to say about it.
 *
 * Two things can tell, and neither needs to know the tool: which changed files
 * its errors name, and what the same command does on the commit the change
 * started from. That commit is checked out in a throwaway folder, with a copy of
 * the installed packages, and only the failed check runs there. The reviewed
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

/** Most failed checks that are looked at, which is as many as a list may name. */
export const MAX_FAILED_CHECKS = 12;
/** All repeats on the base commit together. */
export const CHECK_BASE_BUDGET_MS = 300_000;
const CHECKOUT_TIMEOUT_MS = 120_000;
const PACKAGES_TIMEOUT_MS = 120_000;
const CLEANUP_TIMEOUT_MS = 60_000;
const MIN_STEP_MS = 5_000;

/**
 * Gives the checkout the installed packages of the worktree, as copies: a link
 * would let its packages reach the changed code through the workspace links in
 * there. Files are cloned where the disk can, which takes no space.
 */
const PACKAGES_SCRIPT = `
  cd "$1" || exit 1
  git ls-files --others --ignored --exclude-standard --directory -z |
    while IFS= read -r -d '' entry; do
      entry="\${entry%/}"
      case "$entry" in */node_modules/*|node_modules/*) continue ;; esac
      case "\${entry##*/}" in node_modules|.venv|venv|vendor) ;; *) continue ;; esac
      parent="$(dirname "./$entry")"
      [ -d "$2/$parent" ] && [ ! -e "$2/$entry" ] || continue
      if [ -L "$entry" ]; then
        real="$(cd "$entry" && pwd -P)" && ln -s "$real" "$2/$entry" || exit 1
      elif [ "$(uname)" = Darwin ]; then
        cp -cRp "$entry" "$2/$entry" || exit 1
      else
        cp -a --reflink=auto "$entry" "$2/$entry" 2>/dev/null ||
          { rm -rf -- "$2/$entry"; cp -a "$entry" "$2/$entry"; } || exit 1
      fi
    done
  exit "\${PIPESTATUS[1]}"
`;

/** Runs the check as the validation worker does, and keeps the end of its output. */
const CHECK_SCRIPT = `
  cd "$1" || exit 126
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
  command: string;
  cwd: string;
  stdoutPath: string | null;
  stderrPath: string | null;
  durationMs: number;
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
  /**
   * Runs `use` with a way to start programs outside the worktree, once the
   * machine has room for it. Answers why not otherwise.
   */
  onBase: (
    use: (exec: MergeBaseRerunExec, checkoutDir: string) => Promise<void>,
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

async function readOutput(
  runner: EnvironmentCommandRunner,
  root: string,
  { stdoutPath, stderrPath }: FailedCheck,
): Promise<{ output: CheckOutput; cut: boolean }> {
  const roots = namesOf(root);
  const streams = await Promise.all(
    [stdoutPath, stderrPath].map(async (file) =>
      file ? await runner("tail", ["-c", String(CHECK_OUTPUT_BYTES), "--", file], 30_000) : "",
    ),
  );
  return {
    output: { text: streams.filter(Boolean).join("\n\n"), roots },
    cut: streams.some((text) => isCut({ text, roots })),
  };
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
  const error = errorExcerpt(lines, at, VALIDATION_CHECK_CAUSE_TEXT_LENGTH, check.command);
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
          `Its errors were searched for a file this change touches, and none was found. ${why}`,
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
  if (reading.cut || base.cut)
    return byName("It fails on the target branch too, with too much output to compare.");
  const { same, added, comparable } = compareOutputs(lines, base.lines, reading.check.command);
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

/** Why each of these checks failed, by its key. Never rejects for what a check does. */
export async function explainFailedChecks(
  options: ExplainFailedChecksOptions,
): Promise<Map<string, ValidationCheckCause>> {
  const { runner, root, mergeBase } = options;
  const causes = new Map<string, ValidationCheckCause>();
  const added = new Set(options.addedFiles);
  const open: Reading[] = [];
  let tracked: string[] | undefined;
  for (const check of options.checks.slice(0, MAX_FAILED_CHECKS)) {
    let reading: Reading;
    try {
      const { output, cut } = await readOutput(runner, root, check);
      const lines = outputLines(output);
      const mentions = mentionsOf(lines, options.changedFiles, check.command);
      if (mentions.length > 0)
        tracked ??= (await runner("git", ["ls-files", "-z"], 60_000)).split("\0").filter(Boolean);
      const clear = mentions.filter((entry) => !entry.weak && !isAmbiguous(entry, tracked ?? []));
      const named = clear.find((entry) => added.has(entry.file)) ?? clear[0];
      reading = { check, lines, cut, mentions: clear, ...(named ? { named } : {}) };
    } catch {
      causes.set(check.key, { cause: "unclear", tried: "Its output could not be read." });
      continue;
    }
    const cause = fromOutput(reading, added);
    if (cause) causes.set(check.key, cause);
    else open.push(reading);
  }
  if (open.length === 0) return causes;
  const changesPackages = options.changedFiles.some(
    (file) => isLockFile(file) || isPackageManifest(file),
  );
  const settle = (reading: Reading, base: BaseRun): void => {
    causes.set(reading.check.key, judgeCheck(reading, base, changesPackages));
  };
  if (mergeBase) {
    const problem = await options.onBase((exec, checkoutDir) =>
      repeatOnBase({ ...options, mergeBase, exec, checkoutDir, open, settle }),
    );
    if (problem)
      for (const reading of open) if (!causes.has(reading.check.key)) settle(reading, { problem });
  }
  for (const reading of open)
    if (!causes.has(reading.check.key))
      settle(reading, { problem: "The commit this change started from is unknown." });
  return causes;
}

/** Runs the open checks on the base commit, one after the other, and settles each. */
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
  open: readonly Reading[];
  settle: (reading: Reading, base: BaseRun) => void;
  exec: MergeBaseRerunExec;
  checkoutDir: string;
  mergeBase: string;
}): Promise<void> {
  const deadline = now() + budgetMs;
  const left = (cap = budgetMs) => Math.min(cap, Math.floor(deadline - now()));
  const settled = new Set<Reading>();
  const give = (reading: Reading, base: BaseRun): void => {
    settled.add(reading);
    settle(reading, base);
  };
  const rest = (problem: string): void => {
    for (const reading of open) if (!settled.has(reading)) give(reading, { problem });
  };
  let quiescent = true;
  const step: MergeBaseRerunExec = async (script, args, timeoutMs) => {
    quiescent = false;
    const result = await exec(script, args, timeoutMs);
    quiescent = result.quiescent !== false;
    return result;
  };
  const ok = (result: MergeBaseRerunResult): boolean =>
    quiescent && result.exitCode === 0 && !result.timedOut && !result.truncated;
  try {
    const checkout = await step(
      CHECKOUT_SCRIPT,
      [checkoutDir, mergeBase],
      left(CHECKOUT_TIMEOUT_MS),
    );
    if (!ok(checkout) || checkout.output.trim() !== mergeBase) {
      rest("The commit this change started from could not be checked out to compare with.");
      return;
    }
    const packages = await step(PACKAGES_SCRIPT, [root, checkoutDir], left(PACKAGES_TIMEOUT_MS));
    if (!ok(packages)) {
      rest("The installed packages could not be copied to repeat it on the target branch.");
      return;
    }
    for (const reading of open) {
      const { command, cwd, durationMs } = reading.check;
      if (left() < Math.max(MIN_STEP_MS, durationMs)) {
        give(reading, {
          problem: "There was not enough time to repeat it on the target branch.",
        });
        continue;
      }
      const run = await step(
        CHECK_SCRIPT,
        [path.posix.join(checkoutDir, cwd), command, checkoutDir],
        left(),
      );
      if (run.timedOut || !quiescent || run.truncated || run.exitCode === null) {
        give(reading, {
          problem: "It was repeated on the target branch and did not finish there.",
        });
        if (!quiescent) return;
        continue;
      }
      const output = { text: run.output, roots: namesOf(checkoutDir) };
      give(reading, {
        lines: outputLines(output),
        cut: isCut(output),
        passed: run.exitCode === 0,
      });
    }
  } catch {
    // Said below, for each check that has no answer yet.
  } finally {
    rest("It could not be repeated on the target branch.");
    // What may still be running could write there, so its folder stays.
    if (quiescent) await exec(CLEANUP_SCRIPT, [checkoutDir], CLEANUP_TIMEOUT_MS).catch(() => null);
  }
}
