import { defineLogAreas, ESSENTIAL_ERROR_FIELDS, THROTTLE_LOG_EVENTS } from "./define.js";

export const STORAGE_LOG_AREAS = defineLogAreas({
  storage: {
    description: "The SQLite-backed stores, their snapshots and imports from older formats.",
    events: {
      "environment.interaction-record-failed":
        "A successful user action could not be recorded for project ordering.",
      "usage.environment-label-failed":
        "Usage labels could not be retained for a removed environment; deletion continues.",
      "migration.failed": {
        description:
          "The database could not be brought to this build's schema, so it did not open; `step` says whether the safety copy or the migration itself failed.",
        essential: true,
        fields: {
          fromVersion: "number",
          toVersion: "number",
          step: "label",
          ...ESSENTIAL_ERROR_FIELDS,
        },
      },
      "snapshot.integrity-failed": {
        description: "A database snapshot failed its integrity check and was discarded.",
        essential: true,
        fields: {},
      },
      "snapshot.skipped-low-disk":
        "The hourly database snapshot was skipped because the disk lacks room; `retryAt` says when it tries again.",
      "snapshot.failed-database-purge-failed":
        "A database kept after a failed service update is past its age limit but could not be deleted; the next purge retries.",
      "snapshot.failed": {
        description:
          "The hourly database snapshot failed; `retryAt` says when it tries again, if known.",
        essential: true,
        fields: { retryAt: "label", ...ESSENTIAL_ERROR_FIELDS },
      },
      "listener.attention-failed":
        "An environment attention listener threw; the committed mutation stands.",
      "listener.change-failed": "A resource change listener threw; the committed mutation stands.",
      "kanban.image-cleanup-failed":
        "An orphaned Kanban image could not be removed after its retries; it is safe to remove later.",
      "kanban.removal-image-cleanup-pending":
        "A removed project's ticket image files could not all be unlinked; they stay journaled and the removal fails so a retry finishes them.",
      "kanban.delivery-sidecar-cleanup-failed":
        "A removed project's deleted-ticket delivery sidecars could not all be removed; the removal fails so a retry finishes them.",
      "kanban.removed-project-sweep-skipped":
        "Steps of the startup sweep for rows of projects removed before removal deleted their content were refused or failed (`steps` names them, e.g. an unreadable store); their rows stay for the next start.",
      "removed-project-sweep.removed":
        "The startup sweep deleted rows that removed projects or deleted pipelines had left behind; the fields are counts by kind.",
      "removed-project-sweep.refused":
        "The startup sweep for removed projects' rows did not run because the projects store could not be read completely; nothing was deleted and the next start tries again.",
      "nodes.entries-dropped": "Unreadable node registry entries were ignored.",
      "preview-identity.reminted":
        "The data directory moved or was copied, so previews get a new backend identity.",
      "preview-settings.invalid": "Invalid preview settings disabled transport and relay.",
      "machine-profile.invalid":
        "The stored machine profile was invalid and the default was restored.",
      "permission-rules.cleanup-failed":
        "A deleted project's permission rules could not be removed.",
      "project.remove-announce-failed":
        "A removed project's change announcement failed; clients pick up the removal on their next read.",
      "graph-editor.cleanup-failed":
        "The graph recovery drafts of a deleted project's environments could not be removed.",
      "retired.turn-cleanup-pending":
        "Cleanup of a retired Looped Review turn did not finish and stays pending.",
      "handoffs.prune-failed":
        "Pruning agent handoffs that nothing references failed; a later prune retries.",
      "desktop-connections.malformed":
        "Stored desktop connection settings were malformed, so the local connection is used.",
      "config.restrict-mode-failed":
        "A config file holding provider secrets could not be set to owner-only; the backend carries on.",
      "legacy-json.moved":
        "JSON store files written after the SQLite migration were archived, not imported.",
      "legacy-json.archive-failed": "Imported JSON store files could not be archived.",
      "multi-review-owners.backfill-failed":
        "Multi Review ownership could not be indexed at open. Listings also read unowned rows until the next open retries.",
      "compose-draft-owners.backfill-failed":
        "Compose drafts could not be indexed by owner at open. Owner-scoped draft reads also read unowned rows until the next open retries.",
      "native-session-owners.backfill-failed":
        "Native-session rows could not be given their environment as owner at open; an environment delete then parses those rows instead, and the next open retries.",
      "lease.timed-out":
        "A waiter gave up on a lease; `lease` and `family` name it, `holderAgeMs` is the time since its holder's last heartbeat (null when the holder had just gone), `waitedMs` how long the waiter waited.",
      "lease.heartbeat-failed":
        "A held lease's heartbeat failed, which shortens the lease; the next one retries.",
      "scrub.checkpoint-failed":
        "Deleted content could not be scrubbed from the WAL yet because the truncating checkpoint failed or a reader held an older snapshot; it is retried without waiting until it succeeds.",
      "project-notes.coordinator-save":
        "A project coordinator saved the project's notes in a turn the user started; `saved` is false when the revision it had read was stale (`revision`, `chars`).",
      "project-notes.read-failed":
        "The project's notes could not be read for a prompt, or to keep them ready for a compaction (`projectId` or `environmentId`). The prompt went out without them, and what the session holds for a compaction stayed as it was; the next read that works gives the current ones. Error class only.",
      "work-history.record-failed":
        "The summary of a finished or deleted build or Multi Review could not be stored (`kind`, `workId`). The save or deletion went on; the hourly sweep tries again while its record still exists.",
      "kept-test-output.read-failed":
        "The end of a test command's output could not be read for the kept test results (`environmentId`, `runId`); the counts are kept and the output shows as unavailable.",
      "kept-test-output.write-failed":
        "Output that was read for the kept test results could not be stored (`environmentId`, `runId`); the next save of the build or Multi Review asks for it again.",
      "checkpoint.background-failed":
        "The worker thread that checkpoints a database's WAL off the event loop could not start or failed (`database`, and `reason`: `worker-unavailable`, `worker-error`, `open-failed`, `checkpoint-failed`, with SQLite's `code`); that connection checkpoints in its own commits again until the backend restarts.",
      "checkpoint.threshold-failed":
        "A connection's `wal_autocheckpoint` could not be changed when its background checkpoint worker started, stopped or failed (`database`, `pages`, SQLite's `code`), typically because its file was removed before it was closed; the connection is skipped and the others are still updated.",
      "upkeep.vacuum-failed": "Periodic page reclamation failed; the next upkeep pass retries.",
      "upkeep.finished":
        "One periodic upkeep pass ended: `optimizeMs` is how long refreshing planner statistics held the event loop, `released` and `left` the free pages returned and still free, `releaseMs` the release child's run and `stop` why it ended (`done`, `budget`, `busy`, `no-progress`, `slow-step`, `not-incremental`, `no-free-pages`, `failed`).",
      "operation.slow": {
        description:
          "A synchronous SQLite call or transaction held the event loop for at least 250 ms. `database` is `main` or `ledger`, `op` the statement kind or `transaction`, `table` its table (a transaction's slowest statement's), `durationMs` the whole call; a transaction adds `mode`, `beginMs` (waiting for the write lock), `sqlMs` (its statements) and `commitMs`. `busy` means the busy timeout ran out. Repeats of one series within 10 s are folded into the next line.",
        essential: true,
        fields: {
          database: "label",
          op: "label",
          table: "label",
          mode: "label",
          durationMs: "number",
          beginMs: "number",
          sqlMs: "number",
          commitMs: "number",
          busy: "boolean",
          folded: "number",
          foldedMaxMs: "number",
        },
      },
      "optimize.failed":
        "Refreshing the query planner's statistics failed; queries still run and the next check retries.",
      "ledger.moved":
        "The change-tracking ledger was moved out of the main database into its own file; `rows` and `durationMs` say how much and how long.",
      "snapshot.top-tables-failed":
        "The sampled table sizes from a finished snapshot could not be saved; the snapshot stands and the next one retries.",
      "snapshot.ledger-skipped":
        "The daily change-tracking ledger snapshot was skipped because the disk or the snapshot budget lacks room; `retryAt` says when it tries again.",
      "snapshot.ledger-failed":
        "The daily change-tracking ledger snapshot failed; `retryAt` says when it tries again, if known.",
      ...THROTTLE_LOG_EVENTS,
    },
  },
});
