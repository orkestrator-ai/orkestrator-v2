import { defineLogAreas } from "./define.js";

export const GATEWAY_LOG_AREAS = defineLogAreas({
  gateway: {
    description: "The gateway other devices, browsers and the desktop connect through.",
    events: {
      "remote.start-failed": "The desktop could not start the remote gateway.",
      "remote.stop-failed": "The desktop could not stop the remote gateway cleanly.",
      disabled: "The gateway is disabled by its environment variable.",
      "tailscale.no-address": "No Tailscale address was found, so the gateway did not start.",
      "tailscale.no-address-fallback":
        "No Tailscale address was found, so the gateway binds its fallback address.",
      "control.listening": "The backend control listener is up.",
      "browser.listening": "The browser listener is up.",
      "browser.unavailable":
        "The browser listener could not start; control remains if started, or loopback is attempted.",
      "browser.unavailable-degraded":
        "No browser listener was started (`reason=no-tailscale-address`); control remains if started, or loopback is attempted.",
      "loopback.listening": "The loopback client listener is up.",
      "loopback.unavailable": "The loopback client listener could not start.",
      "portable-pairing.not-recorded":
        "A portable worker could not note on its volume that its token was redeemed; the next ork-worker run offers a new code.",
      "auth-token.stored": "The gateway token's file was written. The path only, never the token.",
      "auth-token.persist-failed": "The gateway token could not be saved.",
      "auth-guess.throttled":
        "A listener saw enough different wrong tokens that it now pauses new ones. Never the values.",
      "host.refused":
        "A request named a host this gateway does not answer to. Logged once per name, up to a limit.",
      "port.fallback": "The preferred port was taken, so a nearby one is used.",
      "port.fallback-distant":
        "The preferred port and those nearby were taken, so another is used.",
      "request-auth.fallback":
        "A desktop request-auth hook failed closed. Phase only; no request or error content.",
      "request.failed": "A gateway request failed. Throttled: repeats are counted, not written.",
      "websocket.upgrade-failed": "A WebSocket upgrade failed.",
      "events.client-dropped":
        "An event-stream client buffered too much and was dropped; it reconnects and refetches.",
      "proxy.client-disconnected": "A proxy client went away, so its upstream request was aborted.",
      "traffic.burst":
        "Connections or requests spiked. Counts by source address, route class, client family, listener and registered invoke command; never request content.",
      "throttle.suppressed":
        "Repeats of the throttled `site` were counted over a window, not written.",
      "throttle.recovered": "The throttled `site` succeeded again, so its fault has cleared.",
      "throttle.evicted":
        "The tracked-key limit dropped the `site`, so no recovered line follows unless it fails again.",
      "static.precompress.ready":
        "The web client's compressed siblings for this build are on disk and served. File count only.",
      "static.precompress.over-bounds":
        "The web client is over a file-count or byte bound, so its siblings are not generated and assets are compressed on the fly.",
      "static.precompress.failed":
        "Generating the web client's compressed siblings failed; assets are compressed on the fly until the next start. Error class only.",
    },
  },
  "gateway.terminal": {
    description: "The gateway's terminal WebSocket.",
    events: {
      "upgrade-rejected": "A terminal WebSocket upgrade was refused.",
      "socket-error": "A terminal WebSocket reported an error.",
      "subscription-failed": "A terminal subscription failed.",
      "operation-failed":
        "A terminal operation failed. Fixed text: the operation can hold terminal input.",
      "size-release-failed":
        "A closed terminal WebSocket could not give up its client's size ownership; the lease still lapses.",
    },
  },
  "gateway.tailscale": {
    description: "Tailscale Serve for desktop web access and a standalone backend.",
    events: {
      "web-access.disable-failed": "Desktop web access could not be turned off.",
      "web-access.enable-failed": "Desktop web access could not be turned on.",
      "web-access.cleanup-failed": "Cleaning up after a failed enable also failed.",
      "web-access.reset-failed": "Desktop web access could not be reset.",
      "startup.init-failed": "Desktop web access could not be initialized at startup.",
      available: "Tailscale Serve is publishing the gateway.",
    },
  },
});
