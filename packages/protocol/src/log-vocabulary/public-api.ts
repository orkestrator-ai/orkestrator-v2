import { defineLogAreas } from "./define.js";

export const PUBLIC_API_LOG_AREAS = defineLogAreas({
  "public-api": {
    description: "The public CLI's operations: their outcomes, reconciliation and exec workers.",
    events: {
      "outcome.record-failed":
        "A background operation's outcome could not be recorded; reconciliation settles it.",
      "goal-checks.stop-failed": "Goal checks could not be stopped.",
      "exec.list-failed": "Exec workers could not be listed.",
      "exec.cancel-failed": "An exec could not be cancelled.",
      "goal-workers.list-failed": "Goal check workers could not be listed.",
      "operation.reconcile-failed": "Reconciling one operation failed; the next pass retries.",
      "reconcile.pass-failed": "A reconciliation pass failed; the next one retries.",
      "pr-monitor.watch-failed":
        "A Create PR run's pull-request monitor watch failed; the run's next observation retries it.",
      "project-remove.environment-failed":
        "A reviewed project removal could not delete one environment; the project is kept and the operation is partial.",
      "project-remove.project-changed":
        "A reviewed project removal stopped because the project was edited after its review; the project is kept.",
      "project-remove.fence-failed":
        "A project removal could not write its removal fence; nothing was removed.",
      "project-remove.cleanup-failed":
        "A project removal's cleanup failed before the registration was deleted; the project is kept.",
      "project-remove.failed":
        "A project removal failed; its record keeps fixed text and this event carries the cause.",
      "settings-save.failed":
        "A settings save failed unexpectedly; its record keeps fixed text and this event carries the cause.",
      "settings-save.start-failed":
        "A settings save could not record that it started; nothing ran and it is settled as failed.",
      "environment-work.failed":
        "An owner-managed environment launch or lifecycle step failed; its receipt keeps a bounded message and this event carries the cause.",
      "environment-work.settle-failed":
        "A stop could not settle an earlier start's pending setup; the reconciler retries.",
    },
  },
});
