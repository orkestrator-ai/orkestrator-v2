import { defineLogAreas } from "./define.js";

export const REVIEW_LOG_AREAS = defineLogAreas({
  review: {
    description: "Multi Review workflows: scheduling, graph runs and interactive fix sessions.",
    events: {
      "test-step.run-started":
        "A Multi Review's Test step started a run of the tests its change needs (counts only).",
      "test-step.commit-moved":
        "The branch got a new commit while a Multi Review's Test step ran; the unfinished tests run again.",
      "test-step.no-capacity":
        "A Multi Review's tests did not run, because the machine had no room within the overall limit or they could not start (`cause`; `waiting` counts them); they are queued again by themselves.",
      "test-step.worker-uncertain":
        "The runner of a Multi Review's tests stopped reporting, but it is not certain yet that nothing of it still runs; the step waits and asks again.",
      "test-step.worker-lost":
        "The runner of a Multi Review's tests was gone, or did not answer and was ended; the tests it had not finished run again.",
      "test-step.listing-unavailable":
        "The tests of files that were stopped partway could not be listed (`commands` counts them); those files run again as a whole.",
      "test-step.report-unavailable":
        "The per-test report of one Test step command could not be read; its exit status decides.",
      "test-step.finished":
        "A Multi Review's Test step ended, with its `outcome` and how many entries failed or have no result.",
      "test-step.list-unreadable":
        "An Address Findings turn ended without a usable test list; the Test step uses Orkestrator's own.",
      "fix-tab.publish-failed":
        "A Address Findings request was delivered but its tab could not be opened; the user is told.",
      "graph-run.not-started": "A workflow's graph run did not start.",
      "reconcile.scan-failed": "A reconciliation scan failed; the next scan retries.",
      "graph-engine.unavailable":
        "The graph engine is selected but unavailable, so the bespoke engine runs.",
      "graph-run.cancel-failed":
        "Cancelling a graph run failed; the next pass projects how it ended.",
      "delete.cleanup-failed":
        "A cleanup step after deleting a workflow failed; stale tabs reconcile away on hydration.",
      "fix-session.read-failed": "Reading an interactive Address Findings session's state failed.",
      "fix-outcome.read-failed": "Reading an interactive fix's outcome failed; it stays pending.",
      "fix-usage.read-failed": "Reading an Address Findings session's token usage failed.",
      "result.consume-deferred":
        "Consuming a workflow result failed; it stays staged and is retried.",
      "failure-triage.failed":
        "Classifying a review package's failing tests failed; the package is sealed without the triage and says so.",
      "consolidation.budget-exceeded": {
        description:
          "A panel's reports did not fit one consolidation turn even after optional prose was removed, so consolidation failed before dispatch. Counts only.",
        essential: true,
        fields: {
          reviewers: "number",
          sourceFindings: "number",
          compactBytes: "number",
          maxBytes: "number",
        },
      },
    },
  },
  "pull-request": {
    description: "Pull request monitoring, auto-merge and the `gh` reads behind them.",
    events: {
      "merged-state.persist-failed":
        "A merged pull request's state could not be saved; GitHub stays authoritative and cleanup goes on.",
      "refresh.failed": "A pull request could not be refreshed; the armed flag stands.",
      "arm.track-failed":
        "An armed environment could not be tracked; the monitor's next sync retries.",
      "gh.pr-list-unparseable":
        "`gh pr list` returned nothing that parses. Sizes only, never the output.",
      "monitor.start-failed": "Monitoring could not start for a newly opened pull request.",
      "cleanup-scheduler.missing":
        "A merged pull request was seen, but this runtime has no merge cleanup scheduler.",
      "merge-notice.failed":
        "Telling an environment's open agent tabs that its pull request merged failed; the monitor's next terminal follow-up retries.",
      "merge-notice.send-failed":
        "One open agent tab could not be sent its merged pull request notice (`code`); the notice stays pending for a retry.",
      "checkout.follow-merge-lookup-failed":
        "A merged pull request's project could not be read, so its checkout was not fast-forwarded.",
      "auto-merge.evaluation-failed": "Evaluating an environment for auto-merge failed.",
      "auto-merge.merge-failed":
        "Auto-merge could not merge a pull request; the attempt is held and retried.",
      "auto-merge.resolve-failed":
        "Auto-merge could not launch Resolve for a pull request; the attempt is held and retried.",
      "merge-check.started":
        "The tests a pull request needs before it merges started (`checkId`), after merging the target branch in when `updateTarget` is set.",
      "merge-check.finished":
        "The tests before a merge ended (`outcome`: passed, failed, conflict or blocked; `spared` when GitHub's passed checks took their place).",
      "merge-check.held":
        "The tests before a merge cannot go on (a busy or changed workspace, GitHub or the test runner); they are tried again later (`holds` in a row).",
      "merge-check.pass-failed":
        "One pass of the tests before a merge failed; it is tried again a few times.",
      "merge-check.compare-failed":
        "The target branch could not be compared with a pull request; it is merged in and the affected tests run again.",
      "merge-check.result-failed":
        "How a pull request was tested could not be stored; the next change tries again.",
      "test-step.run-started":
        "A run of listed tests started before a merge (`commands`, `entries`).",
      "test-step.commit-moved":
        "The commit changed while tests ran before a merge, so their results do not count and they run again.",
      "test-step.no-capacity":
        "The tests before a merge did not run, because the machine had no room within the overall limit or they could not start (`cause`); the merge stays held and they are queued again.",
      "test-step.worker-uncertain":
        "The runner of tests before a merge stopped reporting, but it is not certain yet that nothing of it still runs; the step waits and asks again.",
      "test-step.worker-lost":
        "The runner of tests before a merge was gone, or did not answer and was ended; the tests it had not finished run again.",
      "test-step.listing-unavailable":
        "The tests of files that were stopped partway could not be listed (`commands` counts them); those files run again as a whole.",
      "test-step.report-unavailable":
        "One command's per-test results could not be read before a merge; its exit status still decides.",
      "monitor.awaiting-pr-failed":
        "Looking for environments whose build stopped before it had a pull request failed.",
      "monitor.detection-failed": "Checking an environment for its pull request failed.",
      "monitor.detection-admission-failed":
        "A pull request check could not be admitted to the work pool.",
      "monitor.terminal-repair-failed":
        "Repairing a merged or closed pull request's side effects failed.",
      "monitor.terminal-resume-failed":
        "Resuming a merged or closed pull request's side effects failed.",
      "monitor.stale-reading-ignored":
        "A non-merged reading (`state`) for a pull request already merged was ignored as stale.",
      "monitor.state-persist-failed": "A pull request's observed state could not be saved.",
      "monitor.opener-lookup-failed":
        "Which agent tab opened a newly found pull request could not be looked up; it is saved without.",
      "monitor.state-clear-failed": "A pull request's saved state could not be cleared.",
      "monitor.task-reconcile-failed":
        "Updating the Kanban task of a merged or closed (`state`) pull request failed.",
      "monitor.task-store-failed": "A pull request could not be recorded on its Kanban task.",
      "monitor.merged-tickets-closed":
        "The startup sweep moved Kanban tickets whose pull request had merged to done (`count`).",
      "monitor.merged-tickets-close-failed":
        "The startup sweep closing Kanban tickets whose pull request merged failed; the next backend start retries.",
      "monitor.emit-failed": "A pull request monitor event could not be emitted to its sink.",
      "branch-cleanup.kept":
        "A merge or cleanup kept a pull request's head branch because it is not the branch created for the environment (`reason`).",
    },
  },
});
