import type { ConnectionList } from "@orkestrator/protocol/connections";
import { CONNECTIONS_CHANGED_EVENT } from "@/lib/publish-connections";
import { commandClient } from "@/lib/node-scope/app-window-scope";

export { publishConnections } from "@/lib/publish-connections";

const DESKTOP_CONNECTIONS_CHANGED_EVENT = "desktop-connections-changed";

export function subscribeToConnections(callback: (list: ConnectionList) => void): () => void {
  const listener = (event: Event) => callback((event as CustomEvent<ConnectionList>).detail);
  window.addEventListener(CONNECTIONS_CHANGED_EVENT, listener);
  // Main sends connection changes on the command node's channel.
  const unlistenDesktop = commandClient().listenRaw<ConnectionList>(
    DESKTOP_CONNECTIONS_CHANGED_EVENT,
    callback,
  );
  return () => {
    window.removeEventListener(CONNECTIONS_CHANGED_EVENT, listener);
    unlistenDesktop();
  };
}
