/**
 * Chooses which of the tests the scan found go on the list, and says why each
 * is there and what was left to a full run.
 *
 * A change to one widely used file must not turn a small list into the full
 * suite, so the tests of a file, a dependency or a setting compete for a fixed
 * number of places and the nearest win. A test the change edits, one that names
 * a changed file and one that searches its folder always get a place.
 */
import type { ChangeTestScan, DirectTestReason, TestUse } from "./scanner.js";

/** Tests a changed file, script or package with a changed dependency adds at most. */
export const NEAREST_TESTS = 25;
/** Tests that stand for one package when the test setup changes. */
export const SETUP_SAMPLE = 3;
/** Tests a changed dependency or a changed setup adds at most, over all packages. */
export const SHARED_TESTS = 100;
/** Rust packages a shared manifest, lock file or setting adds at most, beside the edited ones. */
export const RUST_PACKAGES = 20;

export interface SelectedTest {
  file: string;
  reason: string;
  why: DirectTestReason;
  distance: number;
}

export interface Selection {
  tests: SelectedTest[];
  /** What a limit left out, for the reader. */
  left: string[];
}

function names(files: readonly string[], shown = 3): string {
  const rest = files.length - shown;
  return rest > 0 ? `${files.slice(0, shown).join(", ")} and ${rest} more` : files.join(", ");
}

const count = (value: number, noun: string): string =>
  `${value.toLocaleString("en-US")} ${noun}${value === 1 ? "" : "s"}`;

/** Why one test is on the list, in a sentence. */
function reasonFor(use: TestUse): string {
  switch (use.reason) {
    case "changed":
      return use.group === "changed" ? "The change edits this test." : `Uses ${use.via} directly.`;
    case "imports":
      return use.name
        ? `Uses ${use.name}, whose entry in ${use.via} changed.`
        : `Uses ${use.via} directly.`;
    case "names-path":
      return `Reads ${use.via}.`;
    case "searches":
      return `Searches the files in ${use.name ?? "the changed folder"}, where ${use.via} changed.`;
    case "dependency":
      return use.distance < 3
        ? `Uses ${use.name}, which ${use.via} changes.`
        : `Its package depends on ${use.name}, which ${use.via} changes.`;
    case "script":
      return `Names ${use.name}, which ${use.via} changes.`;
    case "setup":
      return `Starts with ${use.via}. It is one of a few tests that stand for ${use.name === "." ? "the root package" : use.name}.`;
  }
}

/** Reasons whose tests share {@link SHARED_TESTS} places over all their groups. */
const SHARED: readonly DirectTestReason[] = ["dependency", "setup"];
const LIMITED: readonly DirectTestReason[] = ["imports", "script", ...SHARED];

export function selectTests(
  scan: Pick<ChangeTestScan, "direct" | "setup">,
  /** Tests a rule of the project decides about, so searching a folder adds none of them. */
  ruled: ReadonlySet<string> = new Set(),
  /** Whether a test can run on its own here. One that cannot stands for no other. */
  canRun: (file: string) => boolean = () => true,
): Selection {
  // By reason as well: a test that names a changed file always runs, and one
  // that imports it competes with the others that do.
  const groups = new Map<string, Array<{ file: string; use: TestUse }>>();
  /** Setup and the packages it reaches, with whether a test there can stand for them. */
  const sampled = new Map<string, { via: string; name: string; runs: boolean }>();
  for (const entry of scan.direct) {
    const uses = entry.uses ?? [
      { group: entry.via, via: entry.via, reason: entry.reason, distance: 0 },
    ];
    for (const use of uses) {
      if (use.reason === "searches" && ruled.has(entry.file)) continue;
      if (use.reason === "setup") {
        const runs = canRun(entry.file);
        const known = sampled.get(use.group);
        sampled.set(use.group, {
          via: use.via,
          name: use.name ?? ".",
          runs: runs || known?.runs === true,
        });
        if (!runs) continue;
      }
      const key = `${use.group}\0${use.reason}`;
      const known = groups.get(key);
      if (known) known.push({ file: entry.file, use });
      else groups.set(key, [{ file: entry.file, use }]);
    }
  }
  const chosen = new Map<string, TestUse>();
  const choose = (file: string, use: TestUse): void => {
    const known = chosen.get(file);
    // What the test does with the change says more than a shared setting.
    const rank = (one: TestUse): number => (SHARED.includes(one.reason) ? 1_000 : 0) + one.distance;
    if (!known || rank(use) < rank(known)) chosen.set(file, use);
  };
  const sharedGroups = (reason: DirectTestReason): number =>
    [...groups.values()].filter(([first]) => first!.use.reason === reason).length;
  const limits = {
    dependency: Math.max(
      1,
      Math.min(NEAREST_TESTS, Math.floor(SHARED_TESTS / Math.max(1, sharedGroups("dependency")))),
    ),
    setup: Math.max(
      1,
      Math.min(SETUP_SAMPLE, Math.floor(SHARED_TESTS / Math.max(1, sharedGroups("setup")))),
    ),
  };
  const placed: Record<string, number> = {};
  const limited: Array<{ entries: Array<{ file: string; use: TestUse }>; reason: string }> = [];
  for (const entries of groups.values()) {
    entries.sort(
      (left, right) => left.use.distance - right.use.distance || (left.file < right.file ? -1 : 1),
    );
    const reason = entries[0]!.use.reason;
    let limit = Number.POSITIVE_INFINITY;
    if (LIMITED.includes(reason)) {
      limit = reason === "dependency" || reason === "setup" ? limits[reason] : NEAREST_TESTS;
      if (SHARED.includes(reason)) {
        limit = Math.min(limit, SHARED_TESTS - (placed[reason] ?? 0));
        placed[reason] = (placed[reason] ?? 0) + Math.min(limit, entries.length);
      }
      limited.push({ entries, reason });
    }
    for (const { file, use } of entries.slice(0, limit)) choose(file, use);
  }

  const left: string[] = [];
  const over = limited
    .map(({ entries, reason }) => ({
      reason,
      via: entries[0]!.use.via,
      all: entries.length,
      left: entries.filter(({ file }) => !chosen.has(file)).length,
    }))
    .filter((group) => group.left > 0)
    .sort((one, other) => other.left - one.left);
  const files = over.filter(({ reason }) => reason === "imports" || reason === "script");
  for (const group of files.slice(0, 3)) {
    left.push(
      `${group.via} is used by ${count(group.all, "test file")}. The nearest ${group.all - group.left} run, and ${group.left.toLocaleString("en-US")} are left to a full run.`,
    );
  }
  if (files.length > 3) {
    left.push(
      `${count(files.length - 3, "more changed file")} ${files.length === 4 ? "is" : "are"} used by more tests than the list takes (${names(files.slice(3).map(({ via }) => via))}). The nearest run, and the rest is left to a full run.`,
    );
  }
  const packages = over.filter(({ reason }) => reason === "dependency");
  if (packages.length > 0) {
    const rest = packages.reduce((sum, group) => sum + group.left, 0);
    left.push(
      `Dependencies changed in ${names([...new Set(packages.map(({ via }) => via))])}. The tests nearest to them run; ${count(rest, "more test file")} of the packages that use them ${rest === 1 ? "is" : "are"} left to a full run.`,
    );
  }
  for (const setup of (scan.setup ?? []).filter(({ tests }) => tests > 0).slice(0, 3)) {
    left.push(
      `${setup.file} is setup for ${count(setup.tests, "test file")} in ${count(setup.packages, "package")}. The tests that check it and a small sample of the others run; a full run covers the rest.`,
    );
  }
  const without = [...sampled.values()].filter(({ runs }) => !runs);
  if (without.length > 0) {
    left.push(
      `No test of ${names(without.map(({ name }) => (name === "." ? "the root package" : name)))} can run on its own here, so none stands for the change to ${names([...new Set(without.map(({ via }) => via))])}.`,
    );
  }
  return {
    tests: [...chosen]
      .map(([file, use]) => ({
        file,
        reason: reasonFor(use),
        why: use.reason,
        distance: use.distance,
      }))
      .sort((one, other) => one.distance - other.distance),
    left,
  };
}

const HOW: Array<[string, readonly DirectTestReason[]]> = [
  ["edited by the change", ["changed"]],
  ["using or reading a changed file", ["imports", "names-path", "script"]],
  ["searching a folder with changed files", ["searches"]],
  ["for a changed dependency", ["dependency"]],
  ["as a sample for changed test setup", ["setup"]],
];

/** "12 using or reading a changed file" and so on, for the tests Orkestrator found. */
export function howChosen(tests: readonly SelectedTest[]): string[] {
  return HOW.flatMap(([text, reasons]) => {
    const found = tests.filter(({ why }) => reasons.includes(why)).length;
    return found > 0 ? [`${found} ${text}`] : [];
  });
}
