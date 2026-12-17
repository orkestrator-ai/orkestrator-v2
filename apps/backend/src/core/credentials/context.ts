import { randomUUID } from "node:crypto";
import type { spawn } from "node:child_process";
import type {
  CredentialRuntime,
  CredentialVaultStatus,
  CredentialVaultKind,
} from "@orkestrator/protocol/agent-credentials";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import { currentCredentialOwner } from "./owner.js";
import type { CredentialFetch } from "./public-https.js";
import type { CredentialRecordStore } from "./records.js";
import type { CredentialLaunch } from "./runner.js";
import { MemoryCredentialVault, type CredentialVault } from "./vault.js";

/** The conversation a tab runs, as the backend's session record says. */
export interface CredentialSessionInfo {
  agent: string | null;
  logicalSessionKey: string;
  /** The provider conversation that owns a pending request. */
  providerSessionId: string | null;
  /** The session's resolved execution policy, when recorded. */
  policy: NativeAgentExecutionPolicy | null;
}

/** Where an environment's agent runs right now. */
export interface CredentialRuntimeInfo {
  runtime: CredentialRuntime;
  /** Container id, worktree path or coordinator checkout. A change ends grants. */
  identity: string;
  /** The container firewall is authoritative even for older session records. */
  networkAccess?: "restricted" | "full";
}

/**
 * What the credential service needs from the rest of the backend. Every
 * answer is read from the backend's own records, never from the agent.
 */
export interface CredentialHost {
  session(environmentId: string, tabId: string): Promise<CredentialSessionInfo | null>;
  runtime(environmentId: string): Promise<CredentialRuntimeInfo | null>;
  hasApprovalTab(environmentId: string, tabId: string): Promise<boolean>;
  /** Reads authoritative rows inside the dispatch transaction. */
  dispatchBinding?(
    environmentId: string,
    tabId: string,
    agent: string | null,
  ): {
    session: CredentialSessionInfo | null;
    runtime: CredentialRuntimeInfo | null;
  };
  /** Pins the runtime while a trusted request is prepared and sent. */
  beginUse?(environmentId: string, tabId: string): Promise<() => void>;
  /** Where a tab's credential commands run; throws a user-facing error when they cannot. */
  launch(environmentId: string, tabId: string): Promise<CredentialLaunch>;
  /**
   * Lights the environment's "needs your input" badge for a new request, which
   * plays the question sound and raises the desktop notification, so a person
   * who is not watching the tab learns a card is waiting. Keyed by the request
   * id so it rings once. Content-free: ids only.
   */
  requestAttention?(input: {
    environmentId: string;
    requestId: string;
    logicalSessionKey: string | null;
  }): Promise<void>;
}

export interface CredentialServiceOptions {
  portable?: boolean;
  records: CredentialRecordStore;
  /** Where saved connections' values live. */
  vault: CredentialVault;
  vaults?: Partial<Record<CredentialVaultKind, CredentialVault>>;
  vaultStatus: CredentialVaultStatus;
  host: CredentialHost;
  /** Parent of worktree runs' private directories (inside the data directory). */
  runRoot: string;
  now?: () => number;
  monotonic?: () => number;
  bootId?: string;
  fetch?: CredentialFetch;
  resolveHttpAddress?: (hostname: string) => Promise<readonly { address: string }[]>;
  spawnProcess?: typeof spawn;
  /**
   * How often the sweep polls while it has work with no due time (ms);
   * expiries arm it for their own time. 0 disables the timer (tests drive
   * `sweep`).
   */
  sweepIntervalMs?: number;
}

type Waiter = () => void;

/** The state the collaborators share. */
export class CredentialContext {
  readonly portable: boolean;
  readonly records: CredentialRecordStore;
  readonly vault: CredentialVault;
  private readonly vaults: CredentialServiceOptions["vaults"];
  readonly vaultStatus: CredentialVaultStatus;
  /** Temporary values: this process only, gone on restart. */
  readonly temporary = new MemoryCredentialVault();
  readonly host: CredentialHost;
  readonly runRoot: string;
  readonly now: () => number;
  readonly monotonic: () => number;
  readonly bootId: string;
  readonly owner = currentCredentialOwner();
  readonly fetch: CredentialFetch | undefined;
  readonly resolveHttpAddress: CredentialServiceOptions["resolveHttpAddress"];
  readonly spawnProcess: typeof spawn | undefined;
  private readonly waiters = new Map<string, Set<Waiter>>();
  private stopped = false;

  constructor(options: CredentialServiceOptions) {
    this.portable = options.portable === true;
    this.records = options.records;
    this.vault = options.vault;
    this.vaults = options.vaults;
    this.vaultStatus = options.vaultStatus;
    this.host = options.host;
    this.runRoot = options.runRoot;
    this.now = options.now ?? Date.now;
    this.monotonic = options.monotonic ?? (() => performance.now());
    this.bootId = options.bootId ?? randomUUID();
    this.fetch = options.fetch;
    this.resolveHttpAddress = options.resolveHttpAddress;
    this.spawnProcess = options.spawnProcess;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  vaultFor(kind: CredentialVaultKind): CredentialVault | undefined {
    return kind === this.vault.kind ? this.vault : this.vaults?.[kind];
  }

  /** Wakes everyone waiting on `key` (a request or operation id). */
  notify(key: string): void {
    const waiting = this.waiters.get(key);
    if (!waiting) return;
    this.waiters.delete(key);
    for (const wake of waiting) wake();
  }

  /**
   * Waits until `ready()` holds or `ms` passes, re-checking on each
   * notification for `key`. Always returns; the caller re-reads the record.
   */
  async waitFor(key: string, ms: number, ready: () => boolean): Promise<void> {
    const deadline = this.monotonic() + ms;
    while (!this.stopped && !ready()) {
      const remaining = deadline - this.monotonic();
      if (remaining <= 0) return;
      await new Promise<void>((resolve) => {
        const waiting = this.waiters.get(key) ?? new Set<Waiter>();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const wake = () => {
          clearTimeout(timer);
          waiting.delete(wake);
          if (waiting.size === 0 && this.waiters.get(key) === waiting) this.waiters.delete(key);
          resolve();
        };
        timer = setTimeout(wake, Math.min(remaining, 5_000));
        timer.unref?.();
        waiting.add(wake);
        this.waiters.set(key, waiting);
      });
    }
  }

  /** Shutdown: every waiter returns now and no new wait blocks. */
  wakeAll(): void {
    this.stopped = true;
    for (const key of Array.from(this.waiters.keys())) this.notify(key);
  }

  announce(id: string): void {
    this.records.announce(id);
  }
}
