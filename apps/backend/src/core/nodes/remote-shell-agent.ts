import { AGENT_PLATFORMS } from "@orkestrator/protocol/agent-platforms";
import { defaultNativeAgentApprovalMode } from "@orkestrator/protocol/native-agent";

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
    !unrestricted(
      resolveNativeAgentExecutionPolicy(
        env,
        "interactive-native",
        env.agentSettings?.executionPolicy,
      ),
    )
  )
    return null;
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
  const s = matches[0];
  if (
    matches.length !== 1 ||
    !s ||
    s.origin !== "interactive-native" ||
    s.owner?.kind !== "environment" ||
    s.owner.projectId !== projectId ||
    s.executionPolicy ||
    !unrestricted(s.policy) ||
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
