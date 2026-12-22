import type { AgentSessionAccount } from "@orkestrator/protocol/agent-accounts";

/**
 * The login a session's next turn runs on: a coordinator's, or a tab's whose
 * work resumes when a limit resets. A bridge launched on another account is
 * replaced on its next use, so an idle one has already moved as far as that turn
 * goes. Observed live work keeps it where it is until that work ends
 * (`localBridgeIsOnActiveAccount`).
 *
 * Apart from `session.ts`, whose read reaches the command layer, so
 * `auto-switch.ts` can use it without closing an import cycle.
 */
export function coordinatorSessionAccount(session: AgentSessionAccount | null, liveWork: boolean) {
  if (session?.source !== "account") return undefined;
  return session.running && liveWork ? session.account : (session.pendingActive ?? session.account);
}
