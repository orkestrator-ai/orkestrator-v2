import { LOCAL_CONNECTION_ID } from "@orkestrator/protocol/connections";

/** A window as the service refresh sees it: its document and its command scope. */
export interface ServiceRefreshWindow<W extends { isDestroyed(): boolean }> {
  scope: string;
  window: W;
}

export interface ServiceWindowRefreshOptions<W extends { isDestroyed(): boolean }> {
  /** The local client's current verified origin, or undefined with no client. */
  currentOrigin: () => string | undefined;
  windows: () => Iterable<ServiceRefreshWindow<W>>;
  /** The connection a window's scope is bound to now. */
  boundConnectionId: (scope: string) => string | null;
  /** Quitting moves nothing (the windows are closing). */
  isQuitting: () => boolean;
  /**
   * Tells a Local window's document that its gateway moved
   * (`LOCAL_GATEWAY_MOVED_EVENT`). Never a reload: the page moves its
   * transport in place, so nothing the user typed is lost.
   */
  notifyMoved: (window: W) => void;
}

/**
 * Moves Local windows when a service comes back on a different verified
 * origin. A Local renderer's gateway transport names that origin
 * (`gatewaySnapshot`), so a page left on the old origin would keep talking to
 * a port that may now belong to someone else; its requests there are
 * cancelled (`directTransportBlocked`). Each Local window is told the gateway
 * moved; its page reads the new origin from main and reopens its streams
 * there without reloading (`installLocalDesktopGateway`).
 *
 * `record` takes the origin the service started on, before any window loads.
 * `refresh` runs after every service restart and every recovery; a call on the
 * known origin moves nothing (the page's own stream reconnects there), and
 * with no origin recorded yet it only records one. Remote-bound windows are
 * never told; main relays their events whatever happened to the local service.
 */
export function createServiceWindowRefresh<W extends { isDestroyed(): boolean }>(
  options: ServiceWindowRefreshOptions<W>,
): {
  record: (origin: string) => void;
  refresh: () => number;
} {
  let knownOrigin: string | undefined;
  return {
    record: (origin) => {
      knownOrigin = origin;
    },
    refresh: () => {
      const origin = options.currentOrigin();
      if (!origin || options.isQuitting()) return 0;
      const changed = knownOrigin !== undefined && knownOrigin !== origin;
      knownOrigin = origin;
      if (!changed) return 0;
      let notified = 0;
      for (const { scope, window } of options.windows()) {
        if (window.isDestroyed()) continue;
        if (options.boundConnectionId(scope) !== LOCAL_CONNECTION_ID) continue;
        options.notifyMoved(window);
        notified++;
      }
      return notified;
    },
  };
}
