import { toast } from "sonner";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { openInBrowser } from "@/lib/backend";
import { backendForScope } from "@/lib/backend/scope-backend";
import { isBackendOnAnotherDevice, isBrowserClient } from "@/lib/gateway-url";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { SignInDetails } from "./SignInDetails";

const MCP_SIGN_IN_TOAST_MS = 5 * 60_000;

export interface SignInSession {
  environmentId: string;
  agent: AgentPlatform;
  logicalSessionKey: string;
}

type SignInAccount = Omit<SignInSession, "logicalSessionKey">;

/**
 * Account auth is shared by tabs of one environment/provider, not by all
 * accounts. A sign-in with only an address has its own id: the provider lists
 * device codes as pending and not these, so a read that names no pending code
 * says nothing about one.
 */
function signInToastId({ environmentId, agent }: SignInAccount, kind: "code" | "address"): string {
  const prefix = kind === "code" ? "agent-info-device-code" : "agent-info-sign-in-address";
  return `${prefix}:${JSON.stringify([environmentId, agent])}`;
}

/** The provider no longer has a device code pending. Leaves an address in view. */
export function dismissDeviceCodeToast(session: SignInAccount): void {
  toast.dismiss(signInToastId(session, "code"));
}

/** The sign-in finished or was abandoned, whichever way it was shown. */
export function dismissSignInToast(session: SignInAccount): void {
  toast.dismiss(signInToastId(session, "code"));
  toast.dismiss(signInToastId(session, "address"));
}

/**
 * Whether a page this client opens may never appear without any error: a
 * browser may block one opened this long after the click. Its address must be
 * on screen from the start.
 */
export function mayBlockSignInPage(scope: NodeScope): boolean {
  return isBrowserClient() || isBackendOnAnotherDevice(scope);
}

/** For a cancel its machine answered with `cancelled: false`. */
export const SIGN_IN_NOT_CANCELLED =
  "Nothing was cancelled. The sign-in already ended, or its machine cannot stop it and finishing it in the browser would still sign in.";

/**
 * Shows a sign-in started outside a card (the agent information panel) for as
 * long as it takes: its code, its address, and a cancel that abandons the
 * login on the provider's side too, or says that it could not.
 */
export function showSignInToast(
  session: SignInSession,
  details: { url?: string; code?: string; durationMs: number },
  scope: NodeScope,
): void {
  const kind = details.code ? "code" : "address";
  // One sign-in at a time: this one replaced whatever the other kind showed.
  toast.dismiss(signInToastId(session, kind === "code" ? "address" : "code"));
  toast.info(details.code ? `Device code: ${details.code}` : "Finish signing in in your browser", {
    id: signInToastId(session, kind),
    description: <SignInDetails url={details.url} code={details.code} className="mt-1" />,
    duration: details.durationMs,
    closeButton: true,
    cancel: {
      label: "Cancel sign-in",
      onClick: () => {
        dismissSignInToast(session);
        void backendForScope(scope)
          .cancelNativeAgentSignIn(session)
          .then((result) => {
            if (!result?.cancelled) toast.warning(SIGN_IN_NOT_CANCELLED);
          })
          .catch(() => toast.error("Could not cancel the sign-in"));
      },
    },
  });
}

/**
 * Opens an MCP server's sign-in page on this client. The address is shown too
 * when the page did not open, and always where it may be blocked without an
 * error (`mayBlockSignInPage`).
 */
export async function openMcpSignIn(url: string, server: string, scope: NodeScope): Promise<void> {
  const show = () =>
    toast.info(`Sign in to ${server} in your browser`, {
      id: `mcp-sign-in:${scope.nodeId}:${server}`,
      description: <SignInDetails url={url} className="mt-1" />,
      duration: MCP_SIGN_IN_TOAST_MS,
      closeButton: true,
    });
  if (mayBlockSignInPage(scope)) show();
  await openInBrowser(url).catch(show);
}
