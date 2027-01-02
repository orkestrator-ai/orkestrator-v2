/**
 * Test gaps: required checks without a pass that no Fix settles, each with its
 * reason. A gap never holds a build, a Multi Review or a merge. It is reported,
 * and every surface words it from here: the Test step, Notes, the pull request
 * and the message to a coordinator.
 *
 * The opposite case is here too: a check the change still makes fail once no Fix
 * is left. It does not hold the build either, but its pull request is not ready,
 * and every surface says so in the same words.
 *
 * Browser-safe. See `docs/architecture/test-step.md`, "Test gaps" and "A check
 * that still fails after the last round".
 */
import { unrepairedChecks, type ChangeTestState } from "./change-tests.js";

/** What every surface calls a change with gaps. */
export const TESTS_NEED_A_LOOK = "Tests need a look";

export interface TestGapGroup {
  reason: string;
  /** The files and commands with this reason; empty when the list itself has the gap. */
  targets: string[];
}

/** Every gap with its reason. Entries with the same reason share one group. */
export function testGapGroups(state: ChangeTestState | undefined): TestGapGroup[] {
  if (!state) return [];
  const groups = new Map<string, string[]>();
  if (state.listGap) groups.set(state.listGap, []);
  for (const item of state.items) {
    if (!item.gap) continue;
    const targets = groups.get(item.gap);
    if (targets) targets.push(item.target);
    else groups.set(item.gap, [item.target]);
  }
  return [...groups].map(([reason, targets]) => ({ reason, targets }));
}

export function testGapCount(state: ChangeTestState | undefined): number {
  if (!state) return 0;
  return state.items.filter((item) => item.gap).length + (state.listGap ? 1 : 0);
}

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;
/** A target as inline code, whatever backticks or line breaks it holds. */
function code(target: string): string {
  const text = flat(target);
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(([ticks]) => ticks.length));
  const fence = "`".repeat(longest + 1);
  return longest > 0 ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

const LINE_TARGETS = 2;

/**
 * The gaps in one line of at most `max` characters for a message, or undefined
 * without any: "Tests need a look: `npm run e2e` (…); and 2 more."
 */
export function testGapLine(state: ChangeTestState | undefined, max = 400): string | undefined {
  const total = testGapCount(state);
  if (total === 0) return undefined;
  let line = `${TESTS_NEED_A_LOOK}: `;
  let named = 0;
  for (const { reason, targets } of testGapGroups(state)) {
    const shown = targets.slice(0, LINE_TARGETS);
    const names = shown.map((target) => code(clip(flat(target), 60))).join(", ");
    const why = clip(flat(reason), 100).replace(/\.$/, "");
    const part = `${named > 0 ? "; " : ""}${names ? `${names} (${why})` : why}`;
    // Room for "; and 1500 more." stays. The first one always fits.
    if (named > 0 && line.length + part.length > max - 16) break;
    line += part;
    named += shown.length || 1;
  }
  const rest = total - named;
  return `${line}${rest > 0 ? `; and ${rest} more` : ""}.`;
}

/** What every surface calls a change one of whose checks still fails because of it. */
export const NOT_READY_TO_MERGE = "Not ready to merge";

/**
 * The checks the change still makes fail, in one line of about `max` characters,
 * or undefined without any: "Not ready to merge: `npm run lint` still fails
 * because of this change. Exit code 1. …"
 */
export function unrepairedCheckLine(
  state: ChangeTestState | undefined,
  max = 600,
): string | undefined {
  const [first, ...rest] = unrepairedChecks(state);
  if (!first) return undefined;
  const more =
    rest.length > 0
      ? ` So ${rest.length === 1 ? "does" : "do"} ${code(clip(flat(rest[0]!.target), 60))}${rest.length > 1 ? ` and ${rest.length - 1} more` : ""}.`
      : "";
  const says = `${NOT_READY_TO_MERGE}: ${code(clip(flat(first.target), 100))} still fails because of this change.`;
  const detail = flat(first.detail ?? "");
  const room = max - says.length - more.length - 1;
  return `${says}${more}${detail && room > 20 ? ` ${clip(detail, room)}` : ""}`;
}

/** Characters of one section; a pull request description holds 65,536. */
const SECTION_LENGTH = 20_000;

/** The same as the pull request states it, ready to copy; empty without any. */
export function unrepairedCheckSection(state: ChangeTestState | undefined): string {
  const checks = unrepairedChecks(state);
  if (checks.length === 0) return "";
  const lines: string[] = [];
  let length = 0;
  for (const { target, detail } of checks) {
    const line = `- ${code(target)} still fails because of this change.${detail ? ` ${flat(detail)}` : ""}`;
    // The first one is always there, and whole: a half error helps nobody.
    if (lines.length > 0 && length + line.length > SECTION_LENGTH) break;
    length += line.length + 1;
    lines.push(line);
  }
  const rest = checks.length - lines.length;
  if (rest > 0) lines.push(`- ${rest} more, listed in the Test step.`);
  return `### ${NOT_READY_TO_MERGE}\n\n${lines.join("\n")}`;
}

/** The gaps as the pull request states them, ready to copy; empty without any. */
export function testGapSection(state: ChangeTestState | undefined): string {
  const total = testGapCount(state);
  if (total === 0) return "";
  const lines: string[] = [];
  let length = 0;
  let listed = 0;
  const push = (line: string): boolean => {
    if (length + line.length > SECTION_LENGTH) return false;
    length += line.length + 1;
    lines.push(line);
    return true;
  };
  for (const { reason, targets } of testGapGroups(state)) {
    if (targets.length <= 1) {
      const name = targets[0] ? `${code(targets[0])}: ` : "";
      if (!push(`- ${name}${flat(reason)}`)) break;
      listed += 1;
      continue;
    }
    if (!push(`- ${targets.length} with the same reason: ${flat(reason)}`)) break;
    listed += targets.filter((target) => push(`  - ${code(target)}`)).length;
  }
  if (listed < total) lines.push(`- ${total - listed} more, listed in the Test step.`);
  return `### ${TESTS_NEED_A_LOOK}\n\n${lines.join("\n")}`;
}
