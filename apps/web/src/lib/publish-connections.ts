import type { ConnectionList } from "@orkestrator/protocol/connections";

/**
 * Apart from `lib/connections` so the public site's connection screen can
 * publish without loading the app it opens lazily.
 */
export const CONNECTIONS_CHANGED_EVENT = "orkestrator:connections-changed";

export function publishConnections(list: ConnectionList): void {
  window.dispatchEvent(
    new CustomEvent<ConnectionList>(CONNECTIONS_CHANGED_EVENT, { detail: list }),
  );
}
