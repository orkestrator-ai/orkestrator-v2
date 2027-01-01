import { agentAccountsChangedEvent } from "@orkestrator/protocol/contract/domains/events";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import {
  isAutoSwitchAccountIncluded,
  normalizeAgentAccountAutoSwitchSettings,
  withAutoSwitchTicks,
  type AgentAccountAutoSwitchSettings,
  type AgentAccountAutoSwitchState,
  type AgentAccountAutoSwitchStates,
  type AutoSwitchReason,
  type AgentAccountAutoSwitchLastKept,
} from "@orkestrator/protocol/agent-account-auto-switch";
import {
  AGENT_ACCOUNT_PLATFORMS,
  DEFAULT_AGENT_ACCOUNT_ID,
  MAX_AGENT_ACCOUNT_LABEL_LENGTH,
  MAX_AGENT_ACCOUNTS_PER_PLATFORM,
  type AgentAccountLoginProgress,
  type AgentAccountPlatform,
  type AgentAccountsSnapshot,
  type AgentAccountSummary,
} from "@orkestrator/protocol/agent-accounts";
import {
  normalizeUsageIdentity,
  usageIdentityKey,
  type UsageIdentity,
} from "@orkestrator/protocol/agent-account-shared-usage";
import { AGENT_PLATFORM_LABELS } from "@orkestrator/protocol/agent-platforms";
import type { PlanUsageSnapshot } from "@orkestrator/protocol/plan-usage";

import type { AutoSwitchSnapshot } from "./auto-switch.js";
import type { CommandContext } from "../commands/index.js";
import { resolveClaudeBinary, resolveCodexBinary } from "../commands/agent-support.js";
import { getClaudeOAuthAccessToken } from "../claude-host-credentials.js";
import { readRuntimeHostClaudeCredentials } from "../commands/files.js";
import { runCommand } from "../shell.js";
import {
  isStoredAgentAccountId,
  type AgentAccountStore,
  type StoredAgentAccount,
  type StoredAgentAccountAutoSwitch,
} from "./store.js";
import {
  agentAccountHome,
  claudeAccountLoginState,
  claudeKeychainService,
  codexAccountLoginState,
  hostClaudeJsonPath,
  hostClaudeConfigDir,
  prepareAgentAccountHome,
  privateSharedEntries,
  readClaudeAccountJson,
  readCodexAuthFile,
  type AgentAccountLoginState,
} from "./homes.js";
import { markContainersForClaudeLoginRefresh } from "./containers.js";
import {
  isAgentAccountInUseByLocalBridge,
  markLocalBridgesForLoginRefresh,
  readAddedClaudeCredentials,
  runtimeHostCodexHome,
} from "./active.js";
import {
  agentAccountLoginCommand,
  beginAgentAccountLogin,
  ensureBrowserShim,
  type AgentAccountLoginHandle,
  type SpawnLike,
} from "./login.js";
import type { AgentAccountLogin } from "./runtime.js";
import { shareAndMergeUsage } from "./usage-sharing.js";
import { readAgentAccountPlanUsage, type PlanUsageRead } from "../plan-usage/index.js";
import { promoteCodexLogin, promoteClaudeLogin, removeTemporaryClaudeLogin } from "./promotion.js";
import {
  refreshHostModelCatalog,
  refreshHostModelCatalogAfterSignIn,
  resetHostModelCatalogSeedCooldown,
} from "../host-model-catalog/index.js";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("agent-accounts");

/**
 * Added Claude and Codex logins: registry, switching, sign-in and per-account
 * usage. See docs/architecture/agent-accounts.md.
 */

const HOST_ACCOUNT_LABEL = "Host login";
const USAGE_TTL_MS = 120_000;
const USAGE_ERROR_TTL_MS = 10_000;

/** Tell every view of this machine's accounts to re-read them (`AGENT_ACCOUNTS_CHANGED_EVENT`). */
function announceAccountsChanged(context: CommandContext, platform: AgentAccountPlatform): void {
  context.emit(agentAccountsChangedEvent, { platform });
}

function accountsRoot(context: CommandContext): string {
  return context.storage.agentAccounts.agentAccountsDirectory();
}

function homeFor(context: CommandContext, platform: AgentAccountPlatform, id: string): string {
  return agentAccountHome(accountsRoot(context), platform, id);
}

/**
 * Whether this runtime may read the host login for a platform. An agent-test
 * profile only reads what the harness granted; added accounts are
 * Orkestrator's own and need no grant.
 */
function hostLoginAllowed(context: CommandContext, platform: AgentAccountPlatform): boolean {
  return (
    context.runtimeFlavor !== "agent-test" || context.credentialSources?.has(platform) === true
  );
}

async function readClaudeCredentialsFor(
  context: CommandContext,
  home: string | undefined,
): Promise<string | undefined> {
  if (home) return readAddedClaudeCredentials(home);
  return hostLoginAllowed(context, "claude") ? readRuntimeHostClaudeCredentials() : undefined;
}

async function readCodexAuthFor(
  context: CommandContext,
  home: string | undefined,
): Promise<string | undefined> {
  if (home) return readCodexAuthFile(home);
  return hostLoginAllowed(context, "codex") ? readCodexAuthFile(runtimeHostCodexHome()) : undefined;
}

async function readLoginState(
  context: CommandContext,
  platform: AgentAccountPlatform,
  home: string | undefined,
): Promise<AgentAccountLoginState> {
  if (platform === "claude") {
    const claudeJson =
      home || hostLoginAllowed(context, "claude")
        ? await readClaudeAccountJson(home ? path.join(home, ".claude.json") : hostClaudeJsonPath())
        : undefined;
    return claudeAccountLoginState(await readClaudeCredentialsFor(context, home), claudeJson);
  }
  return codexAccountLoginState(await readCodexAuthFor(context, home));
}

/**
 * When an account was last signed in or renewed, as its login says: Claude's
 * token expiry, Codex's last refresh. A login that says neither, such as a Codex
 * API key, is told from its successor by a digest. Never a token. `null` without
 * a login.
 */
export async function readAgentLoginStamp(
  context: CommandContext,
  platform: AgentAccountPlatform,
  accountId: string | undefined,
): Promise<string | number | null> {
  const home = accountId ? homeFor(context, platform, accountId) : undefined;
  const raw =
    platform === "claude"
      ? await readClaudeCredentialsFor(context, home)
      : await readCodexAuthFor(context, home);
  let login: { claudeAiOauth?: { expiresAt?: unknown }; last_refresh?: unknown } | null;
  try {
    login = JSON.parse(raw ?? "null") as typeof login;
  } catch {
    return null;
  }
  const stamp = platform === "claude" ? login?.claudeAiOauth?.expiresAt : login?.last_refresh;
  if (typeof stamp === "number" || typeof stamp === "string") return stamp;
  const own = platform === "claude" ? login?.claudeAiOauth : login;
  return own ? createHash("sha256").update(JSON.stringify(own)).digest("hex").slice(0, 32) : null;
}

function usageIdentityOf(
  platform: AgentAccountPlatform,
  state: AgentAccountLoginState,
): UsageIdentity | undefined {
  return normalizeUsageIdentity(platform, state.identity.email, state.organizationId);
}

/**
 * The login identity a usage reading of one of this machine's accounts belongs
 * to across machines, or `undefined` when it cannot be matched (no email).
 */
async function agentAccountUsageIdentity(
  context: CommandContext,
  platform: AgentAccountPlatform,
  stored: StoredAgentAccount | undefined,
): Promise<UsageIdentity | undefined> {
  const home = stored ? homeFor(context, platform, stored.id) : undefined;
  return usageIdentityOf(platform, await readLoginState(context, platform, home));
}

/**
 * Every signed-in login on this machine that can be matched on another, once
 * each: what `collect_shared_usage_readings` reports and what
 * `apply_shared_usage_readings` keeps readings for.
 */
export async function listAgentAccountUsageIdentities(
  context: CommandContext,
): Promise<UsageIdentity[]> {
  const store = await context.storage.agentAccounts.loadAgentAccounts();
  const rows = AGENT_ACCOUNT_PLATFORMS.flatMap((platform) => [
    { platform, stored: undefined as StoredAgentAccount | undefined },
    ...store.accounts
      .filter((account) => account.platform === platform)
      .map((stored) => ({ platform, stored })),
  ]);
  const states = await Promise.all(
    rows.map(async ({ platform, stored }) => ({
      platform,
      state: await readLoginState(
        context,
        platform,
        stored ? homeFor(context, platform, stored.id) : undefined,
      ),
    })),
  );
  const seen = new Set<string>();
  const identities: UsageIdentity[] = [];
  for (const { platform, state } of states) {
    const identity = state.signedIn ? usageIdentityOf(platform, state) : undefined;
    if (!identity) continue;
    const key = usageIdentityKey(identity);
    if (seen.has(key)) continue;
    seen.add(key);
    identities.push(identity);
  }
  return identities;
}

export async function listAgentAccounts(context: CommandContext): Promise<AgentAccountsSnapshot> {
  const store = await context.storage.agentAccounts.loadAgentAccounts();
  const rows = AGENT_ACCOUNT_PLATFORMS.flatMap((platform) => [
    { platform, stored: undefined as StoredAgentAccount | undefined },
    ...store.accounts
      .filter((account) => account.platform === platform)
      .map((stored) => ({ platform, stored })),
  ]);
  const accounts = await Promise.all(
    rows.map(async ({ platform, stored }): Promise<AgentAccountSummary> => {
      const home = stored ? homeFor(context, platform, stored.id) : undefined;
      const [state, privateEntries] = await Promise.all([
        readLoginState(context, platform, home),
        home ? privateSharedEntries(platform, home) : Promise.resolve([]),
      ]);
      const id = stored?.id ?? DEFAULT_AGENT_ACCOUNT_ID;
      return {
        id,
        platform,
        label: stored?.label ?? HOST_ACCOUNT_LABEL,
        isDefault: !stored,
        isActive: (store.active[platform] ?? DEFAULT_AGENT_ACCOUNT_ID) === id,
        signedIn: state.signedIn,
        // What the login says now wins over what was recorded when it was added.
        identity: { ...stored?.identity, ...state.identity },
        ...(stored ? { createdAt: stored.createdAt } : {}),
        ...(privateEntries.length > 0 ? { privateEntries } : {}),
      };
    }),
  );
  const settings = await autoSwitchSettings(context);
  return {
    accounts,
    active: {
      claude: store.active.claude ?? DEFAULT_AGENT_ACCOUNT_ID,
      codex: store.active.codex ?? DEFAULT_AGENT_ACCOUNT_ID,
    },
    autoSwitch: Object.fromEntries(
      AGENT_ACCOUNT_PLATFORMS.map((platform) => [
        platform,
        autoSwitchState(platform, settings, store, accounts),
      ]),
    ) as AgentAccountAutoSwitchStates,
  };
}

/** The ticks this machine follows: its command node's, or its own without one. */
export async function autoSwitchSettings(
  context: CommandContext,
): Promise<AgentAccountAutoSwitchSettings> {
  const { global } = await context.storage.loadConfig();
  return normalizeAgentAccountAutoSwitchSettings(global.agentAccountAutoSwitch);
}

function autoSwitchState(
  platform: AgentAccountPlatform,
  settings: AgentAccountAutoSwitchSettings,
  store: AgentAccountStore,
  accounts: readonly AgentAccountSummary[],
): AgentAccountAutoSwitchState {
  const ticks = settings[platform];
  const stored = store.autoSwitch?.[platform];
  return {
    mode: !ticks?.enabled ? "off" : stored?.pin ? "pinned" : "automatic",
    // Kept while off too: ticking it again on this machine still has to end it.
    ...(stored?.pin
      ? { pinnedAccountId: stored.pin.accountId, pinnedAt: stored.pin.pinnedAt }
      : {}),
    includedAccountIds: accounts
      .filter(
        (account) =>
          account.platform === platform &&
          isAutoSwitchAccountIncluded(
            account.identity,
            ticks,
            stored?.includedAccountIds?.includes(account.id) === true,
          ),
      )
      .map((account) => account.id),
    ...(stored?.lastSwitch ? { lastSwitch: stored.lastSwitch } : {}),
    ...(stored?.lastKept ? { lastKept: stored.lastKept } : {}),
  };
}

function assertKnownAccountId(accountId: string): void {
  if (accountId !== DEFAULT_AGENT_ACCOUNT_ID && !isStoredAgentAccountId(accountId)) {
    throw new Error("Unknown agent account");
  }
}

type AutomaticSwitch = {
  expectedActive: string;
  reason: AutoSwitchReason;
  expectedIdentity?: string;
};

/**
 * Make an account the one new launches use. Running bridges are not touched:
 * each moves over on its next use once idle (see `localBridgeIsOnActiveAccount`).
 *
 * This is every manual switch (Settings, the agent panel, a coordinator), so
 * while automatic switching is on it pins the account in the same write and
 * automatic switching stays off here until the user ticks it again.
 */
export async function setActiveAgentAccount(
  context: CommandContext,
  platform: AgentAccountPlatform,
  accountId: string,
): Promise<AgentAccountsSnapshot> {
  assertKnownAccountId(accountId);
  const ticked = (await autoSwitchSettings(context))[platform]?.enabled === true;
  const changed = await switchActiveAccount(context, platform, accountId, { pin: ticked });
  if (changed) announceAccountsChanged(context, platform);
  return listAgentAccounts(context);
}

/**
 * Automatic switching's own switch. It never pins. It gives way, returning
 * false, when a manual switch got in first: a pin or another active account.
 */
export async function applyAutomaticAccountSwitch(
  context: CommandContext,
  platform: AgentAccountPlatform,
  accountId: string,
  automatic: AutomaticSwitch,
): Promise<boolean> {
  assertKnownAccountId(accountId);
  const changed = await switchActiveAccount(context, platform, accountId, { automatic });
  if (changed) announceAccountsChanged(context, platform);
  return changed;
}

function withoutLastKept(store: AgentAccountStore, platform: AgentAccountPlatform) {
  const machine = store.autoSwitch?.[platform];
  if (!machine?.lastKept) return store;
  const { lastKept: _kept, ...rest } = machine;
  return { ...store, autoSwitch: { ...store.autoSwitch, [platform]: rest } };
}

async function switchActiveAccount(
  context: CommandContext,
  platform: AgentAccountPlatform,
  accountId: string,
  options: { pin?: boolean; automatic?: AutomaticSwitch },
): Promise<boolean> {
  const accounts = context.runtime.accounts;
  return accounts.withMutation(async () => {
    if (options.automatic) {
      const latest = await listAgentAccounts(context);
      const target = latest.accounts.find(
        (entry) => entry.platform === platform && entry.id === accountId,
      );
      if (
        latest.autoSwitch?.[platform]?.mode !== "automatic" ||
        !latest.autoSwitch[platform]?.includedAccountIds.includes(accountId) ||
        !target?.signedIn ||
        (options.automatic.expectedIdentity !== undefined &&
          JSON.stringify(target.identity) !== options.automatic.expectedIdentity)
      )
        return false;
    }
    const outgoing = accounts.planUsage.cache.lastOk(platform);
    const nowIso = new Date().toISOString();
    let pinned = false;
    let gaveWay = false;
    const previous = await context.storage.agentAccounts.mutateAgentAccounts<string | undefined>(
      (store) => {
        const current = store.active[platform] ?? DEFAULT_AGENT_ACCOUNT_ID;
        const { automatic } = options;
        if (
          automatic &&
          (current !== automatic.expectedActive || store.autoSwitch?.[platform]?.pin)
        ) {
          gaveWay = true;
          return { store, result: undefined };
        }
        const machine = store.autoSwitch?.[platform];
        const autoSwitch =
          options.pin || (!automatic && machine?.pin)
            ? { ...machine, pin: { accountId, pinnedAt: nowIso } }
            : automatic
              ? {
                  ...machine,
                  lastSwitch: {
                    fromAccountId: current,
                    toAccountId: accountId,
                    reason: automatic.reason,
                    at: nowIso,
                  },
                }
              : machine;
        const withAutoSwitch: AgentAccountStore = autoSwitch
          ? { ...store, autoSwitch: { ...store.autoSwitch, [platform]: autoSwitch } }
          : store;
        if (current === accountId) {
          // Picking the account already in use is still the user's choice.
          pinned = options.pin === true && machine?.pin?.accountId !== accountId;
          return {
            store: !automatic ? withoutLastKept(withAutoSwitch, platform) : store,
            result: undefined,
          };
        }
        // Whatever kept the machine on the old account no longer describes it.
        const moved = withoutLastKept(withAutoSwitch, platform);
        const active = { ...store.active };
        if (accountId === DEFAULT_AGENT_ACCOUNT_ID) {
          delete active[platform];
        } else {
          if (!store.accounts.some((a) => a.id === accountId && a.platform === platform)) {
            throw new Error("Unknown agent account");
          }
          active[platform] = accountId;
        }
        return { store: { ...moved, active }, result: current };
      },
    );
    if (!options.automatic || previous !== undefined) accounts.selectionRevision++;
    if (pinned) return true;
    if (gaveWay) return false;
    // Readers take this same lock before selecting an account and before
    // publishing a result. No reader can observe a half-completed switch.
    bumpUsageGeneration(context, platform);
    // A container bridge's next read goes through the start, which
    // reconciles the account, rather than reusing the last check.
    if (previous !== undefined)
      context.runtime.localServers.containerConnections.forgetAgent(platform);
    accounts.readPlanUsage.invalidate(platform);
    accounts.planUsage.setActiveAccount(platform, accountId);
    accounts.forgetUsage(usageKey(context, platform, accountId));
    if (previous) accounts.forgetUsage(usageKey(context, platform, previous));
    if (previous && outgoing) {
      await accounts.lastUsage.remember(accountsRoot(context), platform, previous, outgoing);
    }
    if (previous !== undefined) {
      refreshHostModelCatalogAfterSignIn(context, platform, refreshHostModelCatalog);
    }
    return previous !== undefined;
  });
}

/**
 * Change this machine's own copy of the ticks. A machine with a command node
 * refuses, because its copy stays overridden: a client sends them to the command
 * node. An account with no email has its tick here and nowhere else. A pin is not
 * touched: the tick is shared and a pin belongs to one machine, so ticking it again
 * also calls `resumeAgentAccountAutoSwitch` on the machine that shows the pin.
 */
export async function setAgentAccountAutoSwitch(
  context: CommandContext,
  platform: AgentAccountPlatform,
  change: { enabled?: boolean; email?: string; accountId?: string; included?: boolean },
): Promise<AgentAccountsSnapshot> {
  await context.runtime.accounts.withMutation(async () => {
    context.runtime.accounts.selectionRevision++;
    if (change.enabled !== undefined || change.email !== undefined) {
      await context.storage.updateAgentAccountAutoSwitchSettings((current) =>
        withAutoSwitchTicks(normalizeAgentAccountAutoSwitchSettings(current), platform, change),
      );
    }
    if (change.accountId !== undefined && change.included !== undefined) {
      const { accountId, included } = change;
      await mutateMachineAutoSwitch(context, platform, (machine) => {
        const ids = new Set(machine.includedAccountIds ?? []);
        if (included) ids.add(accountId);
        else ids.delete(accountId);
        if (ids.size) machine.includedAccountIds = [...ids];
        else delete machine.includedAccountIds;
      });
    }
  });
  announceAccountsChanged(context, platform);
  return listAgentAccounts(context);
}

/** Capture the selection fence with the account view, before any provider reads. */
export function snapshotAgentAccountsForAutoSwitch(
  context: CommandContext,
): Promise<AutoSwitchSnapshot> {
  return context.runtime.accounts.withMutation(async () => ({
    ...(await listAgentAccounts(context)),
    selectionRevision: context.runtime.accounts.selectionRevision,
  }));
}

/**
 * A limit stopped work and automatic switching found no account with room.
 * Kept until the active account next changes, so Settings can say why.
 */
export async function recordAgentAccountAutoSwitchKept(
  context: CommandContext,
  platform: AgentAccountPlatform,
  kept: AgentAccountAutoSwitchLastKept,
  expected: AutoSwitchSnapshot,
): Promise<void> {
  const changed = await context.runtime.accounts.withMutation(async () => {
    if (
      expected.selectionRevision !== undefined &&
      expected.selectionRevision !== context.runtime.accounts.selectionRevision
    )
      return false;
    const latest = await listAgentAccounts(context);
    const activeId = expected.active[platform];
    const signature = (snapshot: AgentAccountsSnapshot) =>
      JSON.stringify({
        active: snapshot.active[platform],
        accounts: snapshot.accounts
          .filter((account) => account.platform === platform)
          .map(({ id, identity }) => ({ id, identity })),
        state: snapshot.autoSwitch?.[platform],
      });
    if (
      latest.autoSwitch?.[platform]?.mode !== "automatic" ||
      signature(latest) !== signature(expected)
    )
      return false;
    return context.storage.agentAccounts.mutateAgentAccounts((store) => {
      const machine = store.autoSwitch?.[platform];
      if ((store.active[platform] ?? DEFAULT_AGENT_ACCOUNT_ID) !== activeId || machine?.pin) {
        return { store, result: false };
      }
      return {
        store: {
          ...store,
          autoSwitch: { ...store.autoSwitch, [platform]: { ...machine, lastKept: kept } },
        },
        result: true,
      };
    });
  });
  if (changed) announceAccountsChanged(context, platform);
}

/** The tick came back: end this machine's pin, leaving its own ticks alone. */
export async function resumeAgentAccountAutoSwitch(
  context: CommandContext,
  platform: AgentAccountPlatform,
): Promise<AgentAccountsSnapshot> {
  await context.runtime.accounts.withMutation(async () => {
    context.runtime.accounts.selectionRevision++;
    await mutateMachineAutoSwitch(context, platform, (machine) => {
      delete machine.pin;
    });
  });
  announceAccountsChanged(context, platform);
  return listAgentAccounts(context);
}

async function mutateMachineAutoSwitch(
  context: CommandContext,
  platform: AgentAccountPlatform,
  change: (machine: StoredAgentAccountAutoSwitch) => void,
): Promise<void> {
  await context.storage.agentAccounts.mutateAgentAccounts((store) => {
    const machine = { ...store.autoSwitch?.[platform] };
    change(machine);
    const autoSwitch = { ...store.autoSwitch };
    if (Object.keys(machine).length) autoSwitch[platform] = machine;
    else delete autoSwitch[platform];
    const { autoSwitch: _previous, ...rest } = store;
    return {
      store: Object.keys(autoSwitch).length ? { ...rest, autoSwitch } : rest,
      result: undefined,
    };
  });
}

export async function renameAgentAccount(
  context: CommandContext,
  platform: AgentAccountPlatform,
  accountId: string,
  label: string,
): Promise<AgentAccountsSnapshot> {
  const trimmed = label.trim();
  if (!trimmed || trimmed.length > MAX_AGENT_ACCOUNT_LABEL_LENGTH) {
    throw new Error(`Account names must be 1–${MAX_AGENT_ACCOUNT_LABEL_LENGTH} characters`);
  }
  if (!isStoredAgentAccountId(accountId)) throw new Error("The host login cannot be renamed");
  await context.storage.agentAccounts.mutateAgentAccounts((store) => {
    const index = store.accounts.findIndex((a) => a.id === accountId && a.platform === platform);
    if (index < 0) throw new Error("Unknown agent account");
    const accounts = [...store.accounts];
    accounts[index] = { ...accounts[index]!, label: trimmed };
    return { store: { ...store, accounts }, result: undefined };
  });
  announceAccountsChanged(context, platform);
  return listAgentAccounts(context);
}

/**
 * Delete an account directory and, for Claude on macOS, its Keychain entry.
 * The directory holds links into the host directory; removing a link never
 * touches its target.
 */
async function deleteAccountDirectory(
  context: CommandContext,
  platform: AgentAccountPlatform,
  accountId: string,
): Promise<void> {
  if (!isStoredAgentAccountId(accountId)) return;
  const home = homeFor(context, platform, accountId);
  const platformRoot = path.join(path.resolve(accountsRoot(context)), platform);
  if (path.dirname(home) !== platformRoot) return;
  await fs.rm(home, { recursive: true, force: true });
  if (platform === "claude" && process.platform === "darwin") {
    await runCommand("security", ["delete-generic-password", "-s", claudeKeychainService(home)], {
      timeoutMs: 10_000,
    }).catch(() => undefined);
  }
}

export async function removeAgentAccount(
  context: CommandContext,
  platform: AgentAccountPlatform,
  accountId: string,
): Promise<AgentAccountsSnapshot> {
  if (!isStoredAgentAccountId(accountId)) throw new Error("The host login cannot be removed");
  if (isAgentAccountInUseByLocalBridge(context, platform, accountId)) {
    throw new Error("An agent is still running on this account. Try again once it is idle.");
  }
  return context.runtime.accounts.withMutation(async () => {
    if (context.runtime.accounts.isRenewingLogin(`${platform}:${accountId}`)) {
      throw new Error(
        "Orkestrator is renewing this account's sign-in to read its usage. Try again in a minute.",
      );
    }
    if (context.runtime.terminals.isAccountHomeInUse(homeFor(context, platform, accountId))) {
      throw new Error(
        "A terminal is still running on this account. Close it before removing the account.",
      );
    }
    const store = await context.storage.agentAccounts.loadAgentAccounts();
    if (store.active[platform] === accountId)
      throw new Error("Switch to another account before removing this one.");
    if (
      !store.accounts.some((account) => account.id === accountId && account.platform === platform)
    )
      throw new Error("Unknown agent account");
    await deleteAccountDirectory(context, platform, accountId);
    await context.storage.agentAccounts.mutateAgentAccounts((store) => {
      if (store.active[platform] === accountId) {
        throw new Error("Switch to another account before removing this one.");
      }
      const accounts = store.accounts.filter(
        (a) => !(a.id === accountId && a.platform === platform),
      );
      if (accounts.length === store.accounts.length) throw new Error("Unknown agent account");
      return { store: { ...store, accounts }, result: undefined };
    });
    bumpUsageGeneration(context, platform);
    context.runtime.accounts.forgetUsage(usageKey(context, platform, accountId));
    await context.runtime.accounts.lastUsage.forget(accountsRoot(context), platform, accountId);
    announceAccountsChanged(context, platform);
    return listAgentAccounts(context);
  });
}

// ---------------------------------------------------------------------------
// Sign-in

function loginProgress(context: CommandContext): AgentAccountLoginProgress {
  const entry = context.runtime.accounts.activeLogin();
  if (!entry) return { state: "idle" };
  return {
    state: entry.state,
    operationId: entry.operationId,
    ...(entry.completedAt ? { completedAt: entry.completedAt } : {}),
    accountId: entry.accountId,
    platform: entry.platform,
    mode: entry.mode,

    ...(entry.state === "pending" && entry.handle
      ? {
          url: entry.handle.url,
          needsCode: entry.handle.needsCode,
          ...(entry.handle.userCode ? { userCode: entry.handle.userCode } : {}),
          ...(entry.codeSubmitted ? { codeSubmitted: true } : {}),
        }
      : {}),
    ...(entry.error ? { error: entry.error } : {}),
  };
}

export function agentAccountLoginProgress(context: CommandContext): AgentAccountLoginProgress {
  return loginProgress(context);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Remove the private directory created by an unsuccessful sign-in. Renewals
 * write into a temporary directory and never remove the existing account.
 */
async function discardNewAccount(context: CommandContext, entry: AgentAccountLogin): Promise<void> {
  if (entry.mode === "reauthenticate") {
    if (entry.temporaryHome) {
      if (entry.platform === "claude") await removeTemporaryClaudeLogin(entry.temporaryHome);
      else await fs.rm(entry.temporaryHome, { recursive: true, force: true });
    }
    return;
  }
  await deleteAccountDirectory(context, entry.platform, entry.accountId);
}

/** Publish a rejected sign-in only after cleanup and its final error have settled. */
async function failLogin(
  context: CommandContext,
  entry: AgentAccountLogin,
  error: unknown,
): Promise<string> {
  let message = errorMessage(error);
  try {
    await discardNewAccount(context, entry);
  } catch {
    message = `${message} Account cleanup failed; retry removing the account directory.`;
  }
  entry.error = message;
  entry.state = "failed";
  entry.completedAt = new Date().toISOString();
  return message;
}

/** Private directory the CLI writes into, including a temporary home for renewals. */
function loginHome(context: CommandContext, entry: AgentAccountLogin): string | undefined {
  if (entry.temporaryHome) return entry.temporaryHome;
  return entry.accountId === DEFAULT_AGENT_ACCOUNT_ID
    ? undefined
    : homeFor(context, entry.platform, entry.accountId);
}

/**
 * A renewed login: keep the account, refresh what is derived from it, and make
 * every running agent that may hold the previous login pick up the new one.
 */
async function finishReauthentication(
  context: CommandContext,
  entry: AgentAccountLogin,
): Promise<void> {
  const { platform, accountId } = entry;
  await context.runtime.accounts.withMutation(async () => {
    if (entry.cancelled) throw new Error("The sign-in was cancelled");
    const state = await readLoginState(context, platform, entry.temporaryHome);
    if (!state.signedIn) throw new Error("The sign-in finished but no login was saved.");
    if (!state.identityKey) throw new Error("The sign-in finished without an account identity.");
    const added = accountId !== DEFAULT_AGENT_ACCOUNT_ID;
    const host = added ? await readLoginState(context, platform, undefined) : undefined;
    const previousIdentity = await readLoginState(
      context,
      platform,
      added ? homeFor(context, platform, accountId) : undefined,
    );
    const destination = added
      ? homeFor(context, platform, accountId)
      : platform === "codex"
        ? runtimeHostCodexHome()
        : hostClaudeConfigDir();
    const commit = async (promote: () => Promise<void>) => {
      await context.storage.agentAccounts.mutateAgentAccounts(async (store) => {
        if (entry.cancelled) throw new Error("The sign-in was cancelled");
        if (host?.identityKey === state.identityKey) {
          throw new Error("That is the host login, which is already listed.");
        }
        const duplicate = store.accounts.find(
          (a) =>
            a.platform === platform && a.id !== accountId && a.identityKey === state.identityKey,
        );
        if (duplicate) throw new Error(`That login is already added as “${duplicate.label}”.`);
        const index = store.accounts.findIndex(
          (a) => a.id === accountId && a.platform === platform,
        );
        if (added && index < 0) throw new Error("Unknown agent account");
        const accounts = [...store.accounts];
        if (added) {
          const previous = accounts[index]!;
          accounts[index] = {
            ...previous,
            ...(state.identity.email && previous.label === previous.identity?.email
              ? { label: state.identity.email.slice(0, MAX_AGENT_ACCOUNT_LABEL_LENGTH) }
              : {}),
            identityKey: state.identityKey,
            identity: state.identity,
          };
        }
        entry.committing = true;
        await promote();
        return {
          store: {
            ...store,
            accounts,
            loginGeneration: { ...store.loginGeneration, [platform]: entry.operationId },
          },
          result: undefined,
        };
      });
    };
    // Under the home's lock: a background refresh that read the previous login
    // must finish first, or its rotated copy would overwrite the new one.
    if (platform === "codex")
      await context.runtime.accounts.withCodexHome(destination, () =>
        promoteCodexLogin(entry.temporaryHome!, destination, commit),
      );
    else
      await promoteClaudeLogin(
        entry.temporaryHome!,
        destination,
        added ? path.join(destination, ".claude.json") : hostClaudeJsonPath(),
        added,
        commit,
      );
    bumpUsageGeneration(context, platform);
    context.runtime.accounts.forgetUsage(usageKey(context, platform, accountId));
    context.runtime.accounts.readPlanUsage.invalidate(platform);
    // A local slot can be renewed as a different provider identity. Its old
    // quota must not survive that replacement, including across a restart.
    if (previousIdentity.identityKey !== state.identityKey) {
      await context.runtime.accounts.lastUsage.forget(accountsRoot(context), platform, accountId);
    }
    await discardNewAccount(context, entry).catch(() => log.warn("login-cleanup.failed"));
  });
  markLocalBridgesForLoginRefresh(context, platform);
  if (platform === "claude")
    await markContainersForClaudeLoginRefresh(context, true).catch(() =>
      log.warn("login-refresh.deferred"),
    );
}

async function finishLogin(context: CommandContext, entry: AgentAccountLogin): Promise<void> {
  const { platform, accountId } = entry;
  try {
    if (entry.cancelled) throw new Error("The sign-in was cancelled");
    if (entry.mode === "reauthenticate") {
      await finishReauthentication(context, entry);
      const store = await context.storage.agentAccounts.loadAgentAccounts();
      entry.state = "succeeded";
      entry.completedAt = new Date().toISOString();
      if ((store.active[platform] ?? DEFAULT_AGENT_ACCOUNT_ID) === accountId) {
        // Another login may offer other models, and a first-run user has no
        // list yet: fetch it now rather than when a picker is next opened.
        refreshHostModelCatalogAfterSignIn(context, platform, refreshHostModelCatalog);
        // Held prompts use the active login. Renewing an inactive slot must
        // not consume them while the active login may still be signed out.
        if (platform === "claude") context.nativeAgents?.signInResends.resendAll();
      } else {
        resetHostModelCatalogSeedCooldown(context, platform);
      }
      announceAccountsChanged(context, platform);
      return;
    }
    const state = await readLoginState(context, platform, homeFor(context, platform, accountId));
    if (!state.signedIn) throw new Error("The sign-in finished but no login was saved.");
    if (!state.identityKey)
      throw new Error("The sign-in finished without an account identity. Try signing in again.");
    const host = await readLoginState(context, platform, undefined);
    await context.storage.agentAccounts.mutateAgentAccounts((store) => {
      const siblings = store.accounts.filter((a) => a.platform === platform);
      if (state.identityKey) {
        if (host.identityKey === state.identityKey) {
          throw new Error("That is the host login, which is already listed.");
        }
        const duplicate = siblings.find((a) => a.identityKey === state.identityKey);
        if (duplicate) throw new Error(`That login is already added as “${duplicate.label}”.`);
      }
      if (siblings.length >= MAX_AGENT_ACCOUNTS_PER_PLATFORM) {
        throw new Error("No more accounts can be added for this platform.");
      }
      const label =
        state.identity.email ?? `${AGENT_PLATFORM_LABELS[platform]} account ${siblings.length + 1}`;
      const account: StoredAgentAccount = {
        id: accountId,
        platform,
        label: label.slice(0, MAX_AGENT_ACCOUNT_LABEL_LENGTH),
        createdAt: new Date().toISOString(),
        ...(state.identityKey ? { identityKey: state.identityKey } : {}),
        ...(Object.keys(state.identity).length > 0 ? { identity: state.identity } : {}),
      };
      return { store: { ...store, accounts: [...store.accounts, account] }, result: undefined };
    });
    entry.state = "succeeded";
    entry.completedAt = new Date().toISOString();
    announceAccountsChanged(context, platform);
  } catch (error) {
    await failLogin(context, entry, error);
  }
}

/**
 * Start a sign-in.
 *
 * By default it adds an account. With `reauthenticate` it signs an existing
 * account in again — the host login or an added account — so an agent whose
 * login has lapsed can be repaired without leaving the app. That is the
 * platform's active account unless `accountId` names another one (the settings
 * pane's "Sign in" on a signed-out account), which stays inactive.
 */
export async function startAgentAccountLogin(
  context: CommandContext,
  platform: AgentAccountPlatform,
  options: {
    spawnImpl?: SpawnLike;
    executable?: string;
    reauthenticate?: boolean;
    /** With `reauthenticate`, the account to sign in again instead of the active one. */
    accountId?: string;
  } = {},
): Promise<AgentAccountLoginProgress> {
  const mode = options.reauthenticate ? "reauthenticate" : "add";
  if (options.accountId !== undefined && mode !== "reauthenticate") {
    throw new Error("Only a sign-in again can name an account.");
  }
  if (context.runtime.accounts.hostLogins.progress(platform).state === "pending")
    throw new Error("Wait for sign-out to finish first.");
  const activeLogin = context.runtime.accounts.activeLogin();
  if (activeLogin?.state === "pending") {
    const targetId =
      mode === "reauthenticate"
        ? (options.accountId ??
          (await context.storage.agentAccounts.loadAgentAccounts()).active[platform] ??
          DEFAULT_AGENT_ACCOUNT_ID)
        : undefined;
    // The slot may have changed or settled while resolving an implicit target.
    if (context.runtime.accounts.activeLogin() !== activeLogin || activeLogin.state !== "pending") {
      return startAgentAccountLogin(context, platform, options);
    }
    if (
      activeLogin.platform === platform &&
      activeLogin.mode === mode &&
      (mode === "add" || activeLogin.accountId === targetId)
    ) {
      return loginProgress(context);
    }
    throw new Error("Finish or cancel the other sign-in first.");
  }
  const entry: AgentAccountLogin = {
    operationId: randomUUID(),
    platform,
    mode,
    accountId: mode === "add" ? randomUUID() : (options.accountId ?? DEFAULT_AGENT_ACCOUNT_ID),
    state: "pending",
  };
  context.runtime.accounts.claimLogin(entry);
  try {
    const store = await context.storage.agentAccounts.loadAgentAccounts();
    if (mode === "reauthenticate") {
      if (options.accountId === undefined) {
        entry.accountId = store.active[platform] ?? DEFAULT_AGENT_ACCOUNT_ID;
      } else if (
        options.accountId === DEFAULT_AGENT_ACCOUNT_ID ||
        store.accounts.some((a) => a.platform === platform && a.id === options.accountId)
      ) {
        entry.accountId = options.accountId;
      } else {
        throw new Error("Unknown agent account");
      }
      // An agent-test profile only reads the host login its harness granted;
      // it must not write one.
      if (entry.accountId === DEFAULT_AGENT_ACCOUNT_ID && context.runtimeFlavor === "agent-test") {
        throw new Error("The host login cannot be signed in again from this profile.");
      }
    } else if (
      store.accounts.filter((a) => a.platform === platform).length >=
      MAX_AGENT_ACCOUNTS_PER_PLATFORM
    ) {
      throw new Error("No more accounts can be added for this platform.");
    }
  } catch (error) {
    entry.state = "failed";
    entry.completedAt = new Date().toISOString();
    entry.error = errorMessage(error);
    throw error;
  }
  if (mode === "reauthenticate") {
    entry.temporaryHome = path.join(accountsRoot(context), ".reauth", entry.operationId);
  }
  const home = loginHome(context, entry);
  let handle: AgentAccountLoginHandle;
  try {
    if (entry.temporaryHome) await fs.mkdir(entry.temporaryHome, { recursive: true, mode: 0o700 });
    else if (home) await prepareAgentAccountHome(platform, home);
    const shim = await ensureBrowserShim(path.join(accountsRoot(context), ".login-shim"));
    const command = agentAccountLoginCommand({
      platform,
      executable:
        options.executable ??
        (platform === "claude" ? resolveClaudeBinary(context) : resolveCodexBinary(context)),
      ...(home ? { accountHome: home } : {}),
      browserShimDirectory: shim,
    });
    handle = await beginAgentAccountLogin(platform, command, { spawnImpl: options.spawnImpl });
  } catch (error) {
    const message = await failLogin(
      context,
      entry,
      entry.cancelled ? "The sign-in was cancelled" : error,
    );
    throw new Error(message);
  }
  if (entry.cancelled) {
    handle.cancel();
    try {
      await discardNewAccount(context, entry);
    } catch {
      entry.state = "failed";
      entry.completedAt = new Date().toISOString();
      entry.error = "The sign-in was cancelled; account cleanup failed.";
    }
    throw new Error("The sign-in was cancelled");
  }
  entry.handle = handle;
  void handle.completion
    .then(
      () => finishLogin(context, entry),
      async (error: unknown) => {
        await failLogin(context, entry, entry.cancelled ? "The sign-in was cancelled" : error);
      },
    )
    .catch((error: unknown) => {
      entry.state = "failed";
      entry.completedAt = new Date().toISOString();
      entry.error = errorMessage(error);
    });
  return loginProgress(context);
}

export function submitAgentAccountLoginCode(
  context: CommandContext,
  code: string,
): AgentAccountLoginProgress {
  const entry = context.runtime.accounts.activeLogin();
  if (entry?.state !== "pending" || !entry.handle?.needsCode) {
    throw new Error("No sign-in is waiting for a code.");
  }
  entry.handle.submitCode(code);
  entry.codeSubmitted = true;
  return loginProgress(context);
}

/** Cancel a pending sign-in, or dismiss a finished one. */
export function cancelAgentAccountLogin(
  context: CommandContext,
  operationId?: string,
): AgentAccountLoginProgress {
  const entry = context.runtime.accounts.activeLogin();
  if (operationId && entry?.operationId !== operationId) return loginProgress(context);
  if (entry?.committing && entry.state === "pending") return loginProgress(context);
  context.runtime.accounts.clearLogin();
  if (entry?.state === "pending") {
    entry.cancelled = true;
    entry.handle?.cancel();
  }
  return loginProgress(context);
}

// ---------------------------------------------------------------------------
// Usage

// Generation changes fence network work that outlives a switch, renewal or
// removal. The mutation lock also covers persistence so deletion cannot race
// a completed read's check-and-write.
function usageKey(context: CommandContext, platform: AgentAccountPlatform, id: string): string {
  return `${accountsRoot(context)}:${platform}:${id}`;
}

function usageGeneration(context: CommandContext, platform: AgentAccountPlatform): number {
  return context.runtime.accounts.usageGeneration(usageKey(context, platform, "generation"));
}

function bumpUsageGeneration(context: CommandContext, platform: AgentAccountPlatform): void {
  context.runtime.accounts.bumpUsageGeneration(usageKey(context, platform, "generation"));
}

/**
 * Plan usage for any listed account.
 *
 * The active account is served by the shared reader, the same snapshot the
 * platform's usage card and running sessions keep current. Any other account
 * is read from its own directory. Orkestrator never refreshes a token itself,
 * so an inactive Claude account's short-lived access token lapses until that
 * account is used again, or automatic switching has Claude Code renew it
 * (`renewAgentAccountLogin`). Until then, as after any failed read, the
 * account's last known usage is shown, marked stale.
 */
export async function readAgentAccountUsage(
  context: CommandContext,
  platform: AgentAccountPlatform,
  accountId: string,
  options: { force?: boolean; cacheOnly?: boolean; reader: PlanUsageRead; now?: () => number },
): Promise<PlanUsageSnapshot> {
  assertKnownAccountId(accountId);
  const accounts = context.runtime.accounts;
  const { store, generation, identity } = await accounts.withMutation(async () => {
    const store = await context.storage.agentAccounts.loadAgentAccounts();
    const stored = store.accounts.find((a) => a.id === accountId && a.platform === platform);
    return {
      store,
      generation: usageGeneration(context, platform),
      identity: await agentAccountUsageIdentity(context, platform, stored).catch(() => undefined),
    };
  });
  const now = options.now ?? Date.now;
  const root = accountsRoot(context);
  const publish = (snapshot: PlanUsageSnapshot, retryAfterMs?: number, cache = false) =>
    accounts.withMutation(async () => {
      if (usageGeneration(context, platform) !== generation) {
        throw new Error("The account changed while reading plan usage. Try again.");
      }
      const result = await accounts.lastUsage.withLastKnown(
        root,
        platform,
        accountId,
        snapshot,
        now(),
      );
      if (cache) {
        accounts.cacheUsage(usageKey(context, platform, accountId), {
          expiresAt:
            now() +
            (retryAfterMs ??
              (result.status === "ok" && !result.stale ? USAGE_TTL_MS : USAGE_ERROR_TTL_MS)),
          ...(retryAfterMs !== undefined ? { rateLimited: true } : {}),
          snapshot: result,
        });
      }
      // Identity and generation were captured together. Keep the generation
      // fence through shared publication, including every asynchronous write.
      return shareAndMergeUsage(context, identity, result, now());
    });
  const stored = store.accounts.find((a) => a.id === accountId && a.platform === platform);
  if (accountId !== DEFAULT_AGENT_ACCOUNT_ID && !stored) throw new Error("Unknown agent account");
  if (options.cacheOnly) {
    const active = (store.active[platform] ?? DEFAULT_AGENT_ACCOUNT_ID) === accountId;
    const cached = active
      ? (accounts.planUsage.cache.peek(platform) ?? accounts.planUsage.cache.lastOk(platform))
      : accounts.cachedUsage(usageKey(context, platform, accountId))?.snapshot;
    return publish(
      cached ?? {
        platform,
        status: "unavailable",
        windows: [],
        fetchedAt: new Date(now()).toISOString(),
        message: "Usage has not been read yet.",
      },
    );
  }
  if ((store.active[platform] ?? DEFAULT_AGENT_ACCOUNT_ID) === accountId) {
    const snapshot = await options.reader(context, platform, { force: options.force === true });
    return publish(snapshot);
  }

  const key = usageKey(context, platform, accountId);
  const cached = accounts.cachedUsage(key);
  // A forced refresh still waits out a 429: each retry spends the allowance.
  if (cached && cached.expiresAt > now() && (!options.force || cached.rateLimited)) {
    return publish(cached.snapshot);
  }

  const home = stored ? homeFor(context, platform, stored.id) : undefined;
  let snapshot: PlanUsageSnapshot;
  let retryAfterMs: number | undefined;
  if (platform === "claude") {
    const { global } = await context.storage.loadConfig();
    const credentials =
      home || global.useHostClaudeCredentials !== false
        ? await readClaudeCredentialsFor(context, home)
        : undefined;
    const token = getClaudeOAuthAccessToken(credentials, now());
    if (!token && claudeAccountLoginState(credentials, undefined, now()).signedIn) {
      snapshot = {
        platform,
        status: "unavailable",
        windows: [],
        message:
          "This account's sign-in is refreshed while it is in use. Switch to it to see current usage.",
        fetchedAt: new Date(now()).toISOString(),
      };
    } else {
      ({ snapshot, retryAfterMs } = await readAgentAccountPlanUsage(context, "claude", token, {
        now,
      }));
    }
  } else {
    ({ snapshot, retryAfterMs } = await readAgentAccountPlanUsage(
      context,
      "codex",
      await readCodexAuthFor(context, home),
      { now },
    ));
  }
  return publish(snapshot, retryAfterMs, true);
}

/** Active plan cards share exactly the same identity and publication fence as account rows. */
export async function readActiveAgentAccountUsage(
  context: CommandContext,
  platform: AgentAccountPlatform,
  options: { force?: boolean; cacheOnly?: boolean; reader: PlanUsageRead },
): Promise<PlanUsageSnapshot> {
  const store = await context.storage.agentAccounts.loadAgentAccounts();
  return readAgentAccountUsage(
    context,
    platform,
    store.active[platform] ?? DEFAULT_AGENT_ACCOUNT_ID,
    options,
  );
}

/**
 * Have Claude Code renew one account's lapsed sign-in, so its plan usage can be
 * read again. True when the account holds a live access token afterwards.
 *
 * An idle account's access token lapses within hours and nothing renews it, so
 * its reading only ages. Automatic switching ranks an account whose old
 * reading's reset has passed after every account with a known reset, so such an
 * account would never be chosen and never read again. `refresh` is
 * `refreshHostClaudeLogin`: Claude Code's own renewal under its own lock, with a
 * request that fails before any inference, so it spends no usage and Orkestrator
 * never handles the refresh token. Never in an agent-test profile, which must
 * not rotate the host logins it borrows. Codex tokens last days, so Codex is
 * left alone.
 */
export async function renewAgentAccountLogin(
  context: CommandContext,
  platform: AgentAccountPlatform,
  accountId: string,
  options: {
    refresh: (account: { accountId: string; home?: string }) => Promise<void>;
    now?: () => number;
    /** Tests only: stands in for the Keychain and credentials-file read. */
    readCredentials?: (home: string | undefined) => Promise<string | undefined>;
  },
): Promise<boolean> {
  if (platform !== "claude" || context.runtimeFlavor === "agent-test") return false;
  assertKnownAccountId(accountId);
  const now = options.now ?? Date.now;
  const readCredentials =
    options.readCredentials ??
    ((home: string | undefined) => readClaudeCredentialsFor(context, home));
  const accounts = context.runtime.accounts;
  const key = `${platform}:${accountId}`;
  const home = await accounts.withMutation(async () => {
    const store = await context.storage.agentAccounts.loadAgentAccounts();
    const stored = store.accounts.find((a) => a.id === accountId && a.platform === platform);
    if (accountId !== DEFAULT_AGENT_ACCOUNT_ID && !stored) return null;
    if (!stored && (await context.storage.loadConfig()).global.useHostClaudeCredentials === false) {
      return null;
    }
    if (accounts.isRenewingLogin(key)) return null;
    accounts.beginLoginRenewal(key);
    return { home: stored ? homeFor(context, platform, stored.id) : undefined };
  });
  if (!home) return false;
  try {
    const before = await readCredentials(home.home);
    if (getClaudeOAuthAccessToken(before, now())) return true;
    // Signed out: there is nothing to renew, and `claude` would only fail.
    if (!claudeAccountLoginState(before, undefined, now()).signedIn) return false;
    try {
      await options.refresh({ accountId, ...(home.home ? { home: home.home } : {}) });
    } catch {
      // CLI output may contain credentials; only fixed diagnostics escape.
      log.warn("login-renewal.failed", { platform });
      return false;
    }
    const renewed = getClaudeOAuthAccessToken(await readCredentials(home.home), now());
    if (!renewed) log.warn("login-renewal.not-extended", { platform });
    return renewed !== undefined;
  } finally {
    accounts.endLoginRenewal(key);
  }
}
