import type { NativeAgentAuthStatus } from "@orkestrator/protocol/native-agent";
import { isBackendOnAnotherDevice, type DeviceCheckNode } from "@/lib/gateway-url";

/**
 * Where a native tab sends the user when its platform needs a sign-in it
 * cannot run from the tab itself.
 *
 * The login commands are fixed here rather than taken from the bridge: a
 * bridge inside a container is not trusted to choose what a terminal runs.
 * Claude has its own card (`ClaudeAuthRecoveryCard`), and Codex and Cursor
 * sign in from the tab through `beginSignIn`.
 */

/**
 * The command a plain terminal tab runs to sign the platform in. Grok uses its
 * device code where the terminal's machine has no browser the user can see: in
 * a container, or on another machine.
 */
export function agentTerminalSignInCommand(
  platform: string,
  { awayFromBrowser = false }: { awayFromBrowser?: boolean } = {},
): string | undefined {
  switch (platform) {
    case "grok":
      return awayFromBrowser ? "grok login --device-auth" : "grok login";
    // agy's own ACP terminal sign-in; the bridge's sessions use that login.
    case "antigravity":
      return "agy acp --login";
    case "opencode":
      return "opencode auth login";
    // Pi's login is its own interactive `/login`, which an initial message
    // cannot run, so the tab opens Pi and the hint names the command.
    case "pi":
      return "pi";
    default:
      return undefined;
  }
}

/** Platforms whose settings section can sign the account in. */
export function agentSettingsCanSignIn(platform: string): boolean {
  return platform === "codex" || platform === "cursor" || platform === "opencode";
}

/**
 * Platforms whose own terminal sign-in opens the page on the machine the
 * terminal runs on. Settings signs the same login in without that.
 */
const TERMINAL_OPENS_PAGE_PLATFORMS: readonly string[] = ["grok", "pi", "antigravity"];

/**
 * Whether a session outside a container must sign in through its machine's
 * login (the Settings flow, whose page opens on this client) instead of a
 * terminal. On the machine itself the terminal opens the page where the
 * person is, so it stays.
 */
export function signsInThroughMachine(
  platform: string,
  containerId: string | undefined,
  node: DeviceCheckNode,
): boolean {
  return (
    !containerId &&
    TERMINAL_OPENS_PAGE_PLATFORMS.includes(platform) &&
    isBackendOnAnotherDevice(node)
  );
}

/**
 * Why a machine's own sign-in for Grok, Pi or Antigravity cannot be started
 * from this client, as text to show, or null when it can. The machine says so
 * itself (`hostSignIn`). One too old to say may be a Mac whose Grok opens its
 * page over there, so Grok is not started on it from another device.
 */
export function machineSignInBlock(
  platform: string,
  status: Pick<NativeAgentAuthStatus, "hostSignIn">,
  node: DeviceCheckNode,
): string | null {
  if (status.hostSignIn) {
    if (status.hostSignIn.available) return null;
    return status.hostSignIn.reason ?? "Sign in from a terminal on that machine.";
  }
  if (platform !== "grok" || !isBackendOnAnotherDevice(node)) return null;
  return "Orkestrator on that machine is too old to say whether Grok would open its page there. Update it, or run grok login --device-auth in a terminal on that machine.";
}
