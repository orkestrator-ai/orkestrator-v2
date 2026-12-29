/**
 * Chooses which of the tests the scan found go on the list, and says why each
 * is there and what was left to a full run.
 *
 * A change to one widely used file must not turn a small list into the full
 * suite, so the tests of a file, a dependency or a setting compete for a fixed
 * number of places and the nearest win. A test the change edits, one that names
 * a changed file and one that searches its folder always get a place.
 *
 * Places a changed file's direct tests leave free go to nearby tests, which
 * reach it through one other file in its folder. They never replace a direct
 * test, and one limit holds for all of them together. A test that runs anyway
 * takes none of these places.
 */
import type { ChangeTestScan, DirectTestReason, NearbyUse, TestUse } from "./scanner.js";

/** Tests a changed file, script or package with a changed dependency adds at most. */
export const NEAREST_TESTS = 25;
/** Nearby tests a change adds at most, over all changed files. */
export const NEARBY_TESTS = 50;
/** Tests that stand for one package when the test setup changes. */
export const SETUP_SAMPLE = 3;
/** Tests a changed dependency or a changed setup adds at most, over all packages. */
export const SHARED_TESTS = 100;
/** Rust packages a shared manifest, lock file or setting adds at most, beside the edited ones. */
export const RUST_PACKAGES = 20;

export interface SelectedTest {
  file: string;
  reason: string;
  why: DirectTestReason | "nearby";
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

/** The test files on the list before Orkestrator adds what it finds. */
export interface ListedTests {
  /** Asked for by the ticket, a step or a rule of the project, so they run whatever is found. */
  requested: ReadonlySet<string>;
  /** Added by Orkestrator in an earlier check, so they compete for the same places again. */
  found: ReadonlySet<string>;
}

const NONE_LISTED: ListedTests = { requested: new Set(), found: new Set() };

const byName = (one: string, other: string): number => (one < other ? -1 : one > other ? 1 : 0);

/**
 * The nearby tests that get a place, beside the ones that run already. Those
 * take none. The changed files take turns, each with its nearest that is not
 * on the list yet, so one file does not take every place.
 */
function selectNearby(
  scan: Pick<ChangeTestScan, "direct" | "nearby">,
  runs: (file: string) => boolean,
  canRun: (file: string) => boolean,
): {
  added: Map<string, NearbyUse>;
  /** Those that cannot run here take no place. The list says why each does not run. */
  blocked: Map<string, NearbyUse>;
  /** Those without a place. */
  rest: string[];
} {
  const direct = new Map<string, Set<string>>();
  for (const { file, via, reason, uses } of scan.direct) {
    for (const use of uses ?? [{ group: via, via, reason }]) {
      if (use.reason !== "imports" && use.reason !== "names-path") continue;
      direct.set(use.group, (direct.get(use.group) ?? new Set<string>()).add(file));
    }
  }
  const byChange = new Map<string, NearbyUse[]>();
  const blocked = new Map<string, NearbyUse>();
  for (const use of scan.nearby ?? []) {
    if (runs(use.file)) continue;
    if (!canRun(use.file)) {
      blocked.set(use.file, use);
      continue;
    }
    const known = byChange.get(use.via);
    if (known) known.push(use);
    else byChange.set(use.via, [use]);
  }
  const nearest = (one: NearbyUse, other: NearbyUse): number =>
    one.distance - other.distance || byName(one.file, other.file);
  const changes = [...byChange].map(([via, uses]) => ({
    uses: uses.sort(nearest),
    free: NEAREST_TESTS - (direct.get(via)?.size ?? 0),
  }));
  const added = new Map<string, NearbyUse>();
  while (added.size < NEARBY_TESTS) {
    const turn = changes
      .flatMap((change) => {
        const use = change.free > 0 && change.uses.find(({ file }) => !added.has(file));
        return use ? [{ change, use }] : [];
      })
      .sort((one, other) => nearest(one.use, other.use));
    if (turn.length === 0) break;
    for (const { change, use } of turn) {
      // Another changed file may have added the same test in this turn.
      if (added.size >= NEARBY_TESTS || added.has(use.file)) continue;
      added.set(use.file, use);
      change.free -= 1;
    }
  }
  const files = new Set(changes.flatMap(({ uses }) => uses.map(({ file }) => file)));
  return { added, blocked, rest: [...files].filter((file) => !added.has(file)).sort(byName) };
}

export function selectTests(
  scan: Pick<ChangeTestScan, "direct" | "nearby" | "setup">,
  /** Tests a rule of the project decides about, so searching a folder adds none of them. */
  ruled: ReadonlySet<string> = new Set(),
  /** Whether a test can run on its own here. One that cannot stands for no other. */
  canRun: (file: string) => boolean = () => true,
  listed: ListedTests = NONE_LISTED,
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

  const nearby = selectNearby(
    scan,
    (file) => chosen.has(file) || listed.requested.has(file),
    canRun,
  );
  // Whatever brings a test onto the list, it is not left out.
  const isLeft = (file: string): boolean =>
    !chosen.has(file) &&
    !nearby.added.has(file) &&
    !listed.requested.has(file) &&
    !listed.found.has(file);
  const left: string[] = [];
  const over = limited
    .map(({ entries, reason }) => ({
      reason,
      via: entries[0]!.use.via,
      all: entries.length,
      left: entries.filter(({ file }) => isLeft(file)).length,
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
  // The sentences above count these already. The one about setup names no sample.
  const counted = new Set(
    limited
      .filter(({ reason }) => reason !== "setup")
      .flatMap(({ entries }) => entries.map(({ file }) => file)),
  );
  const rest = nearby.rest.filter((file) => isLeft(file) && !counted.has(file));
  if (rest.length > 0) {
    left.push(
      `${count(rest.length, "more test file")} ${rest.length === 1 ? "reaches" : "reach"} a changed file through one other file in its folder: ${names(rest)}. ${rest.length === 1 ? "It is" : "They are"} left to a full run, because such tests only fill the ${NEAREST_TESTS} places of a changed file that its direct tests leave free, and at most ${NEARBY_TESTS} are added in all.`,
    );
  }
  const direct = [...chosen]
    .map(([file, use]) => ({
      file,
      reason: reasonFor(use),
      why: use.reason,
      distance: use.distance,
    }))
    .sort((one, other) => one.distance - other.distance);
  return {
    // Direct tests first: a list that is still too long loses its end.
    tests: [
      ...direct,
      ...[...nearby.added.values(), ...nearby.blocked.values()].map(
        ({ file, via, through, distance }) => ({
          file,
          reason: `Reaches ${via} through ${through}.`,
          why: "nearby" as const,
          distance,
        }),
      ),
    ],
    left,
  };
}

const HOW: Array<[string, ReadonlyArray<SelectedTest["why"]>]> = [
  ["edited by the change", ["changed"]],
  ["using or reading a changed file", ["imports", "names-path", "script"]],
  ["reaching a changed file through one other file in its folder", ["nearby"]],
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
