import { LOCAL_CONNECTION_ID } from "@orkestrator/protocol/connections";
import type { ConnectionManager } from "./connection-manager.js";

/** The part of `ConnectionManager` request authorization uses. */
export type RequestAuthorizationManager = Pick<
  ConnectionManager,
  "getRendererRequestAuthorization" | "getBoundConnectionId" | "getGatewayBaseUrl"
>;

/**
 * A window's scopes as its renderer's requests see them: the command scope
 * and its node scopes (`node-scopes.ts`). Read on every request, so a scope
 * opened or released later is matched, or not, from then on.
 */
export interface RequestAuthorizationWindow {
  scope: string;
  nodes: ReadonlyMap<string, { scope: string }>;
}

/**
 * Length of the gateway path a scope's bearer is confined to
 * (`<base path>/__orkestrator/`, as `getRendererRequestAuthorization` checks),
 * or -1 when the scope has no gateway now.
 */
function gatewayPrefixLength(manager: RequestAuthorizationManager, scope: string): number {
  try {
    const baseUrl = manager.getGatewayBaseUrl(scope);
    if (!baseUrl) return -1;
    return `${new URL(baseUrl).pathname.replace(/\/$/, "")}/__orkestrator/`.length;
  } catch {
    return -1;
  }
}

/**
 * The bearer for a request from the window's renderer: the scope whose
 * `(origin, path prefix)` matches the URL with the longest prefix. A relay
 * node scope lives under the command scope's own prefix
 * (`/__orkestrator/nodes/<id>/__orkestrator/` inside `/__orkestrator/`), so
 * the first match would hand the command bearer to the leaf's paths. On a
 * tie the command scope wins.
 */
export function resolveWindowRequestAuthorization(
  manager: RequestAuthorizationManager,
  context: RequestAuthorizationWindow,
  url: string,
): string | null {
  let best: string | null = null;
  let bestLength = -1;
  const scopes = [context.scope, ...Array.from(context.nodes.values(), (record) => record.scope)];
  for (const scope of scopes) {
    const authorization = manager.getRendererRequestAuthorization(url, scope);
    if (!authorization) continue;
    const length = gatewayPrefixLength(manager, scope);
    if (best === null || length > bestLength) {
      best = authorization;
      bestLength = length;
    }
  }
  return best;
}

/**
 * One request authorizer per window, over its command scope and every node
 * scope. Request hooks can outlive their window; a released scope authorizes
 * nothing.
 *
 * `localBlocked` names the local direct transport requests that must not be
 * sent at all (a suspended or superseded service route). It applies only to
 * a window on Local, and it wins over the window's node scopes: a node tunnel
 * that now listens on a retired Local port must not be handed a stale Local
 * command with its own bearer. A desktop window's node scopes reach their
 * nodes over main's IPC, never through the local `invoke` and `events`
 * routes `localBlocked` names, so no request of theirs is refused here; their
 * other gateway paths (files, previews) keep their bearer.
 */
export function createWindowRequestAuthorization(
  manager: RequestAuthorizationManager,
  context: RequestAuthorizationWindow,
  localAuthorization: ((url: string) => string | null) | null,
  localBlocked: ((url: string) => boolean) | null = null,
): {
  authorization: (url: string) => string | null;
  requestOrigin: (url: string) => string | null;
  blocked: (url: string) => boolean;
} {
  const onLocal = () => manager.getBoundConnectionId(context.scope) === LOCAL_CONNECTION_ID;
  const local = (url: string): string | null =>
    localAuthorization && onLocal() ? localAuthorization(url) : null;
  const blocked = (url: string): boolean => localBlocked !== null && onLocal() && localBlocked(url);
  return {
    // Checked before any scope's bearer is chosen, so a blocked URL gets none
    // even if a hook ever asked for one without cancelling first.
    authorization: (url) =>
      blocked(url)
        ? null
        : (resolveWindowRequestAuthorization(manager, context, url) ?? local(url)),
    requestOrigin: (url) => (local(url) ? new URL(url).origin : null),
    blocked,
  };
}
