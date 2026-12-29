import { defineLogAreas, THROTTLE_LOG_EVENTS } from "./define.js";

export const BACKEND_LOG_AREAS = defineLogAreas({
  "build.pipeline": {
    description: "Build delivery, ticket reconciliation and persisted pipeline recovery.",
    events: {
      "delivery-policy.failed":
        "A ticket delivery edit could not be reconciled with the running build.",
      "criteria.failed": "Verify could not record criterion results on the ticket.",
      "transcript-maintenance.failed": "Pipeline transcript maintenance failed.",
      "hydrate.failed": "The renderer could not load the authoritative pipeline snapshot.",
    },
  },
  "backend.activity": {
    description: "The backend's recurring activity and maintenance jobs.",
    events: {
      "job.failed": "One pass of the job named in `scope` failed; its next pass retries.",

      ...THROTTLE_LOG_EVENTS,
    },
  },
  backend: {
    description: "The backend process: startup, background notices and shutdown.",
    events: {
      starting: {
        description:
          "The backend process is starting. `hostRestartDetection` marks support for classifying a previous run as stopped by a host reboot.",
        essential: true,
        fields: { version: "label", hostRestartDetection: "boolean" },
      },
      "ssh-socket.resolved": "An SSH agent socket was found.",
      "ssh-socket.missing": "No usable SSH agent socket was found.",
      "standalone-updater.mismatch":
        "--standalone-updater does not match --data-dir, so self-update is off.",
      "remote-access.controller-key-unusable":
        "The desktop announced a Remote access controller key but sent no usable one, so this run uses a new key.",
      "instance.publish-failed": "The instance descriptor could not be published.",
      "instance.republish-failed":
        "The instance descriptor could not be republished; a later pass retries.",
      "instance.served-marker-failed":
        "The record that this backend became ready could not be written for the service launcher, which then relies on seeing the instance descriptor.",
      "parent.exited": "The parent process exited, so local servers are shutting down.",
      "ownership.stale-descriptor-unconfirmed":
        "A leftover instance descriptor names a live pid whose identity could not be confirmed; it is treated as stale and startup continues under the ownership lock.",
      "push.observe-event-failed":
        "The push layer threw while looking at an emitted event; the event was already delivered.",
      "startup.step-failed":
        "One part of startup failed and the backend carried on; `step` says which.",
      "planned-stop.read-failed":
        "The record of the previous stop could not be read, so turns it cut off are told as failures.",
      "planned-stop.write-failed":
        "The record that this stop was asked for could not be written, so the next start tells the turns it cut off as failures.",
      "startup.upgrade-marker-failed":
        "The service launcher could not be told that a database is being upgraded, so it applies its normal startup limit.",
      "startup.failed":
        "Startup failed; the backend released what it had started and exits with code 1.",
      "startup.setup-fence-failed": "An environment's interrupted setup could not be fenced.",
      "startup.setup-adopt-failed": "An environment's pending setup could not be adopted.",
      "startup.deletion-pending":
        "An interrupted environment deletion stays pending. Its owning step logged the detail.",
      "startup.looped-review-pending": "Cleanup of the retired Looped Review stays pending.",
      "notice.failed": "A background notice after a turn or prompt failed; `step` says which.",
      "read.slow": "Owning gateway read phases and encoded bytes.",
      "relay.slow": "Command node invoke forwarding and compression.",
      "command.slow":
        "A registered command took at least 2 s to settle, or its synchronous part held the event loop for at least 250 ms (then at warn): `command`, `durationMs`, `syncMs` and `outcome`. Repeats of one command within a minute are folded into the next line.",
      "artifacts.live-unavailable": "Live interactive artifacts are unavailable.",
      "previous-run": {
        description:
          "This start read how the previous run ended: `outcome` is `clean` when it reached the end of shutdown, `host-restarted` when it did not and the host booted after its last health row (a power loss, freeze or forced restart), and `crashed` otherwise; `ranForMs` is its length and `lastSeenAgoMs` the time since its last health row.",
        essential: true,
        fields: { outcome: "label", ranForMs: "number", lastSeenAgoMs: "number" },
      },
      "health.write-failed":
        "A health summary row could not be written or read; the next sample retries.",
      "shutdown.step-failed":
        "One part of shutdown failed and the rest went on; `step` says which.",
      "shutdown.signal-received": {
        description:
          "A signal started shutdown, which tells a clean quit from the backend being killed.",
        essential: true,
        fields: { signal: "label" },
      },
      "shutdown.finished": {
        description: "Shutdown finished, and the process exits with `code`.",
        essential: true,
        fields: { code: "number" },
      },
      "port-policy.second-backend":
        "Another backend serves the default data directory, so this one avoids its ports.",
      "port-policy.serve-on-free-port":
        "--tailscale-serve is on a free gateway port; pass --port with --strict-gateway-port to keep one.",
    },
  },
});
