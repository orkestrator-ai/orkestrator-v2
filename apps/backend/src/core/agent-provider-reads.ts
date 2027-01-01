import type {
  NativeAgentCommandRefreshOutcome,
  NativeAgentRuntimeNotice,
  NativeAgentRuntimeSummary,
  NativeAgentSlashCommand,
} from "@orkestrator/protocol/native-agent";

/*
 * What a provider answers to the backend's side reads: its command catalogue,
 * its runtime health and the configuration its runtime loaded. Callers import
 * these from `agent-provider-contract.ts`, whose provider interfaces use them.
 */

/**
 * Options for a provider read a caller bounds with a deadline. When `signal`
 * aborts (the caller's deadline fired or it stopped waiting), a provider that
 * honours it stops the read and releases its request; one that does not keeps
 * reading and the caller discards the late answer. Only reads take it: a
 * mutation's outcome is ambiguous once sent, so aborting one stops nothing.
 */
export interface ProviderReadOptions {
  readonly signal?: AbortSignal;
}

/** One `/runtime-health` read, as MCP apply evidence. */
export type ProviderMcpConfigReport =
  { state: "evidence"; evidence: ProviderMcpConfigEvidence } | { state: "none" };

/** See `NativeAgentRuntimeProvider.mcpConfigEvidence`. */
export interface ProviderMcpConfigEvidence {
  /**
   * `sha256:<base64url>`, `absent` or `excluded` per reported file. `local`
   * repeats Claude's `user` digest only when that query also loaded the
   * private-local map inside the same file (its source scope was `all`).
   */
  sources: { user?: string; project?: string; local?: string };
  /** When the runtime read that configuration. */
  observedAt: string;
  /** `process` when the bridge reports one load for every session (Grok). */
  scope: "session" | "process";
  /**
   * Servers the configuration dropped that the runtime still runs (Claude: a
   * CLI kept alive by background work that could not unload them). Absent
   * when there are none or the bridge predates the field.
   */
  staleServers?: string[];
}

export type ProviderMcpConfigEvidenceRead = ProviderMcpConfigReport | { state: "not-running" };

export interface ProviderCommandCatalogue {
  /** Descriptors carry execution identity negotiated with this provider. */
  enhanced: boolean;
  commands: NativeAgentSlashCommand[];
  /**
   * `ready` is authoritative (including empty). `stale` is a retained list the
   * provider could not refresh. `unsupported` means the integration exposes no
   * provider commands. `missing` means the provider does not hold the session.
   */
  status: "ready" | "stale" | "unsupported" | "missing";
  truncated?: boolean;
  revision?: number;
  generation?: string;
  freshness?: "push" | "ttl";
  /** A `stale` list the provider completes when its session attaches. */
  attachPending?: boolean;
}

export interface ProviderCommandRefreshResult {
  outcome: NativeAgentCommandRefreshOutcome;
  message?: string;
}

export interface ProviderRuntimeHealth {
  summary: NativeAgentRuntimeSummary;
  notices: NativeAgentRuntimeNotice[];
  /** Whether the empty/non-empty result came from a successful provider read. */
  authoritative?: boolean;
}
