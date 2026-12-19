import {
  checkBackendRoute,
  isConnectionCheckError,
} from "@orkestrator/protocol/node/node-link/backend-hello";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("workspaces");

/**
 * Desktop panels for other nodes' workspaces.
 *
 * The desktop's own backend is its command node. A panel asks it for a
 * workspace of the node (`open_node_workspace`): a short-lived client grant
 * and how the node can be reached. The panel then talks to the node itself:
 * directly over one of the node's HTTPS routes when that answers, otherwise
 * over the command node's own loopback route to it (an SSH forward on this
 * computer). The grant is renewed while the panel is open and revoked when
 * it closes; the node's gateway token never reaches the desktop.
 */

export interface OpenedNodeWorkspace {
  workspaceId: string;
  nodeId: string;
  nodeName: string;
  grant: { token: string; expiresAt: number };
  directOrigins: string[];
  relayBase: string;
  commandRouteKind?: "https" | "ssh";
  loopbackOrigin?: string;
}

export interface WorkspaceBinding {
  workspaceId: string;
  nodeId: string;
  baseUrl: string;
  token: string;
  relayGrant?: string;
  /** Non-secret parameters for the panel's info panel. */
  params: Record<string, string>;
}

export const WORKSPACE_RENEW_INTERVAL_MS = 10 * 60_000;
/**
 * How long a panel in use stays on a relay before the direct route is tried
 * again. One failed probe (a node still starting, say) would otherwise pin the
 * panel to the relay for as long as the relay keeps answering.
 */
export const WORKSPACE_DIRECT_RETRY_MS = 5 * 60_000;
/** Foreground head start for direct routes when the command node can relay. */
export const DIRECT_GRACE_MS = 400;
/** Full first pass when there is no fallback or the panel is already usable. */
export const DIRECT_PROBE_TIMEOUT_MS = 3_000;
/**
 * Second probe of the routes whose first probe timed out, used only when the
 * window has no relay to fall back on. A loaded leaf can take several seconds
 * to answer its hello; with nowhere else to go, failing it at 3 s reports a
 * slow but working node as unreachable. The routes are probed together, so an
 * open that reaches no node still fails within about this long after the
 * first pass.
 */
export const PATIENT_PROBE_TIMEOUT_MS = 12_000;

export function isDirectBinding(binding: WorkspaceBinding): boolean {
  return binding.params.path === "direct";
}

type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;

/** Command access retained until a candidate is adopted or revoked. */
export interface WorkspaceAttempt {
  invoke: Invoke;
  reopen(backgroundUpgrade?: boolean): Promise<WorkspaceBinding>;
  release(): void;
}

async function closeWorkspace(invoke: Invoke, workspaceId: string): Promise<void> {
  try {
    await invoke("close_node_workspace", { workspaceId });
  } catch {
    // A callback may throw before returning a promise (for example a closed scope).
  }
}

/** Ignore failed checks until a verified route wins or all checks fail. */
function firstAnswering<T>(checks: Promise<T | null>[]): Promise<T | null> {
  if (!checks.length) return Promise.resolve(null);
  return new Promise((resolve) => {
    let pending = checks.length;
    for (const check of checks) {
      void check
        .catch(() => null)
        .then((target) => {
          if (target !== null) resolve(target);
          else if (--pending === 0) resolve(null);
        });
    }
  });
}

/** Open the node's workspace and choose how the panel reaches it. */
export async function openNodeWorkspace(options: {
  nodeId: string;
  invoke: Invoke;
  commandNodeName: string;
  fetchImpl?: typeof fetch;
  relay?: () => { baseUrl: string; token: string } | null;
  now?: () => number;
  signal?: AbortSignal;
  backgroundUpgrade?: boolean;
}): Promise<WorkspaceBinding> {
  const { signal } = options;
  signal?.throwIfAborted();
  const now = options.now ?? (() => performance.now());
  const openStarted = now();
  const opened = (await options.invoke("open_node_workspace", {
    nodeId: options.nodeId,
  })) as OpenedNodeWorkspace;
  // Boot timing, content-free: the node, which step, how long. Never an origin.
  log.info("workspace.opened", {
    nodeId: opened.nodeId,
    nodeName: opened.nodeName,
    durationMs: Math.round(now() - openStarted),
    directRoutes: opened.directOrigins.length,
  });
  type Route = { origin: string; route: "direct" | "loopback"; attempt: number };
  const probes = new AbortController();
  const probeSignal = signal ? AbortSignal.any([signal, probes.signal]) : probes.signal;
  // Account for losing probes before returning, even if fetch takes time
  // to reject after abort. A late settlement must not log a second outcome.
  const pending = new Map<Route, { started: number; patient: boolean }>();
  const finish = (target: Route, outcome: string) => {
    const timing = pending.get(target);
    if (!timing) return;
    pending.delete(target);
    const { started, patient } = timing;
    log.info("workspace.route-probed", {
      nodeId: opened.nodeId,
      nodeName: opened.nodeName,
      route: target.route,
      attempt: target.attempt,
      outcome,
      durationMs: Math.round(now() - started),
      ...(patient ? { patient: true } : {}),
    });
  };
  const probe = async (target: Route, patient: boolean): Promise<string> => {
    pending.set(target, { started: now(), patient });
    let outcome: string;
    try {
      const checked = await checkBackendRoute(target.origin, opened.grant.token, {
        timeoutMs: patient ? PATIENT_PROBE_TIMEOUT_MS : DIRECT_PROBE_TIMEOUT_MS,
        signal: probeSignal,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      // The route must reach the node the grant was issued by.
      outcome = checked.hello.installationId === opened.nodeId ? "hello" : "other-node";
    } catch (error) {
      outcome = probeSignal.aborted
        ? "cancelled"
        : isConnectionCheckError(error)
          ? error.code
          : "error";
    }
    finish(target, outcome);
    return outcome;
  };
  const directBinding = (origin: string): WorkspaceBinding => ({
    workspaceId: opened.workspaceId,
    nodeId: opened.nodeId,
    baseUrl: origin,
    token: opened.grant.token,
    params: { node: opened.nodeName, path: "direct", route: "https" },
  });
  const loopbackBinding = (origin: string): WorkspaceBinding => ({
    workspaceId: opened.workspaceId,
    nodeId: opened.nodeId,
    baseUrl: origin,
    token: opened.grant.token,
    params: {
      node: opened.nodeName,
      path: "relay",
      route: opened.commandRouteKind ?? "ssh",
      via: options.commandNodeName,
    },
  });
  const bindingFor = (target: Route) =>
    target.route === "direct" ? directBinding(target.origin) : loopbackBinding(target.origin);
  /** Routes whose first probe ran out of time; only they can still answer. */
  const timedOut: Route[] = [];
  const check = async (target: Route, patient = false): Promise<Route | null> => {
    const outcome = await probe(target, patient);
    if (!patient && outcome === "timeout") timedOut.push(target);
    return outcome === "hello" ? target : null;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const direct = firstAnswering<Route>(
      (signal?.aborted ? [] : opened.directOrigins).map((origin, index) =>
        check({ origin, route: "direct", attempt: index + 1 }),
      ),
    );
    // Look up live relay credentials only when needed. If unavailable, keep
    // the original checks running for their full timeout.
    const canRelay = options.relay || opened.loopbackOrigin;
    const winner =
      canRelay && !options.backgroundUpgrade
        ? await Promise.race([
            direct,
            new Promise<null>((resolve) => {
              timer = setTimeout(() => resolve(null), DIRECT_GRACE_MS);
            }),
          ])
        : await direct;
    if (winner && !signal?.aborted) return bindingFor(winner);
    const relay = signal?.aborted ? null : options.relay?.();
    if (relay)
      return {
        workspaceId: opened.workspaceId,
        nodeId: opened.nodeId,
        baseUrl: `${relay.baseUrl.replace(/\/$/, "")}${opened.relayBase}`,
        token: relay.token,
        relayGrant: opened.grant.token,
        params: {
          node: opened.nodeName,
          path: "relay",
          via: options.commandNodeName,
          route: opened.commandRouteKind ?? "https",
        },
      };
    if (!signal?.aborted) {
      // A local SSH forward also needs an authenticated hello. A slow or
      // broken forward must not prevent a still-running direct check winning.
      const route =
        !options.relay && opened.loopbackOrigin
          ? await firstAnswering([
              direct,
              check({ origin: opened.loopbackOrigin, route: "loopback", attempt: 1 }),
            ])
          : await direct;
      if (route && !signal?.aborted) return bindingFor(route);
    }
    if (!signal?.aborted) {
      const patient = await firstAnswering(timedOut.map((target) => check(target, true)));
      if (patient && !signal?.aborted) return bindingFor(patient);
    }
  } finally {
    clearTimeout(timer);
    probes.abort();
    for (const target of Array.from(pending.keys())) finish(target, "cancelled");
  }
  await closeWorkspace(options.invoke, opened.workspaceId);
  signal?.throwIfAborted();
  throw new Error(`${opened.nodeName} cannot be reached from this computer right now.`);
}

/** Per panel scope: the workspace, its renewal timer, and its release. */
export class NodeWorkspaceScopes {
  private readonly scopes = new Map<
    string,
    {
      workspaceId: string;
      timer: ReturnType<typeof setInterval>;
      invoke: Invoke;
      reopen?: WorkspaceAttempt["reopen"];
      retain?: () => Promise<WorkspaceAttempt>;
      retarget?: (binding: WorkspaceBinding) => void;
      epoch?: () => number;
      lastEpoch: number;
      renewedAt: number;
      running: boolean;
      failed: boolean;
      revision: number;
      /** Bound through the relay rather than the node's own route. */
      relayed: boolean;
      directTriedAt: number;
    }
  >();

  constructor(private readonly invoke: Invoke) {}

  track(
    scope: string,
    workspaceId: string,
    options: {
      invoke?: Invoke;
      reopen?: WorkspaceAttempt["reopen"];
      retain?: () => Promise<WorkspaceAttempt>;
      retarget?: (binding: WorkspaceBinding) => void;
      epoch?: () => number;
      relayed?: boolean;
    } = {},
  ): void {
    this.release(scope);
    const timer = setInterval(() => {
      void Promise.resolve()
        .then(() => {
          const entry = this.scopes.get(scope);
          if (
            entry &&
            (entry.failed ||
              (entry.epoch?.() ?? 0) !== entry.lastEpoch ||
              Date.now() - entry.renewedAt >= WORKSPACE_RENEW_INTERVAL_MS)
          )
            return this.reconcile(scope);
        })
        .catch(() => undefined);
    }, 5_000);
    timer.unref?.();
    this.scopes.set(scope, {
      workspaceId,
      timer,
      invoke: options.invoke ?? this.invoke,
      ...options,
      lastEpoch: options.epoch?.() ?? 0,
      renewedAt: Date.now(),
      running: false,
      failed: false,
      revision: 0,
      relayed: options.relayed ?? false,
      directTriedAt: Date.now(),
    });
  }

  /**
   * The panel is in use. A relayed panel whose last direct attempt is older
   * than the retry interval tries the direct route again in the background;
   * an idle panel is never probed.
   */
  noteUse(scope: string): void {
    const entry = this.scopes.get(scope);
    if (!entry?.relayed || entry.running || entry.failed || !entry.reopen) return;
    if (Date.now() - entry.directTriedAt < WORKSPACE_DIRECT_RETRY_MS) return;
    entry.directTriedAt = Date.now();
    void this.upgrade(scope).catch(() => undefined);
  }

  private async upgrade(scope: string): Promise<void> {
    const entry = this.scopes.get(scope);
    if (!entry?.reopen || entry.running) return;
    entry.running = true;
    let attempt: WorkspaceAttempt | undefined;
    let candidate: WorkspaceBinding | undefined;
    try {
      const revision = entry.revision;
      const epoch = entry.epoch?.() ?? 0;
      attempt = entry.retain
        ? await entry.retain()
        : {
            invoke: entry.invoke,
            reopen: entry.reopen,
            release: () => undefined,
          };
      const binding = (candidate = await attempt.reopen(true));
      if (
        this.scopes.get(scope) !== entry ||
        entry.failed ||
        entry.revision !== revision ||
        (entry.epoch?.() ?? 0) !== epoch ||
        !isDirectBinding(binding)
      )
        return;
      const oldId = entry.workspaceId;
      entry.retarget?.(binding);
      entry.workspaceId = binding.workspaceId;
      candidate = undefined;
      entry.lastEpoch = entry.epoch?.() ?? 0;
      entry.renewedAt = Date.now();
      entry.relayed = false;
      log.info("route.moved-direct", { node: binding.params.node ?? binding.nodeId });
      await closeWorkspace(attempt.invoke, oldId);
    } finally {
      try {
        if (candidate && attempt) await closeWorkspace(attempt.invoke, candidate.workspaceId);
      } finally {
        entry.running = false;
        attempt?.release();
      }
    }
  }

  async reconcile(scope: string): Promise<void> {
    const entry = this.scopes.get(scope);
    if (!entry || entry.running) return;
    entry.running = true;
    try {
      if (!entry.failed && (entry.epoch?.() ?? 0) === entry.lastEpoch) {
        await entry.invoke("renew_node_workspace", { workspaceId: entry.workspaceId });
      } else throw new Error("Workspace route changed");
      entry.renewedAt = Date.now();
    } catch {
      entry.failed = true;
      let attempt: WorkspaceAttempt | undefined;
      let candidate: WorkspaceBinding | undefined;
      try {
        if (!entry.reopen) return;
        const revision = entry.revision;
        const epoch = entry.epoch?.() ?? 0;
        attempt = entry.retain
          ? await entry.retain()
          : {
              invoke: entry.invoke,
              reopen: entry.reopen,
              release: () => undefined,
            };
        const binding = (candidate = await attempt.reopen());
        if (
          this.scopes.get(scope) !== entry ||
          entry.revision !== revision ||
          (entry.epoch?.() ?? 0) !== epoch
        )
          return;
        const oldId = entry.workspaceId;
        entry.retarget?.(binding);
        entry.workspaceId = binding.workspaceId;
        candidate = undefined;
        entry.lastEpoch = entry.epoch?.() ?? 0;
        entry.renewedAt = Date.now();
        entry.failed = false;
        entry.relayed = !isDirectBinding(binding);
        entry.directTriedAt = Date.now();
        await closeWorkspace(attempt.invoke, oldId);
      } catch {
        /* Retry with the same captured command node on the next bounded tick. */
      } finally {
        try {
          if (candidate && attempt) await closeWorkspace(attempt.invoke, candidate.workspaceId);
        } finally {
          attempt?.release();
        }
      }
    } finally {
      entry.running = false;
    }
  }

  invalidate(scope: string): void {
    const entry = this.scopes.get(scope);
    if (entry) {
      entry.failed = true;
      entry.revision++;
      void this.reconcile(scope).catch(() => undefined);
    }
  }

  release(scope: string): void {
    const entry = this.scopes.get(scope);
    if (!entry) return;
    this.scopes.delete(scope);
    clearInterval(entry.timer);
    void closeWorkspace(entry.invoke, entry.workspaceId);
  }

  releaseAll(): void {
    for (const scope of Array.from(this.scopes.keys())) this.release(scope);
  }
}
