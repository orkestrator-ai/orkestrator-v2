import type {
  NodeRunKind,
  NodeSetup,
  NodeSetupSignIn,
} from "@orkestrator/protocol/contract/domains/nodes";
import { normalizeAgentPlatforms, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { serviceUnitName } from "@orkestrator/protocol/node/standalone-service";
import { defaultDataDir } from "../data-dir.js";
import { runWithTimeout } from "./abortable-timing.js";
import { resolveActiveAgentAccount } from "./agent-accounts/index.js";
import { readHostSignInStatus } from "./agent-sign-in-sources.js";
import type { CommandContext } from "./commands/index.js";
import { cursorSdkStoredLoginExpired } from "./cursor-sdk-bridge.js";
import { gitHubCredentialSource, resolveGitHubTokenStrict } from "./git/index.js";
import { readImageStatus, readRestartImpact, readToolStatus } from "./host-maintenance-readers.js";
import { portableWorker } from "./portable-worker.js";
import type { HostRestartFacts } from "./host-restart-jobs.js";
import {
  composeNodeSetup,
  restartInstruction,
  signIn,
  type NodeSetupFacts,
} from "./nodes/index.js";

/** Each fact's own limit: one that hangs leaves only its own field unknown. */
export const NODE_SETUP_PROBE_MS = 6_000;
/** How old an accepted sign-in may be and still count as checked. */
const ACCEPTED_MS = 10 * 60_000;
/** A refusal is asked again soon: a login in a terminal tells nobody it fixed it. */
const REFUSED_MS = 30_000;

const NO_FREE_CHECK = "It is stored here, and no check without a model request settled it.";
const RENEWABLE =
  "Its access token has expired. The next agent run renews it; if that fails, a new sign-in is needed.";
const ENVIRONMENT_LOGIN = "It comes from this machine's environment, which is not checked.";
const ZEN_KEY_ONLY = "This is about the OpenCode Zen key only, not other model providers.";

/** Replaceable in tests, which must never touch a real login, `gh` or Docker. */
export interface NodeSetupSources {
  signInStatus: typeof readHostSignInStatus;
  cursorLoginExpired: typeof cursorSdkStoredLoginExpired;
  claudeUsesAddedAccount: (context: CommandContext) => Promise<boolean>;
  gitHubToken: typeof resolveGitHubTokenStrict;
  tools: typeof readToolStatus;
  image: typeof readImageStatus;
  impact: typeof readRestartImpact;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  now: () => number;
  uptimeSeconds: () => number;
  probeMs: number;
}

const SOURCES: NodeSetupSources = {
  signInStatus: readHostSignInStatus,
  cursorLoginExpired: cursorSdkStoredLoginExpired,
  claudeUsesAddedAccount: async (context) =>
    Boolean((await resolveActiveAgentAccount(context, "claude")).home),
  gitHubToken: resolveGitHubTokenStrict,
  tools: readToolStatus,
  image: readImageStatus,
  impact: readRestartImpact,
  env: process.env,
  platform: process.platform,
  now: Date.now,
  uptimeSeconds: process.uptime,
  probeMs: NODE_SETUP_PROBE_MS,
};

type RunSources = Pick<NodeSetupSources, "env" | "platform">;

function runOf(
  runsAs: CommandContext["runsAs"],
  dataDir: string,
  from: RunSources,
): { kind: NodeRunKind; unit: string | null } | undefined {
  const kind: NodeRunKind | undefined = portableWorker(from.env) ? "portable" : runsAs;
  if (!kind) return undefined;
  const unit =
    kind === "service"
      ? serviceUnitName(from.platform, dataDir, defaultDataDir(from.platform, from.env))
      : null;
  return { kind, unit };
}

/** What a restart of this backend depends on; undefined when how it runs is unknown. */
export function readRestartFacts(
  runsAs: CommandContext["runsAs"],
  dataDir: string,
  from: RunSources = SOURCES,
): HostRestartFacts | undefined {
  const run = runOf(runsAs, dataDir, from);
  return run && { runsAs: run.kind, byHand: restartInstruction(run.kind, run.unit, from.platform) };
}

function readRun(context: CommandContext, from: NodeSetupSources): NodeSetupFacts["run"] {
  const run = runOf(context.runsAs, context.storage.getDataDir(), from);
  if (!run) return undefined;
  return {
    ...run,
    startedAt: new Date(from.now() - from.uptimeSeconds() * 1000).toISOString(),
  };
}

/**
 * Whether the provider takes the sign-in stored now: its own expiry, a recent
 * answer of the provider's free usage endpoint to this same credential, or
 * else one new read. Undefined when nothing settled it. It never makes a model
 * request.
 */
async function providerVerdict(
  context: CommandContext,
  platform: AgentPlatform,
  from: NodeSetupSources,
) {
  const read = context.runtime.accounts.readPlanUsage;
  const recent = async () => {
    const verdict = await read.signInVerdict(context, platform);
    const limit = verdict?.accepted ? ACCEPTED_MS : REFUSED_MS;
    return verdict && from.now() - verdict.at <= limit ? verdict : undefined;
  };
  const known = await recent();
  if (known) return known;
  await read.checkSignIn(context, platform);
  return recent();
}

async function readProviderSignIn(
  context: CommandContext,
  platform: AgentPlatform,
  from: NodeSetupSources,
): Promise<NodeSetupSignIn> {
  const { state } = await from.signInStatus(context, platform);
  const at = new Date(from.now()).toISOString();
  if (state === "needs-auth" || state === "expired") return signIn("expired", at);
  if (state === "signed-out") {
    // A login without a refresh token counts as signed out once it expires.
    const expired =
      platform === "cursor"
        ? await from.cursorLoginExpired(context)
        : (await context.runtime.accounts.readPlanUsage.signInVerdict(context, platform))?.expiry;
    return signIn(expired ? "expired" : "signed-out", at);
  }
  if (
    platform === "claude" &&
    (from.env.ANTHROPIC_API_KEY?.trim() || from.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) &&
    !(await from.claudeUsesAddedAccount(context))
  ) {
    return signIn("not-checked", null, ENVIRONMENT_LOGIN);
  }
  const verdict = await providerVerdict(context, platform, from);
  if (!verdict) {
    return state === "signed-in"
      ? signIn("not-checked", null, NO_FREE_CHECK)
      : signIn("unknown", null, "No stored sign-in was found. A key may be set elsewhere.");
  }
  if (verdict.expiry?.renewable) return signIn("not-checked", null, RENEWABLE);
  return signIn(
    verdict.accepted ? "working" : "expired",
    new Date(verdict.at).toISOString(),
    platform === "opencode" ? ZEN_KEY_ONLY : undefined,
  );
}

async function readGitHubSignIn(
  context: CommandContext,
  from: NodeSetupSources,
): Promise<NonNullable<NodeSetupFacts["github"]>> {
  const { global } = await context.storage.loadConfig();
  const credential = gitHubCredentialSource(global) === "pat" ? "token" : "gh";
  // An isolated test profile reads no host login and asks github.com nothing.
  if (context.runtimeFlavor === "agent-test") return { credential, signIn: signIn("not-checked") };
  const selection = context.runtime.gitHubCli;
  const token = await from.gitHubToken(global, selection).catch(() => null);
  if (token === null) return { credential };
  if (!token) {
    return { credential, signIn: signIn("signed-out", new Date(from.now()).toISOString()) };
  }
  const { state, checkedAt } = await context.runtime.gitHubSignIn.check(token, selection);
  return {
    credential,
    signIn:
      state === "unverified"
        ? signIn("not-checked", null, "github.com gave no answer about it.")
        : signIn(state === "accepted" ? "working" : "expired", checkedAt),
  };
}

/**
 * How Orkestrator is set up on this machine, for `get_node_diagnostics`
 * (`CommandContext.readSetup`, attached by the backend). It only reads, each fact within
 * its own time limit, and it never rejects: what could not be read is unknown.
 */
export async function readNodeSetup(
  context: CommandContext,
  overrides: Partial<NodeSetupSources> = {},
): Promise<NodeSetup> {
  const from = { ...SOURCES, ...overrides };
  const probe = <T>(read: () => T | PromiseLike<T>): Promise<T | undefined> =>
    runWithTimeout(async () => read(), { timeoutMs: from.probeMs }).catch(() => undefined);
  const enabled = probe(async () =>
    normalizeAgentPlatforms((await context.storage.loadConfig()).global.enabledAgentPlatforms),
  );
  const maintenance = probe(() => context.hostMaintenance?.snapshot());
  const signIns = enabled.then(async (platforms) => {
    const read = await Promise.all(
      (platforms ?? []).map(async (platform) => [
        platform,
        await probe(() => readProviderSignIn(context, platform, from)),
      ]),
    );
    return Object.fromEntries(read) as NodeSetupFacts["signIns"];
  });
  const [run, tools, github, image, impact] = await Promise.all([
    probe(() => readRun(context, from)),
    maintenance.then((host) => probe(() => from.tools(context, host?.ghChannel ?? "pinned"))),
    probe(() => readGitHubSignIn(context, from)),
    probe(() => from.image(context)),
    probe(() => from.impact(context)),
  ]);
  return composeNodeSetup({
    run,
    platform: from.platform,
    enabled: await enabled,
    tools,
    signIns: await signIns,
    github,
    maintenance: await maintenance,
    image,
    impact,
  });
}
