import { parseNetworkModeOwner } from "../containers/index.js";
import { connect } from "node:net";

import {
  previewError,
  requiresListenerOwner,
  type PreviewServiceDefinition,
} from "@orkestrator/protocol/preview-services";

import {
  CLAUDE_BRIDGE_PORT,
  CODEX_BRIDGE_PORT,
  CURSOR_BRIDGE_PORT,
  GROK_ACP_BRIDGE_PORT,
  RETIRED_OPENCODE1_SERVER_PORT,
  OPENCODE2_SERVER_PORT,
  PI_BRIDGE_PORT,
} from "../constants.js";
import type { Environment } from "../models.js";
import type { LoopbackListenerOwnership } from "./listener-ownership.js";
import type {
  PreviewResolution,
  PreviewTargetResolverPort,
  ResolvedPreviewTarget,
} from "./service-registry.js";

export type DockerRunner = (
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<{ stdout: string }>;

export interface PreviewTargetResolverOptions {
  runDocker: DockerRunner;
  /** `orkestrator-owner` label value this backend creates containers with. */
  dockerOwner: string;
  /** Require the owner label to be present (packaged/strict profiles). */
  strictOwner: boolean;
  /** Ports that belong to Orkestrator itself and may never become preview targets. */
  reservedPorts: () => Promise<ReadonlySet<number>> | ReadonlySet<number>;
  /** Inspect results are shared by related services for this long. */
  inspectCacheMs?: number;
  inspectTimeoutMs?: number;
  /** Loopback family probe used by `addressFamily: "auto"`. */
  probeFamily?: (host: "127.0.0.1" | "::1", port: number, timeoutMs: number) => Promise<boolean>;
  now?: () => number;
  /** Optional container relay adapter (`preview-relay-supervisor.ts`). */
  relay?: {
    available(environment: Environment): boolean;
  };
  /**
   * Who listens on a backend-loopback port (`listener-ownership.ts`).
   * Without it every loopback target is `user-registered` and `unchecked`.
   */
  listenerOwnership?: Pick<LoopbackListenerOwnership, "attribute" | "listenerPids" | "stats">;
}

export interface ContainerInspection {
  id: string;
  status: string;
  owner: string;
  environmentId: string;
  ports: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>;
  /** The egress gateway whose namespace (and published ports) it shares. */
  networkOwner?: string | null;
}

/** Docker's container API, CLI, and managed-bridge ports, plus well-known daemon ports. */
const ALWAYS_RESERVED = new Set([2375, 2376]);

/** Docker daemon ports, refused whatever the backend has reserved. */
export function isAlwaysReservedPort(port: number): boolean {
  return ALWAYS_RESERVED.has(port);
}

/**
 * Agent servers inside owned containers. They are published for the backend's
 * own use and reachable through the relay, but are never preview targets.
 */
const CONTAINER_AGENT_PORTS = new Set([
  // Still published, unused, on containers created before OpenCode 2.x.
  RETIRED_OPENCODE1_SERVER_PORT,
  CLAUDE_BRIDGE_PORT,
  CODEX_BRIDGE_PORT,
  CURSOR_BRIDGE_PORT,
  GROK_ACP_BRIDGE_PORT,
  PI_BRIDGE_PORT,
  OPENCODE2_SERVER_PORT,
]);

const INSPECT_FORMAT =
  '{{.Id}}\t{{.State.Status}}\t{{index .Config.Labels "orkestrator-owner"}}\t{{index .Config.Labels "environment-id"}}\t{{json .NetworkSettings.Ports}}\t{{.HostConfig.NetworkMode}}';

export function parseContainerInspection(stdout: string): ContainerInspection | null {
  const line = stdout.trim().split("\n")[0] ?? "";
  const [id, status, owner, environmentId, portsJson, networkMode = ""] = line.split("\t");
  if (!id || !status || portsJson === undefined) return null;
  let ports: ContainerInspection["ports"] = {};
  try {
    const parsed: unknown = JSON.parse(portsJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      ports = parsed as ContainerInspection["ports"];
  } catch {
    return null;
  }
  return {
    id,
    status,
    owner: owner === "<no value>" ? "" : (owner ?? ""),
    environmentId: environmentId === "<no value>" ? "" : (environmentId ?? ""),
    ports,
    networkOwner: parseNetworkModeOwner(networkMode),
  };
}

/**
 * Choose a loopback-reachable binding for one container port. Docker may list
 * IPv4 and IPv6 bindings, wildcard and specific addresses. A binding on a
 * non-loopback interface is not something this backend should dial.
 */
export function selectLoopbackBinding(
  bindings: Array<{ HostIp?: string; HostPort?: string }>,
): { host: "127.0.0.1" | "::1"; family: "ipv4" | "ipv6"; port: number } | null {
  const candidates: Array<{
    rank: number;
    host: "127.0.0.1" | "::1";
    family: "ipv4" | "ipv6";
    port: number;
  }> = [];
  for (const binding of bindings) {
    const port = Number(binding.HostPort);
    if (!/^[1-9]\d{0,4}$/.test(binding.HostPort ?? "") || port > 65_535) continue;
    const ip = (binding.HostIp ?? "").replace(/^\[|\]$/g, "");
    if (ip === "127.0.0.1") candidates.push({ rank: 0, host: "127.0.0.1", family: "ipv4", port });
    else if (ip === "" || ip === "0.0.0.0")
      candidates.push({ rank: 1, host: "127.0.0.1", family: "ipv4", port });
    else if (ip === "::1") candidates.push({ rank: 2, host: "::1", family: "ipv6", port });
    else if (ip === "::") candidates.push({ rank: 3, host: "::1", family: "ipv6", port });
  }
  candidates.sort((a, b) => a.rank - b.rank);
  const best = candidates[0];
  return best ? { host: best.host, family: best.family, port: best.port } : null;
}

/** How often a family probe checks its limit; see {@link defaultProbeFamily}. */
const PROBE_TICK_MS = 50;

/**
 * Whether something on this machine accepts connections at `host:port`.
 *
 * The kernel answers a loopback connect at once, so an answer that seems late
 * is one this process was too busy to read. A single timer that came due
 * during such a stall fired before the waiting answer was read, an IPv6-only
 * server was taken for absent, and the preview dialled 127.0.0.1 instead
 * (flake 2880). The limit is therefore counted in ticks: a stall of any length
 * uses up one of them.
 */
export function defaultProbeFamily(
  host: "127.0.0.1" | "::1",
  port: number,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, family: host === "::1" ? 6 : 4 });
    const done = (value: boolean) => {
      clearInterval(timer);
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      socket.destroy();
      resolve(value);
    };
    let ticksLeft = Math.ceil(timeoutMs / PROBE_TICK_MS);
    const timer = setInterval(() => {
      ticksLeft -= 1;
      if (ticksLeft <= 0) done(false);
    }, PROBE_TICK_MS);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/**
 * Maps a stable service to its currently authorized endpoint on the backend
 * machine. Container identity comes from backend storage, never from a request.
 * A missing publication is `target-unmapped` — there is no fallback to a
 * similarly numbered host port.
 */
export class PreviewTargetResolver implements PreviewTargetResolverPort {
  private readonly inspections = new Map<
    string,
    { at: number; promise: Promise<ContainerInspection | "missing"> }
  >();
  private readonly environmentContainers = new Map<string, string>();
  private readonly inspectCacheMs: number;
  private readonly inspectTimeoutMs: number;
  private readonly now: () => number;
  private readonly probeFamily: NonNullable<PreviewTargetResolverOptions["probeFamily"]>;
  private inflightInspections = 0;

  constructor(private readonly options: PreviewTargetResolverOptions) {
    this.inspectCacheMs = options.inspectCacheMs ?? 1_500;
    this.inspectTimeoutMs = options.inspectTimeoutMs ?? 10_000;
    this.now = options.now ?? Date.now;
    this.probeFamily = options.probeFamily ?? defaultProbeFamily;
  }

  invalidate(environmentId: string, containerId?: string | null): void {
    const known = containerId ?? this.environmentContainers.get(environmentId);
    if (known) this.inspections.delete(known);
    this.environmentContainers.delete(environmentId);
  }

  stats() {
    return {
      cachedInspections: this.inspections.size,
      inflightInspections: this.inflightInspections,
      ...this.options.listenerOwnership?.stats(),
    };
  }

  async listenerPids(target: ResolvedPreviewTarget): Promise<readonly number[] | null> {
    return this.options.listenerOwnership?.listenerPids(target.port, target.addressFamily) ?? null;
  }

  async resolve(
    definition: PreviewServiceDefinition,
    environment: Environment,
    { signal }: { signal: AbortSignal },
  ): Promise<PreviewResolution> {
    switch (definition.targetKind) {
      case "container":
        return this.resolveContainer(definition, environment, signal);
      case "worktree":
        if (environment.environmentType !== "local") {
          return {
            ok: false,
            error: previewError("target-unverified", {
              message: "Worktree services require a local environment.",
            }),
          };
        }
        if (environment.status !== "running") return this.stopped(environment);
        return this.resolveLoopback(definition, environment);
      case "backend-host":
        return this.resolveLoopback(definition, environment);
    }
  }

  private stopped(environment: Environment): PreviewResolution {
    return {
      ok: false,
      error: previewError("environment-stopped"),
      readiness: {
        environment: {
          state: "failed",
          lifecycle: environment.status === "stopped" ? "stopped" : "other",
          failure: "environment-stopped",
        },
        binding: { state: "skipped" },
      },
    };
  }

  private async resolveContainer(
    definition: PreviewServiceDefinition,
    environment: Environment,
    signal: AbortSignal,
  ): Promise<PreviewResolution> {
    if (environment.environmentType !== "containerized") {
      return {
        ok: false,
        error: previewError("target-unverified", {
          message: "Container services require a containerized environment.",
        }),
      };
    }
    if (CONTAINER_AGENT_PORTS.has(definition.applicationPort)) {
      return {
        ok: false,
        error: previewError("forbidden", {
          layer: "binding",
          message: `Container port ${definition.applicationPort} is an Orkestrator agent server and cannot be previewed.`,
        }),
      };
    }
    const containerId = environment.containerId;
    if (environment.status !== "running" || !containerId) return this.stopped(environment);
    this.environmentContainers.set(environment.id, containerId);
    let inspection: ContainerInspection | "missing";
    try {
      inspection = await this.inspect(containerId, signal);
    } catch (error) {
      if (signal.aborted) return { ok: false, error: previewError("generation-changed") };
      const timedOut = error instanceof Error && /timed? ?out/i.test(error.message);
      return {
        ok: false,
        error: previewError(timedOut ? "connect-timeout" : "backend-unavailable", {
          layer: "binding",
          message: timedOut
            ? "Docker did not answer in time."
            : "Docker is unavailable on the backend.",
        }),
      };
    }
    if (inspection === "missing") {
      return {
        ok: false,
        error: previewError("environment-stopped", {
          message: "The environment's container no longer exists.",
        }),
        readiness: {
          environment: { state: "failed", lifecycle: "missing", failure: "environment-stopped" },
        },
      };
    }
    // Ownership: the container must be this environment's container, created by
    // this backend profile. An environment id label that disagrees means the
    // stored container id points at someone else's container.
    const ownerMismatch = inspection.owner
      ? inspection.owner !== this.options.dockerOwner
      : this.options.strictOwner;
    if (inspection.environmentId !== environment.id || ownerMismatch) {
      return {
        ok: false,
        error: previewError("target-unverified", {
          message: "The container is not owned by this environment.",
        }),
      };
    }
    if (inspection.status !== "running") return this.stopped({ ...environment, status: "stopped" });

    const key = `${definition.applicationPort}/tcp`;
    const bindings = inspection.ports[key];
    if (!bindings || bindings.length === 0) {
      const relay = this.options.relay?.available(environment) ?? false;
      if (relay) {
        return {
          ok: true,
          target: {
            transportKind: "container-relay",
            host: "127.0.0.1",
            port: definition.applicationPort,
            addressFamily: "ipv4",
            containerId: inspection.id,
            ownership: "owned-container",
            bindingKey: `relay:${inspection.id}:${definition.applicationPort}`,
            tls:
              definition.scheme === "https"
                ? { servername: definition.tlsServerName ?? "localhost" }
                : null,
            relay: {
              environmentId: environment.id,
              containerId: inspection.id,
              port: definition.applicationPort,
            },
          },
        };
      }
      return {
        ok: false,
        error: previewError("target-unmapped", {
          message: `Container port ${definition.applicationPort} is not published. Add a mapping, or use the relay if available.`,
        }),
        readiness: {
          environment: { state: "ok", lifecycle: "running" },
          binding: { state: "failed", failure: "target-unmapped" },
        },
      };
    }
    const selected = selectLoopbackBinding(bindings);
    if (!selected) {
      return {
        ok: false,
        error: previewError("target-unmapped", {
          message: `Container port ${definition.applicationPort} is published only on a non-loopback interface.`,
        }),
        readiness: {
          environment: { state: "ok", lifecycle: "running" },
          binding: { state: "failed", failure: "target-unmapped" },
        },
      };
    }
    const target: ResolvedPreviewTarget = {
      transportKind: "published-port",
      host: selected.host,
      port: selected.port,
      addressFamily: selected.family,
      containerId: inspection.id,
      ownership: "owned-container",
      bindingKey: `container:${inspection.id}:${selected.family}:${selected.port}`,
      tls:
        definition.scheme === "https"
          ? { servername: definition.tlsServerName ?? "localhost" }
          : null,
    };
    return { ok: true, target };
  }

  private inspect(
    containerId: string,
    signal: AbortSignal,
  ): Promise<ContainerInspection | "missing"> {
    const cached = this.inspections.get(containerId);
    if (cached && this.now() - cached.at < this.inspectCacheMs) return cached.promise;
    this.inflightInspections += 1;
    const promise = this.options
      .runDocker(["inspect", "--type", "container", "--format", INSPECT_FORMAT, containerId], {
        timeoutMs: this.inspectTimeoutMs,
        signal,
      })
      .then(async ({ stdout }) => {
        const parsed = parseContainerInspection(stdout);
        if (!parsed) throw new Error("Unrecognized docker inspect output");
        if (!parsed.networkOwner) return parsed;
        // A runtime behind an egress gateway publishes through the gateway,
        // which owns the namespace; ownership stays the runtime's.
        const owner = await this.options.runDocker(
          [
            "inspect",
            "--type",
            "container",
            "--format",
            "{{json .NetworkSettings.Ports}}",
            parsed.networkOwner,
          ],
          { timeoutMs: this.inspectTimeoutMs, signal },
        );
        let ports: ContainerInspection["ports"] = {};
        try {
          const value: unknown = JSON.parse(owner.stdout.trim() || "{}");
          if (value && typeof value === "object" && !Array.isArray(value)) {
            ports = value as ContainerInspection["ports"];
          }
        } catch {
          throw new Error("Unrecognized docker inspect output");
        }
        return { ...parsed, ports };
      })
      .catch((error: unknown): "missing" => {
        const message = error instanceof Error ? error.message : String(error);
        if (/no such (object|container)/i.test(message)) return "missing";
        throw error;
      })
      .finally(() => {
        this.inflightInspections -= 1;
      });
    this.inspections.set(containerId, { at: this.now(), promise });
    // Failures are not cached: the next caller retries.
    promise.catch(() => {
      if (this.inspections.get(containerId)?.promise === promise)
        this.inspections.delete(containerId);
    });
    // Bound the cache: containers come and go with environments.
    if (this.inspections.size > 256) {
      const oldest = this.inspections.keys().next().value;
      if (oldest) this.inspections.delete(oldest);
    }
    return promise;
  }

  /**
   * Backend-loopback targets. The port is shared by every local environment on
   * this machine, so an open port is never proof of ownership:
   *
   * - a listener started from this environment's terminal or agent resolves
   *   as `managed-process`, keyed to that process so a restart rebinds;
   * - a `worktree` service never opens a listener another environment started;
   * - a generated (seeded) `worktree` service opens nothing else either, until
   *   the user confirms it, which turns it into their own registration;
   * - a user registration otherwise stays `user-registered`: whatever listens
   *   on the port is shown, and diagnostics say so.
   */
  private async resolveLoopback(
    definition: PreviewServiceDefinition,
    environment: Environment,
  ): Promise<PreviewResolution> {
    const port = definition.applicationPort;
    const reserved = await this.options.reservedPorts();
    if (isAlwaysReservedPort(port) || reserved.has(port)) {
      return {
        ok: false,
        error: previewError("forbidden", {
          layer: "binding",
          message: `Port ${port} belongs to Orkestrator or Docker and cannot be previewed.`,
        }),
      };
    }
    let family: "ipv4" | "ipv6";
    if (definition.addressFamily === "ipv4") family = "ipv4";
    else if (definition.addressFamily === "ipv6") family = "ipv6";
    else if (await this.probeFamily("127.0.0.1", port, 500)) family = "ipv4";
    else if (await this.probeFamily("::1", port, 500)) family = "ipv6";
    else family = "ipv4";
    const target = (
      ownership: "user-registered" | "managed-process",
      owner?: { processKey: string; listenerPids: readonly number[] },
    ): ResolvedPreviewTarget => ({
      transportKind: "backend-loopback",
      host: family === "ipv6" ? "::1" : "127.0.0.1",
      port,
      addressFamily: family,
      containerId: null,
      ownership,
      bindingKey: `loopback:${family}:${port}${owner ? `:process:${owner.processKey}` : ""}`,
      ...(owner ? { listenerPids: owner.listenerPids } : {}),
      tls:
        definition.scheme === "https"
          ? { servername: definition.tlsServerName ?? "localhost" }
          : null,
    });
    const found = this.options.listenerOwnership
      ? await this.options.listenerOwnership.attribute(environment.id, port, family)
      : ({ attribution: "unchecked", retryable: false } as const);
    const listener = found.attribution;
    if (found.attribution === "this-environment") {
      return { ok: true, target: target("managed-process", found), listener };
    }
    if (listener === "other-environment" && definition.targetKind === "worktree") {
      return {
        ok: false,
        listener,
        recheck: true,
        error: previewError("target-unverified", {
          retryable: true,
          message: `Port ${port} on the backend host is served by a process another environment started. It is not shown here.`,
        }),
      };
    }
    if (requiresListenerOwner(definition)) {
      const why =
        listener === "none"
          ? `Nothing this environment started is listening on port ${port} yet.`
          : listener === "unattributed"
            ? `A process this environment did not start is listening on port ${port}.`
            : `This backend host cannot check which process listens on port ${port}.`;
      return {
        ok: false,
        listener,
        recheck: listener !== "unchecked" || found.retryable === true,
        error: previewError("target-unverified", {
          retryable: listener !== "unchecked" || found.retryable === true,
          message: why,
        }),
      };
    }
    return { ok: true, target: target("user-registered"), listener };
  }
}
