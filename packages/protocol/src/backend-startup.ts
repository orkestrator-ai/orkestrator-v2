/**
 * Startup progress lines on the backend's stdout (flake 0080; docs/architecture/backend-runtime.md).
 * Shared so the desktop can time each phase of its Local backend's start
 * (`apps/desktop/electron/launch-timeline.ts`).
 *
 * Before its `orkestrator-backend-ready` line the backend writes one JSON line
 * per startup phase it reaches:
 *
 *   {"type":"orkestrator-backend-startup","phase":"storage"}
 *
 * A launcher or test can then tell a slow start (phases keep arriving) from a
 * stuck one (no new phase for a while) and name the phase it stopped in,
 * instead of deciding on one deadline for the whole boot. The lines are
 * additive: every launcher already ignores stdout lines whose `type` is not
 * the ready line's (the desktop relays them to its log like any other
 * non-record line). Each names a phase from {@link BACKEND_STARTUP_PHASES} and
 * nothing else: no paths, ports, tokens or other values.
 */

export const BACKEND_STARTUP_LINE_TYPE = "orkestrator-backend-startup";

/** In the order a successful start reaches them. */
export const BACKEND_STARTUP_PHASES = [
  /** Options parsed; the process is running its own code. */
  "process",
  /** Leasing the activated agent toolchains. */
  "toolchains",
  /** Gateway port policy and the SSH agent socket. */
  "host-environment",
  /** `OrkestratorBackend.init()`: opening and upgrading storage. */
  "storage",
  /** Feature stores and services that load from storage. */
  "services",
  /** Taking the registry writer lease and recovering interrupted lifecycle work. */
  "recovery",
  /** Starting the agent-tools server. */
  "agent-tools",
  /** Reaping local servers and tmux runtimes a previous process left behind. */
  "orphan-reaping",
  /** Resuming durable work: reviews, pipelines, graph runs, suborks. */
  "durable-work",
  /** Native agent launches, agent mail and pending setup. */
  "agents",
  /** Starting the gateway and its web-client and Tailscale services. */
  "gateway",
  /** Preview origin publication. */
  "preview-publication",
  /** Publishing the installed-instance descriptor. */
  "instance-descriptor",
] as const;

export type BackendStartupPhase = (typeof BACKEND_STARTUP_PHASES)[number];

/** One startup line, newline-terminated. */
export function backendStartupLine(phase: BackendStartupPhase): string {
  return `${JSON.stringify({ type: BACKEND_STARTUP_LINE_TYPE, phase })}\n`;
}

/**
 * The phase a stdout line reports, or null for any other line (log output, the
 * ready line, an unknown phase from a newer backend).
 */
export function parseBackendStartupLine(line: string): BackendStartupPhase | null {
  if (!line.startsWith("{")) return null;
  try {
    const message = JSON.parse(line) as { type?: unknown; phase?: unknown } | null;
    if (message?.type !== BACKEND_STARTUP_LINE_TYPE) return null;
    return (BACKEND_STARTUP_PHASES as readonly unknown[]).includes(message.phase)
      ? (message.phase as BackendStartupPhase)
      : null;
  } catch {
    return null;
  }
}

/*
 * Database upgrades. A migration is one synchronous transaction, so the backend
 * reports nothing else while it runs, and a large database can need longer than
 * the readiness limit. Around it the backend writes lines of their own type,
 * which a launcher from before them ignores like any other line:
 *
 *   {"type":"orkestrator-backend-upgrade","state":"running","completed":1,"total":3}
 *   {"type":"orkestrator-backend-upgrade","state":"ended"}
 *
 * A launcher does not count the time in between against its readiness limit, but
 * against {@link DATABASE_UPGRADE_TIMEOUT_MS}. The lines carry counts only.
 */

export const BACKEND_UPGRADE_LINE_TYPE = "orkestrator-backend-upgrade";

/**
 * How long one start may spend upgrading databases before it is stopped. There
 * is no limit per step, because one long migration reports nothing until it is
 * done. `packages/cli/bin/orkestrator-launcher.js` repeats this number.
 */
export const DATABASE_UPGRADE_TIMEOUT_MS = 30 * 60_000;

/**
 * Steps of a running upgrade: the safety copy, when one is taken, each migration,
 * and building the indexes, when some are missing.
 */
export interface DatabaseUpgradeProgress {
  completed: number;
  total: number;
}

/** Told as an upgrade starts and after each step, then once with null when it has ended. */
export type DatabaseUpgradeListener = (progress: DatabaseUpgradeProgress | null) => void;

/** The progress `value` holds, or null when it is not one. */
export function parseDatabaseUpgradeProgress(value: unknown): DatabaseUpgradeProgress | null {
  const { completed, total } = (value ?? {}) as { completed?: unknown; total?: unknown };
  if (!Number.isSafeInteger(completed) || !Number.isSafeInteger(total)) return null;
  const progress = { completed: completed as number, total: total as number };
  return progress.completed >= 0 && progress.completed <= progress.total ? progress : null;
}

/** One upgrade line, newline-terminated. Null: the upgrade has ended. */
export function backendUpgradeLine(progress: DatabaseUpgradeProgress | null): string {
  return `${JSON.stringify({
    type: BACKEND_UPGRADE_LINE_TYPE,
    ...(progress
      ? { state: "running", completed: progress.completed, total: progress.total }
      : { state: "ended" }),
  })}\n`;
}

/** What an upgrade line reports (null: it has ended), or undefined for any other line. */
export function parseBackendUpgradeLine(line: string): DatabaseUpgradeProgress | null | undefined {
  if (!line.startsWith(`{"type":"${BACKEND_UPGRADE_LINE_TYPE}"`)) return undefined;
  try {
    const message = JSON.parse(line) as { state?: unknown };
    if (message.state === "ended") return null;
    if (message.state !== "running") return undefined;
    return parseDatabaseUpgradeProgress(message) ?? undefined;
  } catch {
    return undefined;
  }
}
