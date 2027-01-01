import { defineLogAreas, THROTTLE_LOG_EVENTS } from "./define.js";

export const NATIVE_AGENT_LOG_AREAS = defineLogAreas({
  "native-agent": {
    description: "Native agent sessions and what the backend reads from their bridges.",
    events: {
      "project-notes.hand-over-failed":
        "The project notes for a session's next compaction could not be handed to its provider; the next prompt carries them. Error class only.",
      "session.bridge-replaced-for-policy":
        "An idle bridge was stopped so a resume could apply the user's wider execution policy.",
      "catalogue.outdated-bridge":
        "A bridge predates the command catalogue, so its commands stay unavailable.",
      "handoff.summary-read-failed":
        "Change summaries could not be read for a handoff, so the carrier says they are unmeasured.",
      "handoff.consume-failed": "A delivered handoff could not be marked consumed.",
      "job.pr-refresh-rollback-failed": "Rolling back a pull request refresh for a job failed.",
      "job.resend-queue-failed": "A resend could not be queued for a job.",
      "job.pipeline-resolve-adoption-failed":
        "A build pipeline's conflict-resolution session could not be opened as the Resolve tab; a new tab is used.",
      "interaction.requests-dropped": "Interaction requests that could not be mapped were dropped.",
      "human-prompt.listener-failed": "A human prompt listener threw; the others still run.",
      "question.attention-record-failed":
        "Attention for an async question could not be recorded; the transcript stays readable.",
      "activity.reconcile-failed":
        "Reconciling an environment's activity failed. Error class only.",
      "activity.persist-failed": "An environment's activity could not be saved.",
      "pr-refresh.schedule-failed":
        "A pull request refresh after completion could not be scheduled.",
      "launch.startup-failed": "A startup launch failed; it retries unless `permanent`.",
      "queue.failing":
        "A native prompt queue keeps failing. The key and reason only, never the prompt.",
      "provider.retire-failed": "Retiring an obsolete provider failed.",
      "workflow-result.store-unavailable":
        "The workflow result store is unavailable, so the provider's result is used.",
      "catalogue.refresh-failed": "A provider's command catalogue could not be refreshed.",
      "dispatch.capability-plugins-failed":
        "A Claude session's private capability plugin (Agent Capabilities) could not be produced for a turn; the turn is refused.",
      "dispatch.accepted-by-retired-runtime":
        "A send acknowledged after its runtime restarted stays dispatched but is not shown as working.",
      "dispatch.attach-failed":
        "Attaching an agent before dispatch failed; the prompt request answers authoritatively.",
      "coordinator-context.ack-failed": "Coordinator repository context could not be acknowledged.",
      "coordinator-turn.restore-failed":
        "The running coordinator turn's record could not be restored after a busy agent refused a prompt.",
      "naming.prepare-failed":
        "First-prompt naming could not be prepared; the prompt still goes ahead.",
      "interrupt.persist-failed":
        "A turn interrupt could not be saved, so automatic publication stays fenced.",
      "resume.close-replaced-failed": "The session a resume replaced could not be closed.",
      "sign-in.check-failed": "A turn could not be checked for a login refusal.",
      "sign-in.resend-failed": "Sending refused prompts after sign-in failed.",
      "sign-in.prompt-resend-failed":
        "One refused prompt could not be sent again after sign-in. Error class only.",
      "sign-in.deferred-resend-failed":
        "A resend held back by a focused draft failed after release; retried when nothing was taken. Error class only.",
      "shutdown.checkpoints-skipped":
        "Shutdown skipped display-tail checkpoints; provider history stays authoritative. Count only.",
      "turn-recovery.failed": "Recovering an incomplete turn failed.",
      "turn-recovery.exhausted":
        "A turn failed again after automatic recovery and is left for the user.",
      "turn-recovery.retrying":
        "An incomplete or provider-failed turn is being retried automatically.",
      "usage-limit.notice-failed": "A usage-limit stop's outcome could not be read for its notice.",
      "usage-limit.resend-failed":
        "Resending after a usage limit failed. An unknown send stays in the journal.",
      "usage-limit.resumed": "A turn a usage limit stopped was continued after the reset.",
      "usage-limit.resume-refused":
        "Continuing a turn after its usage limit reset was refused. Nothing was sent; it is retried a few times.",
      "usage-limit.resume-failed":
        "Checking or continuing a stopped turn failed; the next look retries. Error class only.",
      "usage-limit.resume-check-failed":
        "Looking over the pending resumes failed; the next look retries. Error class only.",
      "usage-limit.resume-load-failed":
        "The resumes an earlier process left pending could not be read; a later look retries. Error class only.",
      "title.strategy-failed":
        "A session title strategy failed, so the next is tried. Content-free: the error can quote the prompt.",
      "steer.qualification-failed":
        "A bridge's steer qualification failed or answered non-OK, so steering is not offered. Agent and status code or error class only.",
      "steer.reading-unavailable":
        "Whether the agent has read an accepted steer could not be asked; it is asked again. Identifiers and error class only.",
      "steer.capability-cleared":
        "A projection cleared `actions.steer` because its bridge did not qualify. Identifiers and turn status only.",
      "queue.turn-not-running":
        "A projection holds queued prompts while its turn is not `running`; once per change of phase. Identifiers, phase and queue length only.",
      ...THROTTLE_LOG_EVENTS,
    },
  },
  "native-agent.goal": {
    description: "The /goal loop: advancing goals and their verifiers.",
    events: {
      "advance.failed": "A goal could not advance; the next sweep retries.",
      "attention.record-failed": "Attention for a goal could not be recorded.",
      "turn-end.settle-failed": "Turn-end work for a goal could not be settled.",
      "verifier.finish-failed":
        "A verifier failed to finish; the goal stays verifying, so the next sweep runs it again.",
      "verifier.stop-failed": "An earlier verifier could not be stopped.",
      "recover.failed": "Goals could not be recovered at startup.",
      "context-generation.read-failed":
        "The provider's context generation could not be read, so the full goal carrier is sent.",
    },
  },
  "native-agent.subork": {
    description: "Suborks: the ask_agents calls a native agent makes. Content-free.",
    events: {
      "pass.failed": "A pass over a call failed, so a later pass retries. Counts only.",
      "delivery.failed":
        "A call's answers could not be placed in the caller's mailbox yet. Error class only.",
      "retention.failed": "An old call could not be removed.",
      "sweep.failed": "A running call's caller could not be checked; the next sweep looks again.",
    },
  },
  "native-agent.opencode": {
    description: "The OpenCode provider: its request monitor, retries and agent tools.",
    events: {
      "retry.abort-failed": "Aborting an automatic retry failed. Error class only.",
      "retry.abort-not-scheduled":
        "An automatic retry abort could not be scheduled. Error class only.",
      "agent-tools.unavailable": "OpenCode agent tools remain unavailable for a session.",
      "coordinator-servers.unavailable": "OpenCode coordinator research servers are unavailable.",
      "monitor.reconnecting":
        "The request monitor lost its stream and is reconnecting. Error class only.",
      "monitor.silent":
        "The request monitor's stream stopped heartbeating, so it is replaced. `silenceMs` only.",
      "worker-limit.reached":
        "The bounded request workers are full, so the stream restarts and a snapshot reconciles.",
      "request.failed":
        "Handling a request event failed, so the stream restarts. Error class only.",
      "credential-plugin.skipped":
        "A host OpenCode server started without the credential plugin, so its tools inherit its password; `reason` says why.",
      "host-database.separated":
        "Host OpenCode uses Orkestrator's own database because the shared one has no `session` table (an OpenCode 2 database); `reason` says why.",
      "host-database.unreadable":
        "The shared OpenCode database could not be inspected, so host OpenCode opens it as usual. Error class only.",
      "login.export-failed":
        "A provider sign-in change was saved in the host OpenCode database, but the `auth.json` copy containers are handed could not be updated; the user is told to retry. Error class only.",
    },
  },
  "native-agent.opencode2": {
    description:
      "The OpenCode provider (OpenCode 2.x): its event monitor, steering, session instructions, host and container servers.",
    events: {
      "project-notes.given-after-compaction":
        "The project notes were added for a compaction. Their revision only.",
      "project-notes.add-failed":
        "The 2.x server did not take the project notes for a compaction; the next prompt carries them. Revision and error class only.",
      "project-notes.withdraw-failed":
        "Project notes a stopped run left in a 2.x inbox are not the current ones and could not be withdrawn, so the next run reads them before its prompt. Error class only.",
      "events.dropped":
        "The 2.x event stream ended or failed, so reads go to the server until it reconnects. Error class only.",
      "monitor.silent":
        "The 2.x event stream sent a heartbeat and then went quiet, so it is replaced. `silenceMs` only.",
      "steer.unconfirmed":
        "A 2.x steer got no definite answer, so its delivery is reconciled from history. Error class only.",
      "steer.withdraw-failed":
        "A stop could not withdraw the user's steer still in a 2.x inbox, so it stays for the next run (to-do 8100 (retired)). Error class only.",
      "provider.dispose-failed":
        "Disposing the 2.x provider of a replaced server failed. Error class only.",
      "location.reload-unconfirmed":
        "After a 2.x location reload, the wait for the rebuilt location's plugins failed or timed out; catalogues are re-read anyway. Error class or `plugins: timeout` only.",
      "background.unreadable":
        "Whether a 2.x session still has background work (sub-agents or shells) could not be read, so a workflow keeps waiting and a stop terminates no background shell. Error class only.",
      "background.stop-failed":
        "A stop could not interrupt one of a 2.x session's running background sub-agents or terminate one of its background shells. Error class only.",
      "credential.legacy-reconciled":
        "A host 2.x database from before OpenCode 1.x was retired was reconciled with auth.json once. Counts of credentials written and removed only.",
      "credential.legacy-reconcile-failed":
        "The one-time reconcile of a host 2.x database with auth.json failed; the next host start retries it. Error class only.",
      "transcript.unknown-row":
        "A 2.x history row of a kind the transcript does not know was dropped (a newer server). Its kind name only, once per kind.",
      "mcp.remove-failed":
        "Removing a closed session's Orkestrator MCP server from the 2.x server failed. Error class only.",
      "coordinator-research.unavailable":
        "A coordinator's 2.x server could not register its research servers, so the conversation runs without them until the server restarts. Error class only.",
      "container-server.launched":
        "The start script of a container environment's 2.x server was run. Container port only.",
      "container-server.ready":
        "A container environment's 2.x server this backend started answered `/api/info` as 2.x. Environment id only.",
      "container-server.cleanup-failed":
        "Cleanup after OpenCode startup failed; step names only, while the original startup error is preserved.",
      "container-server.warm-incomplete":
        "The first workspace request to a container's new 2.x server failed, or its credential plugin was not listed active, so its plugins load on the next one. Error class or the plugin state only.",
      "instructions.unavailable":
        "The 2.x server refused Orkestrator's shared instructions entry for a session, which runs without them. Error class only.",
      "host-database-server.exit-unclean":
        "A private 2.x server started on the host database (provider sign-in, the host model catalogue) did not stop cleanly. Error class only.",
      "user-config.mirror-failed":
        "The user's global OpenCode configuration could not be mirrored for a host 2.x server, which starts without it. Error class only.",
      "user-config.unreadable":
        "A file of the user's OpenCode configuration could not be read for the 2.x mirror. `source`, the file's name and the error code only.",
      "user-config.rejected":
        "Files of the user's OpenCode configuration are not a JSONC object, so the 2.x mirror leaves them out. `source` and file names only, never contents.",
      "user-config.plugins-withheld":
        "The user's OpenCode configuration lists plugins, which the 2.x mirror leaves out (1.x plugins do not run on 2.x). `source` only.",
    },
  },
});
