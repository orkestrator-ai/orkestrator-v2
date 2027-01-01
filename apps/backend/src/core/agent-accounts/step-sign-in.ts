import { createHash } from "node:crypto";
import {
  DEFAULT_AGENT_ACCOUNT_ID,
  isAgentAccountPlatform,
  type AgentAccountPlatform,
  type AgentAccountSummary,
  type AgentSessionAccount,
} from "@orkestrator/protocol/agent-accounts";
import type { CommandContext } from "../commands/index.js";
import { agentAccountLoginKey } from "./store.js";

interface StepSignInDeps {
  session(
    environmentId: string,
    platform: AgentAccountPlatform,
  ): Promise<AgentSessionAccount | null>;
  /** Changes whenever the account is signed in again or its login is renewed. */
  stamp(platform: AgentAccountPlatform, accountId: string): Promise<string>;
  busy(environmentId: string, platform: AgentAccountPlatform): boolean | Promise<boolean>;
}

/**
 * The login a build's step ran on and the one its next turn would use, for a
 * step that waits for a usable account (`build-pipeline/provider-recovery.ts`).
 *
 * A login is its account and when it was last signed in or renewed, so signing
 * the same account in again counts as another login. It leaves here only as a
 * digest. `null` when this machine does not manage the login: another platform,
 * or a container signed in on its own.
 */
export async function readStepSignIn(
  deps: StepSignInDeps,
  environmentId: string,
  agent: string,
): Promise<{ ranOn: string; next: string; signedIn: boolean; busy: boolean } | null> {
  if (!isAgentAccountPlatform(agent)) return null;
  const session = await deps.session(environmentId, agent);
  if (session?.source !== "account" || !session.account) return null;
  const key = async (account: AgentAccountSummary) =>
    createHash("sha256")
      .update(JSON.stringify([agent, account.id, await deps.stamp(agent, account.id)]))
      .digest("hex")
      .slice(0, 32);
  const next = session.pendingActive ?? session.account;
  return {
    ranOn: await key(session.account),
    next: await key(next),
    signedIn: next.signedIn,
    // A bridge keeps its login while anything in the environment uses it.
    busy: session.running && (await deps.busy(environmentId, agent)),
  };
}

/**
 * {@link readStepSignIn} against this machine's accounts. The readers that
 * reach the command layer are passed in, so this module can stay on the
 * domain's public surface.
 */
export function stepSignInReader(
  context: CommandContext,
  deps: Pick<StepSignInDeps, "session" | "busy"> & {
    /** What the login itself says; `undefined` is the machine's own account. */
    loginStamp(
      platform: AgentAccountPlatform,
      accountId: string | undefined,
    ): Promise<string | number | null>;
  },
): (environmentId: string, agent: string) => ReturnType<typeof readStepSignIn> {
  const stamp: StepSignInDeps["stamp"] = async (platform, accountId) => {
    const store = await context.storage.agentAccounts.loadAgentAccounts();
    return JSON.stringify([
      agentAccountLoginKey(accountId, store.loginGeneration?.[platform]),
      await deps.loginStamp(
        platform,
        accountId === DEFAULT_AGENT_ACCOUNT_ID ? undefined : accountId,
      ),
    ]);
  };
  return (environmentId, agent) => readStepSignIn({ ...deps, stamp }, environmentId, agent);
}
