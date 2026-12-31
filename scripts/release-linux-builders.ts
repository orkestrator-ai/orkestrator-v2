/**
 * The Linux release builders: which machines there are, what each answered
 * when asked, and which one to use. `release-linux-remote.ts` does the asking.
 *
 * The machines are the maintainer's own and this repository is public, so their
 * names are read from a file on the release Mac and never committed.
 */
import { readFileSync } from "node:fs";
import { findApprovalLinks } from "./release-approval.js";

export type LinuxBuilders = {
  /** The machines to build on, compared by load; the order settles a tie. */
  preferred: readonly string[];
  /** Used only when no preferred machine can build. */
  lastResort: string | null;
};

/** Where the names are kept, as the help and the guide write it. */
export const LINUX_BUILDERS_FILE = "~/.config/orkestrator-release/linux-builders.json";
export const LINUX_BUILDERS_EXAMPLE =
  '{ "preferred": ["<ssh-host>", "<ssh-host>"], "lastResort": "<ssh-host>" }';

/** An option-looking host would be read by ssh as one of its own flags. */
export function isSshHost(host: unknown): host is string {
  return typeof host === "string" && host !== "" && !host.startsWith("-") && !/\s/.test(host);
}

export function allLinuxBuilders(builders: LinuxBuilders): string[] {
  return [...builders.preferred, ...(builders.lastResort === null ? [] : [builders.lastResort])];
}

/** Reads the machines' names; throws with what to write when there are none. */
export function readLinuxBuilders(file: string): LinuxBuilders {
  const expected = [
    "",
    "Write the SSH names of the Linux builders to that file on this computer:",
    `  ${LINUX_BUILDERS_EXAMPLE}`,
    "lastResort may be left out. Ask the maintainer for the names, and never commit them.",
    "To use one machine without the file, add --host <ssh-host>.",
  ].join("\n");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    throw new Error(`${file} does not exist, so no Linux builder is known.${expected}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const { preferred, lastResort = null } = (value ?? {}) as Record<string, unknown>;
  if (
    Array.isArray(preferred) &&
    preferred.length > 0 &&
    preferred.every(isSshHost) &&
    (lastResort === null || isSshHost(lastResort))
  ) {
    const builders = { preferred, lastResort };
    const all = allLinuxBuilders(builders);
    if (new Set(all).size === all.length) return builders;
  }
  throw new Error(`${file} is not a list of different SSH hosts.${expected}`);
}

/** A checkout only releases use. `release-linux-remote.sh` creates it when it is missing. */
export const DEFAULT_LINUX_BUILDER_CHECKOUT = "~/release-builds/orkestrator-v2";

/** What a builder knows of this version's build; `busy` when another holds its checkout. */
export type BuildState = "none" | "running" | "succeeded" | "failed" | "busy";

export type BuilderState = {
  /** Five-minute load average per core, or null when the machine gave none. */
  load: number | null;
  build: BuildState;
  /** The build's attempt name, which sorts by start time; empty without one. */
  attempt: string;
};

export type BuilderStatus =
  /** Passed the whole check. */
  | "ready"
  /** Answered, and something it needs is missing. */
  | "unfit"
  /** Answers only after somebody approves a Tailscale link. */
  | "approval"
  | "unreachable";

export type BuilderReport = {
  host: string;
  status: BuilderStatus;
  /** Why it cannot build now; empty when ready. */
  reasons: string[];
  /** Null when the machine never answered. */
  state: BuilderState | null;
};

const STATE_LINE =
  /builder-state: load=(\S*) cores=(\S*) build=(none|running|succeeded|failed|busy) attempt=(\S*)/g;

/**
 * Reads the last `builder-state:` line of `release-linux-remote.sh`, which
 * prints one on connecting and, for `check`, another once the check is done.
 */
export function parseBuilderState(output: string): BuilderState | null {
  const match = Array.from(output.matchAll(STATE_LINE)).at(-1);
  if (!match) return null;
  const average = Number.parseFloat(match[1]!);
  const cores = Number.parseInt(match[2]!, 10);
  return {
    load: average >= 0 && cores > 0 ? average / cores : null,
    build: match[3] as BuildState,
    attempt: match[4]!,
  };
}

const NOT_READY = "not ready: ";

/** What the builder's check found missing. */
export function notReadyReasons(output: string): string[] {
  return output
    .split("\n")
    .filter((line) => line.includes(NOT_READY))
    .map((line) => line.slice(line.indexOf(NOT_READY) + NOT_READY.length).trim());
}

/** Turns one machine's answer to `check` into a report. */
export function readBuilderReport(
  host: string,
  answer: { output: string; exitCode: number; stopped?: "approval" | "timeout" },
): BuilderReport {
  const state = parseBuilderState(answer.output);
  if (answer.stopped === "approval") {
    return { host, status: "approval", reasons: ["it wants a Tailscale approval"], state: null };
  }
  if (answer.stopped === "timeout") {
    return { host, status: "unreachable", reasons: ["it did not answer in time"], state };
  }
  if (!state || answer.exitCode === 255) {
    // ssh's own last words, never a link: only one machine's link may be shown.
    const last = answer.output.trim().split("\n").at(-1)?.trim() ?? "";
    const said = last && findApprovalLinks(`${last}\n`).length === 0 ? `: ${last}` : "";
    return { host, status: "unreachable", reasons: [`ssh could not reach it${said}`], state };
  }
  if (answer.exitCode === 0) return { host, status: "ready", reasons: [], state };
  const reasons = notReadyReasons(answer.output);
  return {
    host,
    status: "unfit",
    reasons: reasons.length > 0 ? reasons : [`its check exited with ${answer.exitCode}`],
    state,
  };
}

function loadText(report: BuilderReport): string {
  const load = report.state?.load;
  return load === null || load === undefined ? "load unknown" : `load ${load.toFixed(2)} per core`;
}

export function describeBuilder(report: BuilderReport): string {
  return report.status === "ready"
    ? `${report.host} can build, ${loadText(report)}`
    : `${report.host} cannot build now: ${report.reasons.join("; ")}`;
}

export type BuilderPick = {
  host: string;
  /** Reaching it puts a Tailscale link in front of the user. */
  needsApproval: boolean;
  why: string;
};

/**
 * Chooses a machine from what all of them answered: the less busy preferred
 * machine that can build; failing that, one preferred machine the user has to
 * approve, when a link may still be sent; failing that, the last resort.
 */
export function pickLinuxBuilder(
  reports: readonly BuilderReport[],
  builders: LinuxBuilders,
  options: { mayAskForApproval: boolean },
): BuilderPick | null {
  const preferred = reports.filter((report) => builders.preferred.includes(report.host));
  const others = (host: string) =>
    preferred
      .filter((report) => report.host !== host)
      .map(describeBuilder)
      .join("; ");

  const ready = preferred
    .filter((report) => report.status === "ready")
    .sort((a, b) => (a.state?.load ?? Infinity) - (b.state?.load ?? Infinity) || 0);
  const best = ready[0];
  if (best) {
    const reason =
      ready.length > 1 ? "the least busy preferred machine" : "the only preferred machine ready";
    return {
      host: best.host,
      needsApproval: false,
      why: `${reason}, ${loadText(best)}; ${others(best.host)}`,
    };
  }

  const askable = (report: BuilderReport) =>
    options.mayAskForApproval && report.status === "approval";
  const waiting = preferred.find(askable);
  if (waiting) {
    return {
      host: waiting.host,
      needsApproval: true,
      why: `no preferred machine answers without a Tailscale approval, so this one is asked for; ${others(waiting.host)}`,
    };
  }

  const last = reports.find((report) => report.host === builders.lastResort);
  if (last && (last.status === "ready" || askable(last))) {
    return {
      host: last.host,
      needsApproval: last.status !== "ready",
      why: `the last resort, because no preferred machine can build: ${others(last.host)}`,
    };
  }
  return null;
}

/** The machine that already has a build of this version: a running one first, else the newest. */
export function builderWithBuild(reports: readonly BuilderReport[]): BuilderReport | null {
  const has = (states: BuildState[]) =>
    reports
      .filter((report) => report.state && states.includes(report.state.build))
      .sort((a, b) => (a.state!.attempt < b.state!.attempt ? 1 : -1))[0] ?? null;
  return has(["running"]) ?? has(["succeeded", "failed"]);
}
