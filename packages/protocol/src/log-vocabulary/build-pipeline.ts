import { defineLogAreas } from "./define.js";

export const BUILD_PIPELINE_LOG_AREAS = defineLogAreas({
  "build-pipeline": {
    description: "Build pipelines: their supervision, stages, transcripts and sidebar state.",
    events: {
      "github-comment.failed":
        "Posting a GitHub-issue build's queued completion comment failed; the reason is logged and it is retried later.",
      "github-comment.queue-failed":
        "The queue of GitHub completion comments could not be read or drained; it is retried later.",
      "github-comment.status-failed":
        "A queued GitHub completion comment was posted but its build pipeline could not be updated to say so; it is retried later.",
      "sidebar.reconcile-failed": "Sidebar activity for pipelines could not be reconciled.",
      "sidebar.update-failed": "The sidebar could not be updated for one pipeline.",
      "result.consume-deferred":
        "Consuming a stage's workflow result failed; it stays staged and is retried.",
      "review.prompt-reads":
        "A review fan-out pass built or tried to build reviewer prompts; how many it built, and how often building them read the review instruction and project notes, failed reads included. Counts only.",
      "consolidation.consume-deferred":
        "Consuming a review consolidation result failed; it stays pending and is retried.",
      "dispatch.prepare-failed":
        "Attaching the agent before dispatch failed; the prompt request does the same work and answers authoritatively.",
      "interaction.resolved": "A human interaction on a pipeline stage resolved. Metadata only.",
      "user-message.background-send-refused":
        "The bridge refused a queued user message during a background wait; it stays queued and is retried.",
      "transcripts.migrated": "A transcript migration pass moved stage transcripts; counts only.",
      "transcripts.maintenance-failed":
        "Migrating or sweeping stage transcripts failed; the next start retries.",
      "restore.skipped": "A pipeline could not be restored at startup and was skipped.",
      "criteria.record-failed": "Acceptance criteria results could not be recorded on the ticket.",
      "criteria.snapshot-missing":
        "A build linked to a ticket with acceptance criteria started from a snapshot that lists none, so Verify has no criteria to judge. Counts only.",
      "long-check.start-failed":
        "Starting a long check on the environment's validation worker failed; the supervisor retries the start.",
      "long-check.poll-failed":
        "Reading a long check's status failed; repeated failures settle it as an error.",
      "long-check.cancel-failed": "A long check could not be cancelled when its pipeline stopped.",
      "long-check.comment-failed":
        "A settled long check's result could not be written on the ticket; it is retried a few times.",
      "start.failed":
        "A build already answered as recorded could not finish starting; the pipeline holds the failure.",
      "network-preference.save-failed":
        "The network access chosen for a new build could not be remembered for its project; the build still runs.",
      "completion-notes.publish-failed":
        "A finished pipeline's notes tab could not be added to the layout; the run stays complete.",
      "step.retry-waiting":
        "A provider stopped a build's step for a reason that can pass; the step is tried again after the logged delay.",
      "step.account-continued":
        "A build whose step stopped on a signed-out account went on by itself: its machine has another login to use.",
      "step.login-unread":
        "The login a waiting build step would use could not be read; it is asked for again.",
      "workspace.waiting": "A pipeline is waiting for its workspace; written once per reason.",
      "ticket-launch-relay.answer-failed":
        "A command node could not answer a leaf's relayed ticket launch; the leaf hands it out again on reconnect.",
      "rewind.pending": "A pipeline's code rewind has not finished; written once per reason.",
      "kanban.status-failed":
        "A restarted pipeline's Kanban status could not be set; it retries shortly.",
      "kanban.environment-deleted-read-failed":
        "The pipelines of an environment being deleted could not be read, so their tickets keep their columns.",
      "kanban.environment-deleted-update-failed":
        "The ticket of a pipeline whose environment was deleted could not be moved; the deletion goes on.",
      "test-step.run-started":
        "A build's Test step started a run of the tests its change needs (counts only).",
      "test-step.commit-moved":
        "The branch got a new commit while a build's Test step ran; the unfinished tests run again.",
      "test-step.worker-uncertain":
        "The runner of a build's tests stopped reporting, but it is not certain yet that nothing of it still runs; the step waits and asks again.",
      "test-step.worker-lost":
        "The runner of a build's tests was gone, or did not answer and was ended; the tests it had not finished run again.",
      "test-step.no-capacity":
        "A build's tests did not run, because the machine had no room within the overall limit or they could not start (`cause`; `waiting` counts them); they are queued again by themselves.",
      "test-step.listing-unavailable":
        "The tests of files that were stopped partway could not be listed (`commands` counts them); those files run again as a whole.",
      "test-step.report-unavailable":
        "The per-test report of one Test step command could not be read; its exit status decides.",
      "usage.read-failed": "Reading a stage session's token usage failed.",
      "delivery-git.failed":
        "A Git command that checks a pipeline's publication or local conflict resolution failed; the stage fails with a fixed message and the first sanitized line of Git's error is logged.",
      "checkpoint.deferred":
        "A stage transcript checkpoint could not be written yet; the provider's history stands.",
      "checkpoint.not-committed":
        "A stage transcript checkpoint was reverted in the commit that should have kept it.",
      "worker-mail.claim-failed":
        "Mail queued for a worker could not be claimed at its turn end; it stays queued.",
      "legacy-transcript.deferred":
        "Moving a legacy inline transcript failed; the inline body stays readable.",
    },
  },
});
