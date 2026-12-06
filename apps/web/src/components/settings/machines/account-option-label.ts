import type { AgentAccountSummary } from "@orkestrator/protocol/agent-accounts";

/**
 * An account's label in a picker: its name, its email when that differs, and
 * whether it is signed out. Apart from the Settings section so the agent info
 * popover can use it without loading Settings with the shell (plan item 2003).
 */
export function accountOptionLabel(account: AgentAccountSummary): string {
  const email = account.identity.email;
  const name = email && email !== account.label ? `${account.label} (${email})` : account.label;
  return account.signedIn ? name : `${name} — signed out`;
}
