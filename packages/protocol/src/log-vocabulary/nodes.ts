import { defineLogAreas } from "./define.js";

export const NODES_LOG_AREAS = defineLogAreas({
  nodes: {
    description: "Command nodes: links, handovers, leaf mail, ticket sync and project copies.",
    events: {
      "actions.deletion-unsaved": "An approved deletion ended, but its record could not be saved.",
      "actions.resume-failed": "Approved actions could not be resumed; a later pass retries.",
      "project-copy.notify-failed": "The coordinator could not be told a project copy finished.",
      "mail.return-deferred":
        "The leaf refused returned mail; it remains queued for retry. Logged for its 1st, 2nd, 4th, 8th... failure (`failures`) and for a new kind of error.",
      "notices.take-back-failed": "A notice for this node's coordinator stayed in the outbox.",
      "notice.collected-retired":
        "A detached controller owned a notice with ambiguous delivery; retired without redelivery.",
      "mail.delivery-deferred":
        "Leaf mail could not reach a coordinator yet. Logged for an item's 1st, 2nd, 4th, 8th... failure (`failures`) and for a new kind of error, not for each retry.",
      "mail.notice-given-up":
        "An account-switch notice from a leaf could not be delivered for a day and was dropped; nobody waits for it.",
      "mail.settle-failed":
        "Delivery records of mail a leaf has dropped could not be released; the next collection tries again.",
      "mail.home-report-refused":
        "Orkestrator will never accept a leaf's project update (its handoff ended or its conversation was replaced); the item left the outbox.",
      "command.post-step-failed": "A step after a routed command failed.",
      "seed-files.incomplete": "Seed files for a leaf environment were not all copied.",
      "file-transfers.limit-unread":
        "The speed limit for file transfers could not be read; the one in effect stays.",
      "file-transfers.resume-failed":
        "File transfers a restart interrupted could not be read; they stay as they are until the next start.",
      "file-sync.finished":
        "The user synced a file across machines; counts of each outcome only, never paths or content.",
      "home-status.attempt-failed":
        "Handing a status question to a project coordinator failed here; the question stays recorded and is retried.",
      "home-status.advance-failed":
        "The next status questions could not be started; the due job retries.",
      "home-status.settle-failed":
        "A finished status question's combined update could not be handed to Agent Mail; it is kept and retried. Logged once until a pass succeeds.",
      "contact.record-failed": "The latest controller contact could not be recorded.",
      "controller.link-replacement-refused":
        "An attach for an already attached controller offered a different link proof; the bound link was kept.",
      "link.auto-repaired":
        "This command node replaced an old temporary link proof on a node by itself; the user is told once.",
      "link.auto-repair-held":
        "A node with an old temporary link proof was not repaired by itself; `reason` says what the user has to decide about. Repair link stays.",
      "link.auto-repair-failed":
        "Repairing a node's link by itself failed. It is not tried again once the node was asked to let go of its proof; Repair link stays.",
      "link.auto-repair-unread":
        "A node accepted its link again after this command node repaired it by itself, but its logs could not be read to check that.",
      "link.auto-repair-notice-failed":
        "A node's link was repaired by itself, but the notice for the user could not be saved.",
      "settings.send-failed": "Settings could not be sent to a node.",
      "worker-github.cleanup-failed":
        "A portable worker could not clear the GitHub login of a detached command node; the next detach request or startup retries.",
      "verification.record-failed": "A node verification could not be recorded.",
      "profile.record-failed": "A node profile could not be recorded.",
      "detach.unconfirmed": "A forgotten node has not confirmed the detach yet.",
      "grant.scope-disagreement":
        "Debug only, for one release: the grant allow-list and the old deny-lists disagree on a command.",
      "grant.revocation-listener-failed":
        "A connection could not be told its client grant was removed; the grant is still gone.",
      "handover.recovery-pending": "Command handover recovery is still pending.",
      "handover.capabilities-release-failed":
        "The old command node could not record that its capability authority moved; it stays non-authoritative.",
      "ticket-sync.work-record-failed":
        "A remote build started but its ticket work location could not be saved.",
      "ticket-sync.failed": "A Kanban sync with a node failed; it is retried.",
      "ticket-sync.unknown-project":
        "A node sent ticket changes for a project this machine does not list, and its project store could not be read to confirm the project was removed; the changes stay queued on the node.",
      "ticket-sync.removed-project-dropped":
        "A node's queued ticket changes for a project removed here were dropped and acknowledged; `dropped` counts them, and the node was told to keep its copies as its own.",
      "notes-sync.failed": "A project notes sync with a node failed; it is retried.",
      "notes-sync.older-node":
        "A node does not know project notes sync; it is sent nothing and keeps its own notes until it is updated.",
      "notes-sync.conflict":
        "This machine and a node had both changed a project's notes; this machine's stay current and the node's were kept as a version (`nodeId`, `projectId`).",
      "notes-sync.too-long":
        "A project's notes are too long to send between machines, so each keeps its own (`nodeId`, `projectId`).",
      "ticket-sync.forget-failed": "A detached command node's ticket copies could not be released.",
      "usage-sync.failed":
        "Sharing usage readings with a node failed; the next reading or reconnect retries.",
      "fleet-update.requested":
        "The update policy asked an older leaf to install the command node's version.",
      "fleet-update.failed": "The update policy could not read or update a leaf; it retries later.",
      "fleet-update.policy-load-failed": "The stored update policy could not be read; it is off.",
    },
  },
});
