/**
 * Pure helpers for `failed-turn-bell-live.spec.ts` (to-do 5160 (retired) task 4): which
 * platforms and cases a run selects, and which process of the profile's
 * backend tree is a platform's bridge. Nothing here runs at import time or
 * signals a process.
 */

export const BELL_PLATFORMS = ["claude", "codex", "pi", "opencode"] as const;
export type BellPlatform = (typeof BELL_PLATFORMS)[number];

/**
 * - `refused`: a turn the loopback model refuses (401) rings `agent_failed`,
 *   and opening the environment shows "Agent failed: sign-in needed".
 * - `stop`: a held turn stopped by the user never rings `agent_failed`; it
 *   rings `agent_finished`, as `native-agent/failed-turn-attention.test.ts`
 *   pins for every bridge (only a goal's own Stop rings nothing).
 * - `bridge-kill`: a held turn whose bridge is killed rings `agent_failed`.
 * - `restart`: a held turn across a killed and restarted backend (its local
 *   bridge goes with it) rings `agent_failed`.
 * - `planned-restart`: the same, but the backend is asked to stop, as the app
 *   does when it quits or updates. The turn is interrupted, not failed; its
 *   unread reason stays `agent_failed` so that an older client keeps the mark.
 */
export const BELL_CASES = ["refused", "stop", "bridge-kill", "restart", "planned-restart"] as const;
export type BellCase = (typeof BELL_CASES)[number];

function selection<T extends string>(
  value: string | undefined,
  known: readonly T[],
  what: string,
): T[] {
  if (!value?.trim()) return [...known];
  const picked = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const unknown = picked.filter((entry) => !known.includes(entry as T));
  if (unknown.length) throw new Error(`unknown ${what}: ${unknown.join(", ")}`);
  // Keep the documented order whatever order the list was given in.
  return known.filter((entry) => picked.includes(entry));
}

export function bellPlatforms(value: string | undefined): BellPlatform[] {
  return selection(value, BELL_PLATFORMS, "platform");
}

export function bellCases(value: string | undefined): BellCase[] {
  return selection(value, BELL_CASES, "case");
}

/**
 * Where the bell environment runs (`ORKESTRATOR_AGENT_TEST_BELL_ENVIRONMENT`).
 * `container` is to-do 5160 (retired) task 6: a container's bridge outlives a backend
 * restart, so the restarted backend must read the turn's end from the bridge.
 */
export type BellEnvironment = "local" | "container";

/** A container run covers native Claude only, the platform its fake serves. */
export const CONTAINER_BELL_PLATFORMS = ["claude"] as const satisfies readonly BellPlatform[];
/**
 * `bridge-kill` signals a host process, and no stop of the app ends a
 * container's turn, so a container run can select neither of those cases.
 */
export const CONTAINER_BELL_CASES = [
  "refused",
  "stop",
  "restart",
] as const satisfies readonly BellCase[];

export function bellEnvironment(value: string | undefined): BellEnvironment {
  const picked = value?.trim() || "local";
  if (picked !== "local" && picked !== "container") {
    throw new Error(`unknown bell environment: ${picked}`);
  }
  return picked;
}

/**
 * The platforms and cases a run selects. A local run defaults to all of
 * them; a container run defaults to Claude's `restart` case, the one only a
 * container can show, and refuses what it cannot run.
 */
export function bellSelection(
  environment: BellEnvironment,
  platforms: string | undefined,
  cases: string | undefined,
): { platforms: BellPlatform[]; cases: BellCase[] } {
  if (environment === "local") {
    return { platforms: bellPlatforms(platforms), cases: bellCases(cases) };
  }
  const pickedPlatforms = platforms?.trim() ? bellPlatforms(platforms) : ["claude" as const];
  const pickedCases = cases?.trim() ? bellCases(cases) : ["restart" as const];
  const platformAllowed = (entry: BellPlatform) =>
    (CONTAINER_BELL_PLATFORMS as readonly BellPlatform[]).includes(entry);
  const caseAllowed = (entry: BellCase) =>
    (CONTAINER_BELL_CASES as readonly BellCase[]).includes(entry);
  const badPlatforms = pickedPlatforms.filter((entry) => !platformAllowed(entry));
  if (badPlatforms.length) {
    throw new Error(`a container bell run cannot cover: ${badPlatforms.join(", ")}`);
  }
  const badCases = pickedCases.filter((entry) => !caseAllowed(entry));
  if (badCases.length) {
    throw new Error(`a container bell run cannot run: ${badCases.join(", ")}`);
  }
  return { platforms: pickedPlatforms, cases: pickedCases };
}

export type ProcessRow = { pid: number; ppid: number; command: string };

/** `ps -ww -o pid=,ppid=,command=` output, one row per line. */
export function parseProcessRows(output: string): ProcessRow[] {
  return output.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! }] : [];
  });
}

/** Every process below `root`, breadth first. */
export function descendantsOf(rows: readonly ProcessRow[], root: number): ProcessRow[] {
  const found: ProcessRow[] = [];
  const queue = [root];
  while (queue.length) {
    const parent = queue.shift()!;
    for (const row of rows) {
      if (row.ppid === parent) {
        found.push(row);
        queue.push(row.pid);
      }
    }
  }
  return found;
}

/**
 * The PID the backend logged for an environment's bridge
 * (`[local-server] bridge.started key=<platform>:<environmentId> pid=<pid>`),
 * the latest one when it was restarted. Several environments' bridges run
 * under one backend, so the log, not the process table, says whose it is.
 */
export function loggedBridgePid(
  log: string,
  platform: BellPlatform,
  environmentId: string,
): number | undefined {
  const key = `${platform}:${environmentId}`;
  let found: number | undefined;
  for (const match of log.matchAll(/bridge\.started key=(\S+) pid=(\d+)/g)) {
    if (match[1] === key) found = Number(match[2]);
  }
  return found;
}

/**
 * The row for `pid`, only when it is a bridge of this checkout (OpenCode: an
 * `opencode serve` process) below the profile's backend. Bridges run under a
 * `/bin/sh -c` lifetime wrapper that only forwards signals, so a wrapper is
 * never accepted in the bridge's place.
 */
export function bridgeProcess(
  rows: readonly ProcessRow[],
  backendPid: number,
  platform: BellPlatform,
  repositoryRoot: string,
  pid: number,
): ProcessRow | undefined {
  const row = descendantsOf(rows, backendPid).find((candidate) => candidate.pid === pid);
  if (!row || /^(\/usr)?\/bin\/sh\b/.test(row.command)) return undefined;
  if (platform === "opencode") {
    return /\bopencode2?\b/.test(row.command) && /\bserve\b/.test(row.command) ? row : undefined;
  }
  return row.command.includes(`${repositoryRoot}/bridges/${platform}-bridge/`) ? row : undefined;
}

/** What a case expects of the environment's bell once its turn has ended. */
export function expectedUnread(kind: BellCase): "agent_failed" | "agent_finished" {
  return kind === "stop" ? "agent_finished" : "agent_failed";
}

/** The toast title `environmentUnreadToast.tsx` shows for each way a turn ended (`tabCase`). */
export const TOAST_TITLES = {
  refused: "Agent failed: sign-in needed",
  stop: "Agent finished",
  "bridge-kill": "Agent failed: lost connection to the agent",
  restart: "Agent failed: lost connection to the agent",
  "planned-restart": "Interrupted by a restart",
} as const satisfies Record<BellCase, string>;

/**
 * What the message on opening the environment gets wrong about its tab, which
 * is already the open one, or undefined when it says the right thing: it must
 * name the tab as the tab strip does and not say to open it.
 */
export function wrongToastTab(description: string, tabTitle: string): string | undefined {
  if (!description.includes(`“${tabTitle}”`)) return `it does not name the tab “${tabTitle}”`;
  return /\bOpen (?:that|its) tab\b/.test(description)
    ? "it says to open the tab that is open"
    : undefined;
}

/** One transcript item of the open tab: its failure card's reason, if it is one, and its text. */
export type TabRow = { failure: string | null; text: string };

/**
 * The rows below the newest one showing `prompt`, or undefined while the tab does
 * not show it. `nextPrompt` ends them where a later case's turn begins.
 */
export function rowsAfterPrompt(
  rows: readonly TabRow[],
  prompt: string,
  nextPrompt?: string,
): TabRow[] | undefined {
  const start = rows.findLastIndex((row) => row.failure === null && row.text.includes(prompt));
  if (start < 0) return undefined;
  const after = rows.slice(start + 1);
  const end = nextPrompt
    ? after.findIndex((row) => row.failure === null && row.text.includes(nextPrompt))
    : -1;
  return end < 0 ? after : after.slice(0, end);
}

/**
 * How the case's turn really ended, for `wrongTabOutcome`. A container's bridge
 * outlives the backend's restart, so that turn is not lost: it ends in the
 * model's refusal once the hold is released, and its tab shows that error.
 */
export function tabCase(kind: BellCase, environment: BellEnvironment): BellCase {
  return environment === "container" && kind === "restart" ? "refused" : kind;
}

/** Every platform's reason for a turn whose process died, shown under the card's Details. */
export const LOST_TURN_REASON = /before this turn finished/;
/** The rows a user's stop leaves: "Query stopped by user." or the shared interruption row. */
export const STOPPED_TURN_TEXT = /(?:stopped|interrupted) by user/i;

/**
 * Codex writes a turn it loses with its bridge down as stopped, so its tab shows
 * "Interrupted by user" above the right error (to-do 8403). Only that row is let
 * through, only here; remove this with the fix.
 */
export const FALSE_STOP_PLATFORM: BellPlatform = "codex";

/**
 * OpenCode says a stop in two rows, "Interrupted by user" and "Query stopped by
 * user." (to-do 8407). Let through only here; remove this with the fix.
 */
export const DOUBLE_STOP_PLATFORM: BellPlatform = "opencode";

/**
 * The platform whose refused-login model always ends in a sign-in failure, so
 * its refused turn must show that card. A replaced container bridge that lost
 * the refusal shows a generic "Turn failed" instead, which is still an error.
 */
export const SIGN_IN_REFUSAL_PLATFORM: BellPlatform = "claude";

/**
 * What the opened tab gets wrong about how the turn ended, or undefined when
 * it says the right thing. A bell that names this tab is no use when the tab
 * says nothing (ork-1203): a lost turn must show "Turn failed" with its
 * reason and never blame the user, a stopped one must say so once and show no
 * error, and Claude's refused one must ask for the sign-in.
 * `kind` is how the turn ended (`tabCase`), not always the case that ran.
 */
export function wrongTabOutcome(
  kind: BellCase,
  rows: readonly TabRow[] | undefined,
  platform?: BellPlatform,
): string | undefined {
  if (!rows) return "the tab does not show the prompt";
  const failures = rows.filter((row) => row.failure !== null);
  // Counted in the text, not by row: one row can say it twice.
  const stops = rows
    .filter((row) => row.failure === null)
    .reduce((count, row) => count + row.text.split(STOPPED_TURN_TEXT).length - 1, 0);
  const stopped = stops > 0;
  if (kind === "stop") {
    if (failures.length) return "a turn the user stopped shows an error";
    if (stops > 1 && platform !== DOUBLE_STOP_PLATFORM)
      return "a turn the user stopped says so more than once";
    return stopped ? undefined : "a turn the user stopped does not say so";
  }
  if (!failures.length) return "a failed turn shows no error";
  const knownFalseStop = kind !== "refused" && platform === FALSE_STOP_PLATFORM;
  if (stopped && !knownFalseStop) return "a failed turn says the user stopped it";
  if (kind === "refused") {
    if (platform !== SIGN_IN_REFUSAL_PLATFORM) return undefined;
    const other = failures.find((row) => row.failure !== "authentication");
    return other && `a refused sign-in reads as ${other.failure}`;
  }
  const lost = failures.at(-1)!;
  if (lost.failure !== "turn-failed") return `a lost turn reads as ${lost.failure}`;
  return LOST_TURN_REASON.test(lost.text) ? undefined : "a lost turn gives no reason";
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

/**
 * The profile's Claude `settings.json` for a `claude-tmux` refused-login run
 * (to-do 5160 (retired) task 7): the loopback model's address and a bearer token rather
 * than an API key, because an interactive CLI stops at a "use this API key?"
 * question for `ANTHROPIC_API_KEY` and asks nothing for a token. Every other
 * key the file holds (hooks above all) is kept.
 */
export function refusedLoginTmuxSettings(earlier: unknown, origin: string): JsonObject {
  const settings = asObject(earlier);
  const { ANTHROPIC_API_KEY: _apiKey, ...env } = asObject(settings.env) as Record<string, string>;
  return {
    ...settings,
    env: {
      ...env,
      ANTHROPIC_BASE_URL: origin,
      ANTHROPIC_AUTH_TOKEN: "fixture-only-not-a-key",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
      DISABLE_AUTOUPDATER: "1",
    },
    skipDangerousModePermissionPrompt: true,
  };
}

/**
 * The profile's Claude `.claude.json` with the first-run screens an
 * interactive CLI would stop at already answered: onboarding, the bypass
 * consent and the trust question for `worktreePath`. Every other key is kept.
 */
export function onboardedClaudeState(earlier: unknown, worktreePath: string): JsonObject {
  const state = asObject(earlier);
  const projects = asObject(state.projects);
  return {
    ...state,
    hasCompletedOnboarding: true,
    bypassPermissionsModeAccepted: true,
    projects: {
      ...projects,
      [worktreePath]: { ...asObject(projects[worktreePath]), hasTrustDialogAccepted: true },
    },
  };
}

/** `RegistryWriterLeaseBusyError`'s message (`registry-writer-lease.ts`). */
const WRITER_LEASE_BUSY =
  "Another Orkestrator backend is managing this data directory's containers";

/**
 * Stop and delete the environments a run created. A backend restarted while
 * the crashed one's writer lease is still fresh refuses every container
 * change until it wins that lease late (up to about a minute; to-do 5160 (retired)
 * task 3), so a refusal naming the lease is retried until `timeoutMs`. Any
 * other failure is not retried. Returns the ids it could not delete, never
 * throws: the caller reports them instead of leaving a container behind
 * unnoticed, as the first container run did on 2026-11-16.
 */
export async function removeEnvironments(
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>,
  environmentIds: readonly string[],
  options: { timeoutMs?: number; retryMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<Array<{ environmentId: string; error: string }>> {
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const retryMs = options.retryMs ?? 5_000;
  let budget = options.timeoutMs ?? 120_000;
  const failures: Array<{ environmentId: string; error: string }> = [];
  for (const environmentId of environmentIds) {
    for (;;) {
      try {
        await invoke("stop_environment", { environmentId }).catch(() => undefined);
        await invoke("delete_environment", { environmentId });
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes(WRITER_LEASE_BUSY) && budget > 0) {
          budget -= retryMs;
          await sleep(retryMs);
          continue;
        }
        failures.push({ environmentId, error: message.slice(0, 200) });
        break;
      }
    }
  }
  return failures;
}
