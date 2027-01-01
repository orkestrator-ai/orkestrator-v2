import { AGENT_PLATFORMS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  nodeSetupSchema,
  type NodeSetup,
  type NodeSetupSignIn,
} from "@orkestrator/protocol/contract/domains/nodes";
import { clipNodeSetup } from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";
import type { HostMaintenanceSnapshot } from "@orkestrator/protocol/host-maintenance";
import { Schema } from "effect";

import { runWithTimeout } from "../abortable-timing.js";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { composeNodeSetup, signIn, type NodeSetupFacts } from "../nodes/index.js";

/** What `get_github_cli_status` cannot tell apart when it reports no login. */
const GH_LOGIN_UNCLEAR =
  "gh's own login was not found. That machine's version says the same when gh is missing, when its login cannot be read, and when a saved access token is used instead.";
const GH_LOGIN_ONLY = "This is about gh's own login only, not a saved access token.";
const NOT_CHECKED_THERE = "That machine's Orkestrator version does not check it.";

function oldSignIn(value: unknown): NodeSetupSignIn | undefined {
  const at = new Date().toISOString();
  switch ((value as { state?: unknown } | null)?.state) {
    case "signed-in":
      return signIn("not-checked", null, NOT_CHECKED_THERE);
    case "signed-out":
      return signIn("signed-out", at);
    case "needs-auth":
    case "expired":
      return signIn("expired", at);
  }
  return undefined;
}

function oldGitHub(value: unknown): NodeSetupFacts["github"] {
  const status = value as {
    authenticated?: unknown;
    signIn?: { state?: unknown; checkedAt?: unknown };
  } | null;
  if (typeof status?.authenticated !== "boolean") return undefined;
  const at = typeof status.signIn?.checkedAt === "string" ? status.signIn.checkedAt : null;
  // Only a machine that asked github.com itself can say so.
  const answered = status.signIn?.state;
  if (at && (answered === "working" || answered === "expired"))
    return { signIn: signIn(answered, at, GH_LOGIN_ONLY) };
  return {
    signIn: status.authenticated
      ? signIn("not-checked", null, `${NOT_CHECKED_THERE} ${GH_LOGIN_ONLY}`)
      : signIn("unknown", null, GH_LOGIN_UNCLEAR),
  };
}

/**
 * The setup part for a machine whose version does not answer it, from the
 * commands Settings reads on that same machine. What they do not say (the
 * service's name, which providers are enabled) is unknown, and a stored
 * sign-in counts as not checked. Undefined when none of them answered.
 */
export async function readOlderNodeSetup(
  invoke: ControlMcpInvoker,
  nodeId: string,
  startedAt: string | null,
  timeoutMs: number,
): Promise<NodeSetup | undefined> {
  const read = (command: string, args: Record<string, unknown> = {}): Promise<unknown> =>
    runWithTimeout(
      (signal) =>
        invoke<{ outcome?: string; result?: unknown }>(
          "invoke_on_node",
          { nodeId, command, args },
          { signal },
        ),
      { timeoutMs },
    ).then(
      (routed) => (routed?.outcome === "ok" ? routed.result : undefined),
      () => undefined,
    );
  const [detailed, brief, github, ...statuses] = await Promise.all([
    read("get_host_maintenance", { detail: true }),
    // The detailed read waits for Docker; this one says the rest without it.
    read("get_host_maintenance"),
    read("get_github_cli_status"),
    ...AGENT_PLATFORMS.map((platform) => read("get_agent_sign_in_status", { platform })),
  ]);
  const host = [detailed, brief].find(
    (value): value is HostMaintenanceSnapshot =>
      typeof (value as Partial<HostMaintenanceSnapshot> | null)?.updater?.kind === "string",
  );
  const signIns: Partial<Record<AgentPlatform, NodeSetupSignIn>> = {};
  for (const [index, platform] of AGENT_PLATFORMS.entries()) {
    const known = oldSignIn(statuses[index]);
    if (known) signIns[platform] = known;
  }
  const gitHub = oldGitHub(github);
  if (!host && !gitHub && Object.keys(signIns).length === 0) return undefined;
  const kind = host?.worker
    ? "portable"
    : host?.updater.kind === "desktop"
      ? "desktop"
      : host?.updater.kind === "standalone"
        ? "service"
        : undefined;
  try {
    return clipNodeSetup(
      Schema.decodeUnknownSync(nodeSetupSchema)(
        composeNodeSetup({
          ...(kind ? { run: { kind, startedAt } } : {}),
          signIns,
          github: gitHub,
          ...(host ? { maintenance: host, image: host.image } : {}),
          ...(Array.isArray(host?.tools) ? { tools: host.tools } : {}),
          impact: host?.impact,
        }),
      ),
    );
  } catch {
    return undefined;
  }
}
