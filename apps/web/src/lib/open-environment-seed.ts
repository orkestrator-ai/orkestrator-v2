import * as backend from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import { createFilesSessionsApi, type OpenEnvironmentResult } from "@/lib/backend/files-sessions";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { defineScopedSlot } from "@/lib/node-scope-slots";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import type { TerminalStateSnapshot } from "@orkestrator/protocol/terminal-history";

/**
 * The focused tab's seed on an environment's first open (ui-performance plan
 * item 3004, PL-5).
 *
 * On a first visit the focused terminal used to paint only after its own
 * chain of reads: create or attach its session, open the output stream, then
 * read the state snapshot, each step waiting behind the rest of the visit's
 * reads. `open_environment` returns that snapshot in one read, started when
 * hydration starts. The terminal paints it at once and leaves its resume
 * cursor on it (`terminal-resume-cursor.ts`), so its own attachment, which
 * still runs, asks only for the output after it.
 *
 * The seed is purely additive. Layout hydration and every tab's own reads run
 * exactly as before; a missing, failed or late seed changes nothing. A node
 * without the command (an older build) answers `unknown-command`, after which
 * this window stops asking it for a while.
 */

/** How long a seed may answer its terminal after the read started. */
export const OPEN_ENVIRONMENT_SEED_TTL_MS = 20_000;
/** Upper bound on held seeds per node; the oldest is dropped first. */
export const MAX_OPEN_ENVIRONMENT_SEEDS = 8;
/** How long a node that lacks the command is not asked again. */
export const OPEN_ENVIRONMENT_UNSUPPORTED_RETRY_MS = 10 * 60_000;

/** A focused terminal's seed: its stable session and that session's state snapshot. */
export interface TerminalSeed {
  environmentId: string;
  tabId: string;
  sessionId: string;
  snapshot: TerminalStateSnapshot;
}

interface SeedEntry {
  read: Promise<OpenEnvironmentResult | null>;
  startedAt: number;
}

interface SeedState {
  readonly entries: Map<string, SeedEntry>;
  unsupportedUntil: number;
  /** Test seam and clock. */
  now: () => number;
}

const seedState = defineScopedSlot<SeedState>("open-environment-seed", () => ({
  entries: new Map(),
  unsupportedUntil: 0,
  now: () => Date.now(),
}));

/** `scope`'s `open_environment` read: the suites' mocked named export on the app's command scope. */
function openEnvironmentReader(
  scope: NodeScope,
): (environmentId: string) => Promise<OpenEnvironmentResult> {
  return backendApiForScope(scope, createFilesSessionsApi, {
    openEnvironment: backend.openEnvironment,
  }).openEnvironment;
}

/** Whether `error` says the node cannot answer the command at all. */
function lacksCommand(error: unknown): boolean {
  if (incompatibility(error, "open_environment") !== null) return true;
  // The domain client refuses a command newer than the node's domain version.
  return error instanceof Error && /\bopen_environment arrived in version\b/u.test(error.message);
}

/**
 * Starts `open_environment` for `environmentId` on its first open in this
 * window, unless a young read is held or the node lacks the command. Returns
 * whether a read was started.
 */
export function startOpenEnvironmentSeed(environmentId: string, scope: NodeScope): boolean {
  const state = seedState(scope);
  const now = state.now();
  if (now < state.unsupportedUntil) return false;
  const held = state.entries.get(environmentId);
  if (held && now - held.startedAt < OPEN_ENVIRONMENT_SEED_TTL_MS) return false;
  let read: Promise<OpenEnvironmentResult | null>;
  try {
    read = openEnvironmentReader(scope)(environmentId);
  } catch (error) {
    if (lacksCommand(error)) state.unsupportedUntil = now + OPEN_ENVIRONMENT_UNSUPPORTED_RETRY_MS;
    return false;
  }
  const entry: SeedEntry = {
    // A failed read is never used: every tab reads for itself regardless.
    read: read.catch((error: unknown) => {
      if (lacksCommand(error)) {
        state.unsupportedUntil = state.now() + OPEN_ENVIRONMENT_UNSUPPORTED_RETRY_MS;
      }
      if (state.entries.get(environmentId) === entry) state.entries.delete(environmentId);
      return null;
    }),
    startedAt: now,
  };
  state.entries.delete(environmentId);
  state.entries.set(environmentId, entry);
  while (state.entries.size > MAX_OPEN_ENVIRONMENT_SEEDS) {
    const oldest = state.entries.keys().next().value;
    if (oldest === undefined) break;
    state.entries.delete(oldest);
  }
  return true;
}

/** The terminal seed in an answer, when it is for `tabId`. */
export function terminalSeedOf(
  environmentId: string,
  tabId: string,
  answer: OpenEnvironmentResult | null,
): TerminalSeed | null {
  if (!answer || answer.focusedTabId !== tabId) return null;
  const { focused } = answer;
  if (focused.kind !== "terminal" || !focused.terminal) return null;
  return {
    environmentId,
    tabId,
    sessionId: focused.terminal.sessionId,
    snapshot: focused.terminal.snapshot as TerminalStateSnapshot,
  };
}

/**
 * The seed for terminal `tabId` of `environmentId`, when a young read for the
 * environment is held: a promise of the seed (null when the answer has none
 * for this tab), or `undefined` when there is nothing to wait for. A terminal
 * seed answers once: taking it drops the held read.
 */
export function takeTerminalSeed(
  environmentId: string,
  tabId: string,
  scope: NodeScope,
  signal?: AbortSignal,
): Promise<TerminalSeed | null> | undefined {
  const state = seedState(scope);
  const entry = state.entries.get(environmentId);
  if (!entry || state.now() - entry.startedAt >= OPEN_ENVIRONMENT_SEED_TTL_MS) return undefined;
  return entry.read.then((answer) => {
    if (signal?.aborted || state.entries.get(environmentId) !== entry) return null;
    if (state.now() - entry.startedAt >= OPEN_ENVIRONMENT_SEED_TTL_MS) {
      state.entries.delete(environmentId);
      return null;
    }
    const seed = terminalSeedOf(environmentId, tabId, answer);
    if (seed) state.entries.delete(environmentId);
    return seed;
  });
}

/** Test seam: replace the clock of `scope`'s seeds. */
export function setOpenEnvironmentSeedClockForTests(scope: NodeScope, now: () => number): void {
  seedState(scope).now = now;
}
