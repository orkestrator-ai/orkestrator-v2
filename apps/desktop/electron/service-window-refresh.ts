import { LOCAL_CONNECTION_ID } from "@orkestrator/protocol/connections";

/** A window as the service refresh sees it: its document and its command scope. */
export interface ServiceRefreshWindow {
  scope: string;
  window: { isDestroyed(): boolean; reload(): void };
}

export interface ServiceWindowRefreshOptions {
  /** The local client's current verified origin, or undefined with no client. */
  currentOrigin: () => string | undefined;
  windows: () => Iterable<ServiceRefreshWindow>;
  /** The connection a window's scope is bound to now. */
  boundConnectionId: (scope: string) => string | null;
  /** Quitting reloads nothing (the windows are closing). */
  isQuitting: () => boolean;
}

/**
 * Reloads Local windows when a service comes back on a different verified
 * origin. A Local renderer holds its gateway origin for the document's
 * lifetime (`gatewaySnapshot`), so a page left on the old origin would keep
 * talking to a port that may now belong to someone else; its requests there
 * are cancelled (`directTransportBlocked`) until it reloads onto the new one.
 *
 * `record` takes the origin the service started on, before any window loads.
 * `refresh` runs after every service restart and every recovery; a call on the
 * known origin reloads nothing (the page's own stream reconnects there), and
 * with no origin recorded yet it only records one. Remote-bound windows never
 * reload; main relays their events whatever happened to the local service.
 */
export function createServiceWindowRefresh(options: ServiceWindowRefreshOptions): {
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
      let reloaded = 0;
      for (const { scope, window } of options.windows()) {
        if (window.isDestroyed()) continue;
        if (options.boundConnectionId(scope) !== LOCAL_CONNECTION_ID) continue;
        window.reload();
        reloaded++;
      }
      return reloaded;
    },
  };
}
