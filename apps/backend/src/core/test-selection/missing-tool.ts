import { DOCKER_UNAVAILABLE_LIMITATION } from "./docker-unavailable.js";

/**
 * Tells a command that failed because this machine lacks a tool from one the
 * change broke. `missingToolLimitation` is embedded in the detached worker via
 * toString(), so it must stay self-contained.
 */

/**
 * How the worker words it. It only read the output, so where checks are required
 * the per-test reader has to confirm it (`settle.ts`).
 */
export const MISSING_TOOL_LIMITATION =
  /^(?:The tool `[^`]+`|A tool this command needs) is missing on this machine\./;

/**
 * What this machine lacks for a command that ran, in the worker's words: a tool
 * that is not installed, or Docker that cannot be used.
 */
export function lackingOnMachine(limitation: string | null | undefined): string | undefined {
  const text = limitation?.trim() ?? "";
  return (MISSING_TOOL_LIMITATION.exec(text) ?? DOCKER_UNAVAILABLE_LIMITATION.exec(text))?.[0];
}

/** What the worker records when output says no test ran and gives no count. */
export const NO_TESTS_LIMITATION = "Its output says that no tests ran";

/**
 * How the worker starts to say that a command that queues its own groups failed
 * in one of them while others never ran.
 */
export const MISSED_GROUPS_LIMITATION = "One or more groups did not run";

/**
 * The limitation for a command that ended because a program is not installed,
 * or null. `output` is the end of what it printed. A missing file of the
 * repository itself (`./scripts/test.sh`) is not a missing tool.
 */
export function missingToolLimitation(
  exitCode: number | null,
  command: string,
  output: string,
): string | null {
  if (exitCode === null || exitCode === 0) return null;
  const say = (name: string) => "The tool `" + name + "` is missing on this machine.";
  const text = output.replace(/\u001b\[[0-9;]*m/g, "");
  // Python itself runs and exits 1; only its message names the test tool.
  const module =
    /^\S*python[\d.]*(?:\.exe)?: No module named '?(pytest|nose2?|tox|nox|coverage|behave|ruff|black|mypy|flake8|pylint|isort|pyright|poetry)'?\s*$/m.exec(
      text,
    );
  if (module) return say(module[1]!);
  // make reports its recipe's 127 with a status of its own.
  if (exitCode !== 127 && !/^g?make(?:\[\d+\])?: \*\*\* .*\bError 127\s*$/m.test(text)) return null;
  const names = [
    /^(?:\S*\/)?(?:ba|da|z|k|a)?sh: (?:(?:line )?\d+: )?([^\s:]+): (?:command )?not found\s*$/gm,
    /^\S+: line \d+: ([^\s:]+): command not found\s*$/gm,
    /^(?:\S*\/)?(?:ba|da|z|k|a)?sh:(?:\d+:)? command not found: (\S+)\s*$/gm,
    /^(?:\S*\/)?env: ['‘"]?([^\s'’":]+)['’"]?: No such file or directory\s*$/gm,
    /^g?make(?:\[\d+\])?: ([^\s:]+): No such file or directory\s*$/gm,
  ].flatMap((pattern) => Array.from(text.matchAll(pattern), (match) => match[1]!));
  const name = names.at(-1);
  if (name) return name.includes("/") && !name.startsWith("/") ? null : say(name);
  const first = command.trim().split(/\s+/)[0] ?? "";
  if (first.includes("/") && !first.startsWith("/")) return null;
  return "A tool this command needs is missing on this machine.";
}

/**
 * A tool's name as it is stored and shown: a path is cut to its last two parts,
 * without the folder that names a person (`/home/<user>`). The per-test reader
 * (`review/validation-tests-read.ts`) ships it as source as well, so it must stay
 * self-contained.
 */
export function shownToolName(name: string, home = ""): string {
  if (!name.startsWith("/")) return name;
  const parts = (value: string): string[] => value.split("/").filter(Boolean);
  const own = home.replace(/\/+$/, "");
  const personal =
    own !== "" && (name + "/").startsWith(own + "/")
      ? own
      : (/^(?:\/var)?\/(?:home|Users)\/[^/]+/.exec(name)?.[0] ?? "");
  const rest = parts(name).slice(parts(personal).length).slice(-2);
  // Cut to one part it would read as a program that is looked up by name.
  return personal && rest.length < 2 ? ["~", ...rest].join("/") : rest.join("/");
}
