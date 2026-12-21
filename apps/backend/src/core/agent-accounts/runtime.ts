import { createHash } from "node:crypto";
import path from "node:path";

import type { AgentAccountPlatform } from "@orkestrator/protocol/agent-accounts";
import type { PlanUsageSnapshot } from "@orkestrator/protocol/plan-usage";

import { HostProviderLogins } from "./host-provider-login.js";
import { AgentAccountLastUsage } from "./last-usage.js";
import { AgentAccountSharedUsage } from "./shared-usage.js";
import type { AgentAccountLoginHandle } from "./login.js";
import {
  createPlanUsageReader,
  PlanUsageState,
  type PlanUsageReader,
} from "../plan-usage/index.js";

/**
 * Login refreshers the backend's login keeper provides. Each returns
 * `undefined` when there is nothing to ask (the keeper is not running yet, or
 * has stopped), which callers treat as "no refresh happened".
 */
export type AgentAccountsRuntimeOptions = {
  /** `ContainerClaudeLoginKeeper.refreshLocalLoginIfDue`. */
  localClaudeLoginRefresher?: () => Promise<unknown> | undefined;
  /** `ContainerClaudeLoginKeeper.refreshHostIfDue`. */
  hostClaudeLoginRefresher?: () => Promise<unknown> | undefined;
  /** `createCodexLoginRefresher`: renews the Codex login in the home that owns it. */
  localCodexLoginRefresher?: (home: string) => Promise<void> | undefined;
};

/** A sign-in started by `startAgentAccountLogin`. */
export interface AgentAccountLogin {
  operationId: string;
  completedAt?: string;
  temporaryHome?: string;
  committing?: boolean;
  platform: AgentAccountPlatform;
  /** The new account's id, or for `reauthenticate` the active account's. */
  accountId: string;
  mode: "add" | "reauthenticate";
  state: "pending" | "succeeded" | "failed";
  handle?: AgentAccountLoginHandle;
  codeSubmitted?: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface AgentAccountCachedUsage {
  expiresAt: number;
  rateLimited?: boolean;
  snapshot: PlanUsageSnapshot;
}

const MAX_MCP_DIGESTS_PER_SERVER = 8;
const MAX_MCP_SERVERS = 128;

/** The host's MCP refresh-token digests, most recent first, per `mcpOAuth` key. */
export class HostMcpRefreshDigests {
  private readonly digests = new Map<string, string[]>();

  remember(credentials: string): void {
    let mcpOAuth: unknown;
    try {
      mcpOAuth = (JSON.parse(credentials) as { mcpOAuth?: unknown } | null)?.mcpOAuth;
    } catch {
      return;
    }
    if (!mcpOAuth || typeof mcpOAuth !== "object" || Array.isArray(mcpOAuth)) return;
    for (const [key, entry] of Object.entries(mcpOAuth)) {
      const token = (entry as { refreshToken?: unknown } | null)?.refreshToken;
      if (typeof token !== "string" || !token.trim()) continue;
      const digest = createHash("sha256").update(token).digest("hex");
      const known = this.digests.get(key) ?? [];
      this.digests.delete(key);
      this.digests.set(
        key,
        [digest, ...known.filter((value) => value !== digest)].slice(0, MAX_MCP_DIGESTS_PER_SERVER),
      );
    }
    for (const key of this.digests.keys()) {
      if (this.digests.size <= MAX_MCP_SERVERS) break;
      this.digests.delete(key);
    }
  }

  snapshot(): Record<string, string[]> {
    return Object.fromEntries(this.digests);
  }
}

const MAX_TOKEN_DIGESTS_PER_SLOT = 16;
const MAX_TOKEN_SLOTS = MAX_MCP_SERVERS + 1;

/**
 * Digests of every Claude token, access and refresh, the backend has read from
 * the host, most recent first, per login slot (`claudeAiOauth`, or
 * `mcpOAuth/<server>`). Handed to the in-container drop, restrict and merge
 * commands, so an entry carrying one of these tokens is known to be a copy of
 * the host's login whoever wrote it there, even after the host signed out.
 * Kept in memory only: a backend restart starts empty.
 */
export class HostClaudeTokenDigests {
  private readonly digests = new Map<string, string[]>();

  remember(credentials: string): void {
    let login: { claudeAiOauth?: unknown; mcpOAuth?: unknown } | null;
    try {
      login = JSON.parse(credentials) as typeof login;
    } catch {
      return;
    }
    if (!login || typeof login !== "object") return;
    const slots: Array<[string, unknown]> = [["claudeAiOauth", login.claudeAiOauth]];
    if (login.mcpOAuth && typeof login.mcpOAuth === "object" && !Array.isArray(login.mcpOAuth)) {
      for (const [key, entry] of Object.entries(login.mcpOAuth))
        slots.push([`mcpOAuth/${key}`, entry]);
    }
    for (const [slot, entry] of slots) {
      if (!entry || typeof entry !== "object") continue;
      const { accessToken, refreshToken } = entry as {
        accessToken?: unknown;
        refreshToken?: unknown;
      };
      const seen = [accessToken, refreshToken]
        .filter((token): token is string => typeof token === "string" && token.trim() !== "")
        .map((token) => createHash("sha256").update(token).digest("hex"));
      if (seen.length === 0) continue;
      const known = this.digests.get(slot) ?? [];
      this.digests.delete(slot);
      this.digests.set(
        slot,
        [...seen, ...known.filter((value) => !seen.includes(value))].slice(
          0,
          MAX_TOKEN_DIGESTS_PER_SLOT,
        ),
      );
    }
    for (const slot of this.digests.keys()) {
      if (this.digests.size <= MAX_TOKEN_SLOTS) break;
      this.digests.delete(slot);
    }
  }

  snapshot(): Record<string, string[]> {
    return Object.fromEntries(this.digests);
  }
}

/**
 * Agent-account state of one backend: the account mutation chain, the single
 * in-flight account sign-in, per-platform host operations, per-account usage, plan usage (`planUsage`, `readPlanUsage`,
 * `lastUsage`), what was pushed into each container, the login refreshers its
 * keeper provides, and the coordinator homes whose Keychain login was already
 * removed. Owned by `BackendRuntime` as `accounts` and reached through
 * `context.runtime` at call time. The refreshers are construction options, not
 * registrations: `index.ts` passes closures over its keeper.
 */
export class AgentAccountsRuntime {
  readonly hostLogins = new HostProviderLogins();
  readonly lastUsage = new AgentAccountLastUsage();
  /** The newest reading of each login identity, shared with other machines. */
  readonly sharedUsage = new AgentAccountSharedUsage();
  /** The active account's plan usage: the cache sessions write through. */
  readonly planUsage = new PlanUsageState();
  /** The provider read behind the settings card, over `planUsage.cache`. */
  readonly readPlanUsage: PlanUsageReader = createPlanUsageReader({ cache: this.planUsage.cache });
  /** MCP refresh tokens seen on the host, as digests handed to containers. */
  readonly hostMcpRefreshDigests = new HostMcpRefreshDigests();
  /** Every Claude token seen on the host, as digests handed to containers. */
  readonly hostClaudeTokenDigests = new HostClaudeTokenDigests();
  private readonly options: AgentAccountsRuntimeOptions;
  private readonly clearedCoordinatorKeychainHomes = new Set<string>();
  private mutation: Promise<void> = Promise.resolve();
  /** The tail of each Codex home's lock, keyed by resolved path. */
  private readonly codexHomeLocks = new Map<string, Promise<void>>();
  /**
   * The single in-flight sign-in. One at a time across platforms: both CLIs
   * are human-paced browser flows and a second one would only confuse which
   * tab belongs to which account.
   */
  private login: AgentAccountLogin | undefined;
  private readonly usage = new Map<string, AgentAccountCachedUsage>();
  /** Changes to selection or switching preferences invalidate pending decisions. */
  selectionRevision = 0;
  private readonly usageGenerations = new Map<string, number>();
  /**
   * What each container was last handed, as a digest of the access-only text,
   * so the keeper only writes into a container when the host's login changed.
   * Lost on restart, when every running container is simply pushed once more.
   */
  private readonly pushedClaudeLogins = new Map<string, string>();
  /**
   * Account directories a usage renewal is running `claude` in, keyed
   * `<platform>:<id>`. Removal refuses them: the CLI would recreate a directory
   * deleted under it.
   */
  private readonly renewingLogins = new Set<string>();

  constructor(options: AgentAccountsRuntimeOptions = {}) {
    this.options = options;
  }

  /**
   * Asks the keeper to have Claude refresh the active local login when it is
   * due. Resolves `false` when there was no keeper to ask; a failed refresh
   * still counts as asked.
   */
  refreshLocalClaudeLogin(): Promise<boolean> {
    return asked(this.options.localClaudeLoginRefresher?.());
  }

  /**
   * Asks the host to refresh the active Claude login when it is due, so a
   * container start that finds the host token expired does not leave the
   * container signed out until the keeper's next pass.
   */
  refreshHostClaudeLogin(): Promise<boolean> {
    return asked(this.options.hostClaudeLoginRefresher?.());
  }

  /**
   * Renews the Codex login in `home`; `false` when there was nothing to ask.
   * Runs under the home's lock (`withCodexHome`), so a refresh that read the
   * previous login finishes before a reauthentication installs the new one,
   * rather than persisting its rotated copy of the old login over it.
   */
  refreshLocalCodexLogin(home: string): Promise<boolean> {
    return this.withCodexHome(home, () => asked(this.options.localCodexLoginRefresher?.(home)));
  }

  /**
   * Runs `run` once every earlier holder of the same Codex home is done. Taken
   * by refreshes, by promoting a renewed login into the home and by a
   * container delivery that rechecks the file before writing it. Never call
   * `refreshLocalCodexLogin` from inside `run`: the lock is not reentrant.
   */
  async withCodexHome<T>(home: string, run: () => Promise<T>): Promise<T> {
    const key = path.resolve(home);
    const previous = this.codexHomeLocks.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => held);
    this.codexHomeLocks.set(key, tail);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (this.codexHomeLocks.get(key) === tail) this.codexHomeLocks.delete(key);
    }
  }

  /** Runs `run` after every account mutation already queued, one at a time. */
  async withMutation<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.mutation;
    let release: () => void = () => undefined;
    this.mutation = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await run();
    } finally {
      release();
    }
  }

  activeLogin(): AgentAccountLogin | undefined {
    return this.login;
  }

  claimLogin(login: AgentAccountLogin): void {
    this.login = login;
  }

  clearLogin(): void {
    this.login = undefined;
  }

  cachedUsage(key: string): AgentAccountCachedUsage | undefined {
    return this.usage.get(key);
  }

  cacheUsage(key: string, entry: AgentAccountCachedUsage): void {
    this.usage.set(key, entry);
  }

  forgetUsage(key: string): void {
    this.usage.delete(key);
  }

  usageGeneration(key: string): number {
    return this.usageGenerations.get(key) ?? 0;
  }

  bumpUsageGeneration(key: string): void {
    this.usageGenerations.set(key, this.usageGeneration(key) + 1);
  }

  pushedClaudeLogin(containerId: string): string | undefined {
    return this.pushedClaudeLogins.get(containerId);
  }

  rememberPushedClaudeLogin(containerId: string, digest: string): void {
    this.pushedClaudeLogins.set(containerId, digest);
  }

  forgetPushedClaudeLogin(containerId: string): void {
    this.pushedClaudeLogins.delete(containerId);
  }

  /** Mark a login renewal as running. Call under `withMutation`, after checking the account exists. */
  beginLoginRenewal(key: string): void {
    this.renewingLogins.add(key);
  }

  endLoginRenewal(key: string): void {
    this.renewingLogins.delete(key);
  }

  isRenewingLogin(key: string): boolean {
    return this.renewingLogins.has(key);
  }

  /** True the first time a coordinator home's Keychain login is to be removed. */
  claimCoordinatorKeychainClear(coordinatorHome: string): boolean {
    if (this.clearedCoordinatorKeychainHomes.has(coordinatorHome)) return false;
    this.clearedCoordinatorKeychainHomes.add(coordinatorHome);
    return true;
  }
}

async function asked(refreshing: Promise<unknown> | undefined): Promise<boolean> {
  if (!refreshing) return false;
  await refreshing.catch(() => undefined);
  return true;
}
