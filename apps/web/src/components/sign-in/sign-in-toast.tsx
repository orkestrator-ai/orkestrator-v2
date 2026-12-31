import { toast } from "sonner";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { openInBrowser } from "@/lib/backend";
import { backendForScope } from "@/lib/backend/scope-backend";
import { isBackendOnAnotherDevice } from "@/lib/gateway-url";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { SignInDetails } from "./SignInDetails";

const MCP_SIGN_IN_TOAST_MS = 5 * 60_000;

export interface SignInSession {
  environmentId: string;
  agent: AgentPlatform;
  logicalSessionKey: string;
}

/** Account auth is shared by tabs of one environment/provider, not by all accounts. */
function signInToastId({ environmentId, agent }: Omit<SignInSession, "logicalSessionKey">): string {
  return `agent-info-device-code:${JSON.stringify([environmentId, agent])}`;
}

export function dismissSignInToast(session: Omit<SignInSession, "logicalSessionKey">): void {
  toast.dismiss(signInToastId(session));
}

/**
 * Shows a sign-in started outside a card (the agent information panel) for as
 * long as it takes: its code, its address, and a cancel that abandons the
 * login on the provider's side too.
 */
export function showSignInToast(
  session: SignInSession,
  details: { url?: string; code?: string; durationMs: number },
  scope: NodeScope,
): void {
  toast.info(details.code ? `Device code: ${details.code}` : "Finish signing in in your browser", {
    id: signInToastId(session),
    description: <SignInDetails url={details.url} code={details.code} className="mt-1" />,
    duration: details.durationMs,
    closeButton: true,
    cancel: {
      label: "Cancel sign-in",
      onClick: () => {
        dismissSignInToast(session);
        void backendForScope(scope)
          .cancelNativeAgentSignIn(session)
          .catch(() => toast.error("Could not cancel the sign-in"));
      },
    },
  });
}

/**
 * Opens an MCP server's sign-in page on this client. The address is shown too
 * when the page did not open, and always for a backend on another machine,
 * where a browser may block a page opened this long after the click.
 */
export async function openMcpSignIn(url: string, server: string, scope: NodeScope): Promise<void> {
  const show = () =>
    toast.info(`Sign in to ${server} in your browser`, {
      id: `mcp-sign-in:${scope.nodeId}:${server}`,
      description: <SignInDetails url={url} className="mt-1" />,
      duration: MCP_SIGN_IN_TOAST_MS,
      closeButton: true,
    });
  if (isBackendOnAnotherDevice(scope)) show();
  await openInBrowser(url).catch(show);
}
