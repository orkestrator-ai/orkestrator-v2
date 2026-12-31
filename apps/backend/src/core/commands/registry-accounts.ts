import {
  isAgentAccountPlatform,
  isHostSignInPlatform,
  PI_MULTI_STEP_KEY_PROVIDERS,
  type AgentAccountPlatform,
} from "@orkestrator/protocol/agent-accounts";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { isBackendId } from "@orkestrator/protocol/federation";
import {
  cancelAgentAccountLoginCommand,
  cancelOpenCodeProviderLoginCommand,
  getAgentAccountLoginCommand,
  applySharedUsageReadingsCommand,
  collectSharedUsageReadingsCommand,
  getAgentAccountUsageCommand,
  getAgentSignInStatusCommand,
  getCoordinatorAccountSwitchGrantCommand,
  getNativeAgentSessionAccountCommand,
  getOpenCodeProviderLoginCommand,
  getProjectUsageLimitsCommand,
  listAgentAccountsCommand,
  listMachineAgentAccountsCommand,
  listOpenCodeProviderAuthCommand,
  startHostProviderLoginCommand,
  getHostProviderLoginCommand,
  submitHostProviderLoginCommand,
  cancelHostProviderLoginCommand,
  openAgentSignInTerminalCommand,
  readHostAgentSignInsCommand,
  reauthenticateAgentAccountCommand,
  removeAgentAccountCommand,
  removeOpenCodeProviderLoginCommand,
  renameAgentAccountCommand,
  resumeAgentAccountAutoSwitchCommand,
  setActiveAgentAccountCommand,
  setAgentAccountAutoSwitchCommand,
  setCoordinatorAccountSwitchGrantCommand,
  setOpenCodeProviderApiKeyCommand,
  setPreferredAgentIdentityCommand,
  startAgentAccountLoginCommand,
  startOpenCodeProviderLoginCommand,
  submitAgentAccountLoginCodeCommand,
  submitOpenCodeProviderLoginCodeCommand,
} from "@orkestrator/protocol/contract/domains/accounts";

import type { AnyCommandDef } from "@orkestrator/protocol/contract/command";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { agentAccountsChangedEvent } from "@orkestrator/protocol/contract/domains/events";
import { portableWorker } from "../portable-worker.js";
import { resolveAgentBinary, resolveBunBinary, resolveManagedAcpBinary } from "./agent-support.js";
import { peekLocalAgentBridge, prepareBridgePath } from "./servers.js";
import { HttpBridgeProvider } from "../http-bridge/index.js";
import type { CommandContext } from "./context.js";
import { ASYNC_HANDLER, asyncHandlerCheckingFirst } from "./registry-async-decode.js";
import type {
  CommandRegistrar,
  DefinedCommandHandler,
  RegistryDependencies,
} from "./registry-types.js";
import {
  asNonBlankString,
  asOptionalString,
  asRecord,
  asRequiredBoolean,
  asString,
} from "./helpers.js";
import {
  agentAccountLoginProgress,
  cancelAgentAccountLogin,
  listAgentAccountUsageIdentities,
  listAgentAccounts,
  readAgentAccountUsage,
  removeAgentAccount,
  renameAgentAccount,
  resumeAgentAccountAutoSwitch,
  setActiveAgentAccount,
  setAgentAccountAutoSwitch,
  startAgentAccountLogin,
  submitAgentAccountLoginCode,
} from "../agent-accounts/accounts.js";
import { listMachineAgentAccounts, setPreferredAgentIdentity } from "../agent-accounts/machines.js";
import {
  GOOGLE_AI_ULTRA_NOTICE,
  markContainersForClaudeLoginRefresh,
  markLocalBridgesForLoginRefresh,
  stripInheritedAgentCredentials,
  antigravityLoginStatus,
  hostPlatform,
  ensureBrowserShim,
  envWithoutBrowser,
  withoutSystemBrowserLaunch,
  applySharedUsageReadings,
  collectSharedUsageReadings,
} from "../agent-accounts/index.js";
import { accountSwitchGrantState } from "../nodes/index.js";
import { readSessionAgentAccount } from "../agent-accounts/session.js";
import { cachedPlanUsage, readProjectUsageLimits } from "../agent-usage-limits.js";
import { openAgentSignInTerminal, readHostAgentSignIns } from "../agent-sign-ins.js";
import {
  refreshHostModelCatalog,
  refreshHostModelCatalogAfterSignIn,
} from "../host-model-catalog/index.js";
import {
  openCodeProviderLogin,
  openCodeProviderLoginProgress,
} from "../opencode2/provider-login.js";

/**
 * `register(def, handler)` for this file's `async` handlers: an argument the
 * definition refuses is a rejection, as the handler's own checks were
 * (`registry-async-decode.ts`).
 */
function asyncRegistrar(register: CommandRegistrar, options = ASYNC_HANDLER) {
  return <C extends AnyCommandDef>(def: C, handler: DefinedCommandHandler<C>): void =>
    register(def, handler, options);
}

/** The calling command node, which must be attached to this node (as for ticket sync). */
function attachedController(args: { readonly controllerId?: unknown }, context: CommandContext) {
  const controllerId = args.controllerId;
  if (!isBackendId(controllerId)) throw new Error("Expected controllerId to be a node identity.");
  if (!context.nodes?.listControllers().some((entry) => entry.controllerId === controllerId)) {
    throw new Error("That command node is not attached to this node.");
  }
  return controllerId;
}

function asAccountPlatform(value: unknown): AgentAccountPlatform {
  const platform = asNonBlankString(value, "platform");
  if (!isAgentAccountPlatform(platform)) {
    throw new Error(`Agent accounts are not supported for ${platform}`);
  }
  return platform;
}

/**
 * For handlers that check the account platform before their other arguments:
 * the platform check runs before the decode, so a call with an unsupported
 * platform and another wrong field reports the platform, as it did before the
 * definitions (plan item 7008).
 */
const ACCOUNT_PLATFORM_FIRST = asyncHandlerCheckingFirst((args) => {
  asAccountPlatform(args.platform);
});

/**
 * Additional Claude and Codex logins. Nothing here returns a credential: the
 * summaries carry identity and sign-in state only, and each login lives in its
 * own account directory or Keychain entry.
 */
export function registerAgentAccountCommands(
  register: CommandRegistrar,
  dependencies: RegistryDependencies,
): void {
  const define = asyncRegistrar(register);
  const definePlatformFirst = asyncRegistrar(register, ACCOUNT_PLATFORM_FIRST);
  define(listAgentAccountsCommand, async (_args, context) => {
    return listAgentAccounts(context);
  });
  // Settings' per-platform sign-in card: read on the host, no session needed.
  define(getAgentSignInStatusCommand, async (args, context) => {
    const platform = asNonBlankString(args.platform, "platform");
    if (!isAgentPlatform(platform)) throw new Error("Agent platform is invalid");
    const { readAgentSignInStatus } = await import("../agent-sign-in-status.js");
    return readAgentSignInStatus(platform, {
      listAccounts: () => listAgentAccounts(context),
      portable: portableWorker(),
      antigravityStatus: async () => {
        const executable = resolveManagedAcpBinary(context, "antigravity");
        if (executable && context.runtimeFlavor !== "agent-test") {
          const status = await antigravityLoginStatus(executable);
          if (status !== "unknown") return status;
        }
        const environments = await context.storage.loadEnvironments();
        const local = environments.filter((environment) => environment.environmentType === "local");
        const bridges = await Promise.all(
          local.map((environment) =>
            peekLocalAgentBridge(environment.id, context, "antigravity").catch(() => null),
          ),
        );
        const statuses = await Promise.all(
          bridges.flatMap((bridge) =>
            bridge
              ? [
                  new HttpBridgeProvider(
                    {
                      agent: "antigravity",
                      baseUrl: `http://127.0.0.1:${bridge.port}`,
                      authToken: bridge.authToken,
                      placement: "host",
                      requestTimeoutMs: 2_000,
                    },
                    fetch,
                  )
                    .authStatus()
                    .then(
                      ({ state }) => state,
                      () => "unknown" as const,
                    ),
                ]
              : [],
          ),
        );
        if (statuses.includes("needs-auth")) return "needs-auth";
        return statuses.includes("signed-in") ? "signed-in" : "unknown";
      },
      cursorStatus: async () => {
        const { cursorSdkAuthStatus } = await import("../cursor-sdk-bridge.js");
        const config = await context.storage.loadConfig();
        // The stored key only says which credential is in play; never returned.
        return cursorSdkAuthStatus(context, config.global.cursorApiKey);
      },
    });
  });
  define(listMachineAgentAccountsCommand, async (_args, context) => {
    return listMachineAgentAccounts(context);
  });
  /** The login the overview flags each machine against; an email only, never switching anything. */
  define(setPreferredAgentIdentityCommand, async (args, context) => {
    return setPreferredAgentIdentity(
      context,
      asAccountPlatform(args.platform),
      args.email === null || args.email === undefined ? null : asString(args.email, "email"),
    );
  });
  /**
   * Shared usage readings, leaf side: called by an attached command node over
   * its link only (`node-routing.ts` never routes them). Usage fields only;
   * see `agent-accounts/usage-sharing.ts`.
   */
  define(collectSharedUsageReadingsCommand, async (args, context) => {
    attachedController(args, context);
    return collectSharedUsageReadings(context, await listAgentAccountUsageIdentities(context));
  });
  define(applySharedUsageReadingsCommand, async (args, context) => {
    attachedController(args, context);
    return applySharedUsageReadings(
      context,
      await listAgentAccountUsageIdentities(context),
      args.readings,
    );
  });
  /** Grok's and Pi's login on this machine, from files and variable names only. */
  define(readHostAgentSignInsCommand, async () => {
    return readHostAgentSignIns();
  });
  define(startHostProviderLoginCommand, async (args, context) => {
    const platform = hostPlatform(args.platform);
    const { action, providerId } = args;
    if (action !== "oauth" && action !== "api-key" && action !== "logout")
      throw new Error("Invalid login method.");
    if (platform === "pi") {
      const { isProviderId } = await import("../agent-sign-in-status.js");
      if (typeof providerId !== "string" || !isProviderId(providerId))
        throw new Error("Enter a valid Pi provider id.");
      if (action === "api-key" && PI_MULTI_STEP_KEY_PROVIDERS.includes(providerId))
        throw new Error(
          "This provider needs more than an API key. Sign in to it from a Pi terminal tab with /login.",
        );
    } else if (providerId !== undefined || action === "api-key") {
      throw new Error("Only Pi accepts a provider here.");
    }
    if (context.runtimeFlavor === "agent-test")
      throw new Error("This profile cannot change host credentials.");
    if (platform === "grok" || platform === "pi") await refuseRelocatedStore(platform);
    // Added accounts have their own Remove action. Only the portable host
    // needs a remote way to clear the default login.
    if (isAgentAccountPlatform(platform)) {
      if (!portableWorker() || action !== "logout")
        throw new Error("Manage this login in Accounts.");
      if (context.runtime.accounts.activeLogin()?.state === "pending")
        throw new Error("Finish signing in first.");
    }
    return context.runtime.accounts.hostLogins.start(
      platform,
      action,
      async () => {
        const cwd = context.storage.getDataDir();
        // The client opens the page; nothing may open one on this machine.
        const env = envWithoutBrowser(
          { ...process.env, NO_COLOR: "1" },
          await ensureBrowserShim(path.join(cwd, "agent-accounts", ".login-shim")),
        );
        if (platform === "pi") {
          const bridge = await prepareBridgePath(context, "pi-bridge");
          return {
            executable: resolveBunBinary(context),
            args: [
              "--no-env-file",
              path.join(bridge, "dist", "index.js"),
              "--settings-login",
              String(providerId),
              action,
            ],
            env,
            cwd: bridge,
          };
        }
        if (platform === "antigravity") {
          const executable = resolveManagedAcpBinary(context, "antigravity");
          if (!executable) throw new Error("Antigravity is not installed.");
          env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
          return {
            executable,
            args: action === "oauth" ? ["login", "--no-browser"] : ["logout"],
            env,
            cwd,
          };
        }
        if (platform === "grok") {
          delete env.XAI_API_KEY;
          delete env.GROK_AUTH_PROVIDER_COMMAND;
          delete env.GROK_AUTH_METHOD_ID;
        } else {
          const store = await context.storage.agentAccounts.loadAgentAccounts();
          if (store.active[platform]) throw new Error("Select the host login first.");
          stripInheritedAgentCredentials(env);
        }
        const executable = resolveAgentBinary(context, platform);
        // Only Grok signs in here; Claude and Codex sign in as accounts.
        if (action === "oauth")
          return {
            ...withoutSystemBrowserLaunch({ executable, args: ["login", "--device-auth"] }),
            env,
            cwd,
          };
        return {
          executable,
          args: platform === "claude" ? ["auth", "logout"] : ["logout"],
          env,
          cwd,
        };
      },
      async (ok) => {
        if (ok && action === "logout" && isAgentAccountPlatform(platform))
          await retireHostLogin(context, platform);
        if (ok && (platform === "pi" || platform === "grok"))
          context.runtime.localServers.markLoginStale(platform);
        if (ok && action !== "logout")
          refreshHostModelCatalogAfterSignIn(context, platform, refreshHostModelCatalog);
        else context.runtime.localServers.catalogSeeds.resetCooldown(platform);
        context.emit(agentAccountsChangedEvent, { platform });
      },
      args.apiKey,
      platform === "pi" && providerId === "google-ai-ultra" && action === "oauth"
        ? GOOGLE_AI_ULTRA_NOTICE
        : undefined,
    );
  });
  define(getHostProviderLoginCommand, async (args, context) =>
    context.runtime.accounts.hostLogins.progress(hostPlatform(args.platform)),
  );
  define(submitHostProviderLoginCommand, async (args, context) =>
    context.runtime.accounts.hostLogins.submit(
      hostPlatform(args.platform),
      args.operationId,
      args.code,
    ),
  );
  define(cancelHostProviderLoginCommand, async (args, context) =>
    context.runtime.accounts.hostLogins.cancel(hostPlatform(args.platform), args.operationId),
  );
  /** A terminal tab on this machine running the platform's own fixed login command. */
  define(openAgentSignInTerminalCommand, async (args, context) => {
    const platform = asNonBlankString(args.platform, "platform");
    if (!isHostSignInPlatform(platform)) {
      throw new Error(`A terminal sign-in is not offered for ${platform}`);
    }
    return openAgentSignInTerminal(context, platform, {
      environmentId: asOptionalString(args.environmentId),
      launchTerminalJob: async (jobArgs) => {
        const launch = dependencies.commands.get("launch_terminal_job");
        if (!launch) throw new Error("Terminal jobs are unavailable");
        return (await launch(jobArgs, context)) as { tabId: string };
      },
    });
  });
  define(getNativeAgentSessionAccountCommand, async (args, context) => {
    return readSessionAgentAccount(
      context,
      asNonBlankString(args.environmentId, "environmentId"),
      asNonBlankString(args.agent, "agent"),
    );
  });
  definePlatformFirst(setActiveAgentAccountCommand, async (args, context) => {
    return setActiveAgentAccount(
      context,
      asAccountPlatform(args.platform),
      asNonBlankString(args.accountId, "accountId"),
    );
  });
  /**
   * The automatic-switching ticks. Separate from `update_global_config`, which
   * never writes them, so a settings form holding an older config or a
   * coordinator's change cannot undo the other.
   */
  definePlatformFirst(setAgentAccountAutoSwitchCommand, async (args, context) => {
    const platform = asAccountPlatform(args.platform);
    const enabled =
      args.enabled === undefined ? undefined : asRequiredBoolean(args.enabled, "enabled");
    const email = asOptionalString(args.email);
    const accountId = asOptionalString(args.accountId);
    const included =
      args.included === undefined ? undefined : asRequiredBoolean(args.included, "included");
    if (enabled === undefined && included === undefined) {
      throw new Error("Expected enabled, or included with an email or accountId");
    }
    if (included !== undefined && (email === undefined) === (accountId === undefined)) {
      throw new Error("Expected included with either an email or an accountId");
    }
    const snapshot = await setAgentAccountAutoSwitch(context, platform, {
      ...(enabled !== undefined ? { enabled } : {}),
      ...(email !== undefined ? { email } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      ...(included !== undefined ? { included } : {}),
    });
    context.accountAutoSwitch?.nudge(platform);
    return snapshot;
  });
  /** Ends this machine's pin, and only this machine's. Its own copy of the ticks is left alone. */
  define(resumeAgentAccountAutoSwitchCommand, async (args, context) => {
    const platform = asAccountPlatform(args.platform);
    const snapshot = await resumeAgentAccountAutoSwitch(context, platform);
    context.accountAutoSwitch?.nudge(platform);
    return snapshot;
  });
  /**
   * The standing permission for this machine's coordinators to switch accounts
   * without asking, and the switches it allowed. Separate from
   * `update_global_config`, which never writes it.
   */
  define(getCoordinatorAccountSwitchGrantCommand, async (args, context) => {
    return accountSwitchGrantState(
      {
        loadGlobalConfig: async () => (await context.storage.loadConfig()).global,
        actions: context.nodeCoordination?.actions ?? null,
      },
      args.platform === undefined ? undefined : asAccountPlatform(args.platform),
    );
  });
  definePlatformFirst(setCoordinatorAccountSwitchGrantCommand, async (args, context) => {
    const platform = asAccountPlatform(args.platform);
    await context.storage.setCoordinatorAccountSwitchGrant(
      platform,
      asRequiredBoolean(args.enabled, "enabled"),
    );
    return accountSwitchGrantState(
      {
        loadGlobalConfig: async () => (await context.storage.loadConfig()).global,
        actions: context.nodeCoordination?.actions ?? null,
      },
      platform,
    );
  });
  definePlatformFirst(renameAgentAccountCommand, async (args, context) => {
    return renameAgentAccount(
      context,
      asAccountPlatform(args.platform),
      asNonBlankString(args.accountId, "accountId"),
      asNonBlankString(args.label, "label"),
    );
  });
  definePlatformFirst(removeAgentAccountCommand, async (args, context) => {
    return removeAgentAccount(
      context,
      asAccountPlatform(args.platform),
      asNonBlankString(args.accountId, "accountId"),
    );
  });
  /**
   * Which of a project's agent tabs stopped on a provider usage limit, and the
   * active accounts' cached quota windows. Cheap: storage and caches only.
   */
  define(getProjectUsageLimitsCommand, async (args, context) => {
    return readProjectUsageLimits(
      {
        storage: context.storage,
        planUsage: cachedPlanUsage(context.runtime.accounts.planUsage.cache),
      },
      asNonBlankString(args.projectId, "projectId"),
    );
  });
  definePlatformFirst(getAgentAccountUsageCommand, async (args, context) => {
    return readAgentAccountUsage(
      context,
      asAccountPlatform(args.platform),
      asNonBlankString(args.accountId, "accountId"),
      {
        force: args.force === undefined ? false : asRequiredBoolean(args.force, "force"),
        cacheOnly: args.cacheOnly === true,
        reader: dependencies.planUsageReader,
      },
    );
  });
  /**
   * Split into start, poll, code and cancel like the Cursor sign-in: the flow
   * is human-paced and must not hold a request open.
   */
  definePlatformFirst(startAgentAccountLoginCommand, async (args, context) => {
    return startAgentAccountLogin(context, asAccountPlatform(args.platform), {
      reauthenticate:
        args.reauthenticate === undefined
          ? false
          : asRequiredBoolean(args.reauthenticate, "reauthenticate"),
    });
  });
  definePlatformFirst(reauthenticateAgentAccountCommand, async (args, context) => {
    return startAgentAccountLogin(context, asAccountPlatform(args.platform), {
      reauthenticate: true,
      accountId: asNonBlankString(args.accountId, "accountId"),
    });
  });
  define(getAgentAccountLoginCommand, async (_args, context) => {
    return agentAccountLoginProgress(context);
  });
  define(submitAgentAccountLoginCodeCommand, async (args, context) => {
    return submitAgentAccountLoginCode(context, asNonBlankString(args.code, "code"));
  });
  define(cancelAgentAccountLoginCommand, async (args, context) => {
    return cancelAgentAccountLogin(
      context,
      args.operationId === undefined
        ? undefined
        : asNonBlankString(args.operationId, "operationId"),
    );
  });
}

/** OpenCode's per-provider sign-in details, as typed by the user. */
function asOpenCodeAuthInputs(value: unknown, name: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const record = asRecord(value, name);
  return Object.fromEntries(
    Object.entries(record).map(([key, input]) => [key, asString(input, `${name}.${key}`)]),
  );
}

/**
 * OpenCode provider logins. OpenCode keeps one login per model provider in
 * the host's own store, so these sign a provider in, replace or remove its
 * login; there are no accounts to switch. Nothing returns a credential, and
 * an API key passes straight through to OpenCode.
 */
export function registerOpenCodeProviderLoginCommands(register: CommandRegistrar): void {
  const define = asyncRegistrar(register);
  define(listOpenCodeProviderAuthCommand, async (_args, context) => {
    return openCodeProviderLogin.listProviders(context);
  });
  define(setOpenCodeProviderApiKeyCommand, async (args, context) => {
    await openCodeProviderLogin.setApiKey(
      context,
      asNonBlankString(args.providerId, "providerId"),
      asString(args.key, "key"),
      asOpenCodeAuthInputs(args.metadata, "metadata"),
    );
    refreshHostModelCatalogAfterSignIn(context, "opencode", refreshHostModelCatalog);
  });
  define(removeOpenCodeProviderLoginCommand, async (args, context) => {
    await openCodeProviderLogin.signOut(context, asNonBlankString(args.providerId, "providerId"));
  });
  /** Split into start, poll, code and cancel like the account sign-in. */
  define(startOpenCodeProviderLoginCommand, async (args, context) => {
    if (typeof args.method !== "number") throw new Error("Expected method to be a number");
    return openCodeProviderLogin.startOAuth(context, {
      providerId: asNonBlankString(args.providerId, "providerId"),
      providerLabel: asOptionalString(args.providerLabel),
      method: args.method,
      inputs: asOpenCodeAuthInputs(args.inputs, "inputs"),
      onSignedIn: () =>
        refreshHostModelCatalogAfterSignIn(context, "opencode", refreshHostModelCatalog),
    });
  });
  define(getOpenCodeProviderLoginCommand, async (_args, context) => {
    return openCodeProviderLoginProgress(context);
  });
  define(submitOpenCodeProviderLoginCodeCommand, async (args, context) => {
    return openCodeProviderLogin.submitCode(context, asNonBlankString(args.code, "code"));
  });
  define(cancelOpenCodeProviderLoginCommand, async (args, context) => {
    return openCodeProviderLogin.cancel(
      context,
      args.operationId === undefined
        ? undefined
        : asNonBlankString(args.operationId, "operationId"),
    );
  });
}

/**
 * Settings writes Grok's and Pi's default stores, which is also what a new
 * container is staged from (`portable-inputs.ts`). A machine whose
 * `GROK_HOME` or `PI_CODING_AGENT_DIR` points elsewhere would show one login
 * in Settings and hand containers another, so its sign-in stays in a terminal.
 */
async function refuseRelocatedStore(platform: "grok" | "pi") {
  const { envPath } = await import("../agent-sign-in-status.js");
  const home = process.env.HOME?.trim() || os.homedir();
  const [name, standard] =
    platform === "grok"
      ? (["GROK_HOME", path.join(home, ".grok")] as const)
      : (["PI_CODING_AGENT_DIR", path.join(home, ".pi", "agent")] as const);
  const override = envPath(process.env[name], home);
  if (override && override !== path.resolve(standard))
    throw new Error(
      `This machine sets ${name}, so containers would not get this login. Sign in from a terminal on the machine.`,
    );
}

/**
 * The host login was removed. A new generation, written under the account
 * mutation lock, fences every delivery that captured the old login (the
 * container keeper re-checks it before piping) and makes local bridges and
 * containers replace what they hold. The operation reports success only after
 * this has run.
 */
async function retireHostLogin(context: CommandContext, platform: AgentAccountPlatform) {
  await context.runtime.accounts.withMutation(() =>
    context.storage.agentAccounts.mutateAgentAccounts((store) => ({
      store: {
        ...store,
        loginGeneration: { ...store.loginGeneration, [platform]: randomUUID() },
      },
      result: undefined,
    })),
  );
  context.runtime.accounts.readPlanUsage.invalidate(platform);
  markLocalBridgesForLoginRefresh(context, platform);
  if (platform === "claude") await markContainersForClaudeLoginRefresh(context, true);
}
