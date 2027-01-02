import { AGENT_PLATFORMS } from "@orkestrator/protocol/agent-platforms";
import { defaultNativeAgentApprovalMode } from "@orkestrator/protocol/native-agent";

import type { Environment } from "../models.js";
import type { StorageService } from "../storage/index.js";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import {
  nativeAgentSessionStorageKey,
  resolveNativeAgentExecutionPolicy,
} from "../native-agent/index.js";

export interface ShellCaller {
  environmentId: string;
  projectId: string;
  tabId: string;
  /** The provider session the credential was issued to; unset means none, so no shell. */
  conversation?: string | null;
  /** False once the credential was revoked, even while its request is still being read. */
  live?: () => boolean;
}
export interface ShellToolInput {
  action: "list" | "request" | "read" | "write" | "interrupt" | "close";
  targetId?: string;
  containerEnvironmentId?: string;
  purpose?: string;
  id?: string;
  input?: string;
}
function unrestricted(policy?: NativeAgentExecutionPolicy) {
  return (
    policy?.id === "interactive-host" &&
    policy.sandbox === "none" &&
    policy.approvals === "auto-approve" &&
    policy.networkAccess === "full" &&
    !policy.toolPolicy &&
    !policy.capabilityPolicy
  );
}

/** Plan mode, or an agent profile whose tools the backend cannot see. */
function restricted(turn?: { mode?: string; executionAgent?: string; subAgent?: string }) {
  // OpenCode's composer always names an agent. `build` is its unrestricted default.
  const agent = turn?.executionAgent ?? turn?.subAgent;
  return turn?.mode === "plan" || (agent !== undefined && agent !== "build");
}

/** The one session of the caller's tab, or how many there are instead. */
async function tabSession(storage: StorageService, { environmentId, tabId }: ShellCaller) {
  const logicalSessionKey = `env-${environmentId}:${tabId}`;
  const matches = (
    await Promise.all(
      AGENT_PLATFORMS.map((agent) =>
        storage.getNativeAgentSession(
          nativeAgentSessionStorageKey(environmentId, agent, logicalSessionKey),
        ),
      ),
    )
  ).filter((s) => s?.environmentId === environmentId && s.logicalSessionKey === logicalSessionKey);
  return { session: matches[0], count: matches.length };
}

/** What a session keeps for life: one that is not an unrestricted interactive tab never becomes one. */
function interactiveHostSession(
  s: NonNullable<Awaited<ReturnType<typeof tabSession>>["session"]>,
  projectId: string,
) {
  return (
    s.origin === "interactive-native" &&
    s.owner?.kind === "environment" &&
    s.owner.projectId === projectId &&
    !s.executionPolicy &&
    unrestricted(s.policy)
  );
}

function environmentUnrestricted(env: Environment) {
  return unrestricted(
    resolveNativeAgentExecutionPolicy(
      env,
      "interactive-native",
      env.agentSettings?.executionPolicy,
    ),
  );
}

/**
 * Whether the caller's tab could pass {@link shellAgent} at some point of its
 * session. False for what never changes while it lives: a terminal tab, a
 * container, a restricted or background session. Plan mode, another agent
 * profile or approval mode and a stopped environment can change, so they
 * leave the tool listed and its refusal says when it works.
 */
export async function couldUseShell(
  storage: StorageService,
  caller: ShellCaller,
): Promise<boolean> {
  if (caller.conversation === undefined) return false;
  const env = await storage.getEnvironment(caller.environmentId);
  if (!env || env.projectId !== caller.projectId || env.environmentType !== "local") return false;
  const { session, count } = await tabSession(storage, caller);
  // A new tab's tools are listed before its session is on the record; the
  // session will take the environment's policy.
  if (!session) return environmentUnrestricted(env);
  return count === 1 && interactiveHostSession(session, caller.projectId);
}

// Only the credential supplies the tab. Check both the immutable session policy
// and current settings. A shared credential, sandbox or plan turn cannot use
// the backend's broader access to start or operate a remote terminal.
export async function shellAgent(storage: StorageService, caller: ShellCaller) {
  const { environmentId, projectId, tabId } = caller;
  const env = await storage.getEnvironment(environmentId);
  if (
    !env ||
    env.projectId !== projectId ||
    env.environmentType !== "local" ||
    env.status !== "running" ||
    !environmentUnrestricted(env)
  )
    return null;
  const { session: s, count } = await tabSession(storage, caller);
  if (
    count !== 1 ||
    !s ||
    !interactiveHostSession(s, projectId) ||
    s.controls?.executionProfileId ||
    // A prompt can override the tab's controls for its own turn, which may be
    // running from the moment it is sent. The strictest of what was asked for,
    // what is being sent and what was last accepted counts.
    [
      s.controls,
      s.pendingDispatch,
      storage.nativeAgentSendingTurn(s.key),
      s.lastDispatchedTurn,
    ].some((turn) => restricted(turn)) ||
    (s.controls?.approvalMode &&
      s.controls.approvalMode !== defaultNativeAgentApprovalMode(s.agent, s.policy))
  )
    return null;
  return { agent: `${s.agent} · ${environmentId} / ${tabId}`, session: s.providerSessionId };
}
