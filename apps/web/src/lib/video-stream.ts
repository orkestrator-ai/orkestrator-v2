import { getGatewayBaseUrl, resolveNodeGatewayUrl } from "@/lib/gateway-url";
import { portalNodesApi } from "@/lib/node-scope/domains/nodes";
import type { NodeScope } from "@/lib/node-scope/node-scope";

/** A node's localhost belongs to that node. Send only the capability path
 * across the command channel, never a host, port, or filesystem path. */
export async function videoPlaybackUrl(scope: Pick<NodeScope, "role" | "nodeId">, source: string) {
  const url = new URL(source);
  const match = /^\/m\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
  if (
    !match ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    !["http:", "https:"].includes(url.protocol)
  )
    throw new Error("Invalid media stream");
  const desktop = window.orkestratorDesktopHost;
  const base = desktop
    ? desktop.resolveBaseUrl
      ? desktop.resolveBaseUrl()
      : desktop.baseUrl
    : getGatewayBaseUrl();
  if (scope.role === "leaf") {
    if (!base) throw new Error("Command node unavailable");
    const alias = await portalNodesApi().open_node_media_relay({
      nodeId: scope.nodeId,
      path: url.pathname,
    });
    if (!/^[A-Za-z0-9_-]{43}$/.test(alias)) throw new Error("Invalid media relay");
    return resolveNodeGatewayUrl(base, "/__orkestrator/media-relay/" + alias);
  }
  // Keep the dedicated content origin on the local desktop and hosted installs.
  if (desktop || url.protocol === "https:") return source;
  if (!base) throw new Error("Command node unavailable");
  return resolveNodeGatewayUrl(base, "/__orkestrator/media/" + match[1]);
}
