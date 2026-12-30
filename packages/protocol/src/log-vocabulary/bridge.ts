import { defineLogAreas, ESSENTIAL_ERROR_FIELDS } from "./define.js";

/** `bridge.diagnostics` holds one snapshot per entry; see `maxStringChars`. */
export const MAX_BRIDGE_DIAGNOSTIC_BYTES = 8192;

export const BRIDGE_LOG_AREAS = defineLogAreas({
  "bridge.diagnostics": {
    description:
      "Metadata snapshots of bridge turns and processes: lifecycle, stalls and a keepalive at info, every minute at debug, and each change at trace. docs/architecture/bridge-diagnostics.md reads them.",
    // Support recipes and docs/architecture/bridge-diagnostics.md search for this.
    tag: "bridge-diagnostics",
    // A snapshot is allowlisted and bounded where it is built, so it is written whole.
    maxStringChars: MAX_BRIDGE_DIAGNOSTIC_BYTES,
    events: {
      heartbeat:
        "A periodic snapshot of an open turn or process: every minute at debug; at info only as stall evidence (a stall starting or clearing, a late timer, a change during a silent stall) or the ten-minute keepalive.",
      change:
        "At trace only: a snapshot written as soon as the phase, the pending tools or a counter past its threshold changes.",
      "send-started": "A turn or process diagnostic scope began.",
      "send-resolved": "The provider accepted a dispatch.",
      "cancel-requested": "Cancellation of a turn was requested.",
      "cancel-settled": "The provider's cancel call returned or failed.",
      closed: "A diagnostic scope ended, with its final counters.",
      "snapshot-overflow": "A snapshot exceeded the bound, so only its size was written.",
      "debug-events": "A batch of allowlisted debug labels with their counts.",
      "setup-failed": "A Cursor setup step failed and swallowed its error.",
      "sdk-snapshot": "Cursor's SDK transports and executions at a boundary.",
      "sdk-snapshot-overflow": "A Cursor SDK snapshot exceeded the bound, so it was omitted.",
    },
  },
  "bridge.lifecycle": {
    description: "What every long-lived bridge does the same way: its sweep and its shutdown.",
    events: {
      "idle-sweep.failed": "An idle sweep threw; the next tick retries.",
      "shutdown.failed": "Releasing the bridge failed during shutdown; it still exits.",
      "credential.not-hardened":
        "The bridge could not mark itself non-dumpable, so a same-uid process can read its memory; `reason` says why.",
      "replay-recorder.notice":
        "The provider-traffic recorder needs attention: it is on, or was asked for without its confirmation.",
      "replay-recorder.write-failed":
        "Writing a provider-traffic recording failed; its lines were dropped.",
    },
  },
  "bridge.acp": {
    description:
      "The ACP bridge behind Grok: its routes, sessions, saved state and change evidence.",
    events: {
      "command-change.record-failed": "A measured command change could not be recorded.",
      "evidence.record-failed": "Change evidence could not be recorded; the read loop carries on.",
      "evidence.shell-record-failed": "A shell observation could not be recorded.",
      "evidence.turn-record-failed": "Turn change evidence could not be recorded.",
      "agent.exited":
        "An ACP agent process exited, with its `code` and `signal`, always at `warn`. `requested` is true when the bridge closed it normally, false for an unrequested or fault-driven exit.",
      "http.route-failed":
        "An HTTP route answered 500; its error message is not logged because it can hold content.",
      "server.listening": "The HTTP server is listening.",
      "session.policy-widening-refused":
        "A request tried to widen a live session's execution policy and was refused; widened names the axes.",
      "state.composer-reset": "A saved composer state was malformed and was reset.",
      "state.discarded": "Saved bridge state could not be used and was discarded.",
      "state.persist-failed": "Saving bridge state failed; a later write retries.",
      "state.session-config-reset": "A saved session configuration was malformed and was reset.",
    },
  },
  "bridge.claude": {
    description:
      "The Claude bridge: its routes, sessions, parked interactions and the Agent SDK turn loop.",
    events: {
      "project-notes.given-after-compaction":
        "The project notes were added to the context a compaction left. Their revision only.",
      "claude.evicted": "Claude idle transcript sweep released rows.",
      "claude.hydrated": "Claude rollout hydration.",
      "capability-plugins.refused":
        "A prompt's Agent Capabilities session plugin was outside the backend's root or not a plugin; it was not loaded (`reason`, `count`).",
      "commands.read-failed": "The command catalogue read failed; the cached answer stands.",
      "context-usage.read-failed": "The detailed context usage read failed; the route falls back.",
      "dispatch.rollback-failed": "Rolling back a prompt dispatch claim failed.",
      "event-subscriber.failed": "An event subscriber threw; other subscribers still ran.",
      "hook.boundary-failed-closed":
        "A PreToolUse hook that holds a boundary threw, so the tool call was denied.",
      "http.request-failed": "An HTTP route threw; it answered 500.",
      "mcp.config-ignored": "An MCP server configuration of an unsupported shape was ignored.",
      "mcp.read-failed": "Listing MCP servers failed; the route answered 500.",
      "models.fetch-failed":
        "Reading the supported models failed; the fallback catalogue is served.",
      "models.requested": "The model catalogue route was called.",
      "models.responded": "The model catalogue route answered.",
      "parent.gone": "The backend that launched this bridge has gone; shutting down.",
      "plan-approval.responding": "Answering a parked plan approval.",
      "plan-approval.response-failed": "The plan approval route failed.",
      "plan-approval.response-received": "The route received a plan approval answer.",
      "plan-approval.result": "A parked plan approval was answered.",
      "plan-approval.wait-failed":
        "A parked plan approval ended without an answer: cancelled, timed out or closed.",
      "plan-exit.failure-overridden":
        "ExitPlanMode failed after the user approved; treated as success with a continuation re-prompt.",
      "plan-mode.record-failed": "Plan mode from a status frame could not be recorded.",
      "plan.reprompt-approved-failed": "Re-prompting after an approved plan failed.",
      "plan.reprompt-feedback-failed": "Re-prompting with plan rejection feedback failed.",
      "plugin.path-missing": "A configured plugin was skipped because its path does not exist.",
      "plugin.unsafe-path": "An installed plugin was skipped because its install path is unsafe.",
      "plugins.read-failed": "Listing plugins failed; the route answered 500.",
      "prompt.accepted": "The route accepted a prompt and answered 202.",
      "prompt.account-switch-refused":
        "A prompt turn ended because Claude Code refused to continue the conversation on the current account (it began on another account, or in a limited-retention organization); `kind` names which, and the session shows a notice saying so.",
      "prompt.failed": "A prompt turn failed; the session reports the error.",
      "prompt.processing-provider-refused":
        "A prompt accepted by the route ended on a provider refusal; the turn already logged prompt.provider-refused.",
      "prompt.processing-failed":
        "A prompt accepted by the route failed while processing, before the turn could report it.",
      "prompt.processing-reported":
        "A prompt accepted by the route failed; the turn already logged prompt.failed.",
      "prompt.processing-usage-limited":
        "A prompt accepted by the route ended on a usage limit; the turn already logged prompt.usage-limited.",
      "prompt.provider-refused":
        "A prompt turn ended because Claude refused it on the account's or the service's state; `reason` is the SDK's API error code and the session reports the error.",
      "prompt.received": "A prompt reached the bridge; only its length is logged.",
      "prompt.refused":
        "The session refused a prompt with 409 conflict (busy with background work, or a claim held elsewhere) or 503 (provably not processed); the caller may retry.",
      "prompt.send-failed": {
        description:
          "A prompt request failed with an unreported fault; `status` is the HTTP status the route returned.",
        essential: true,
        minLevel: "error",
        fields: { status: "number", ...ESSENTIAL_ERROR_FIELDS },
      },
      "prompt.send-reported":
        "A prompt request failed on a rejection the turn already logged (usage limit, provider refusal or prompt.failed); the route answered with an error.",
      "prompt.usage-limited":
        "A prompt turn ended because the account's plan allowance is used up; the session reports the limit.",
      "query.account-switch-refused":
        "Claude ended a query with its refusal to continue the conversation on the current account; `kind` is `account-owner` or `limited-retention`, and the turn reports a notice instead of the CLI's text.",
      "query.close-failed":
        "Stopping the Claude query failed while closing a tab; the close stays pending.",
      "query.failed": {
        description:
          "A Claude query ended with an error result the bridge does not know to be the account's or the service's state: `subtype` and `isError` from the result, `reason` the SDK's API error code when the turn ended on one, `apiStatus` its HTTP status, `startupFailure` whether the CLI failed to start.",
        essential: true,
        fields: {
          subtype: "label",
          isError: "boolean",
          reason: "label",
          apiStatus: "number",
          startupFailure: "boolean",
        },
      },
      "query.provider-refused":
        "Claude refused a query on the account's or the service's state (a refused login, an account on hold, an overloaded or failing API); `reason` is the SDK's API error code and the turn reports the provider's words.",
      "query.usage-limited":
        "Claude refused a query because the account's plan allowance is used up; the turn reports the limit.",
      "question.answer-failed": "The answer-question route failed.",
      "question.answering": "Answering a parked question.",
      "question.answers-prepared": "The route prepared a question answer for the session.",
      "question.answers-received": "A parked question received its answers.",
      "question.stale":
        "An answer arrived for a question no longer pending; the route answered stale.",
      "question.wait-failed":
        "A parked question ended without an answer: cancelled, timed out or closed.",
      "read-only-connection.bedrock-withheld":
        "A read-only turn did not take the user settings' Bedrock connection: it names no bearer token or static key pair, so the CLI would resolve AWS profiles, whose credential_process runs outside the read-only boundary.",
      "rejoin.inventory-failed":
        "Re-reading a running CLI's pending requests on a rejoin failed; they stay unknown and the prompt is written anyway.",
      "rejoin.inventory-read":
        "A prompt joined a running CLI and re-read the requests it still waits on; outcome is read, unsupported, timeout, failed or skipped.",
      "runtime.ended-under-resumed-turn":
        "The Claude runtime ended while a resumed root turn was still open.",
      "runtime.github-token-rotation-deferred":
        "A prompt joined a CLI still running background work after the GitHub token rotated; the CLI keeps the token it launched with until it is next replaced.",
      "server.listening": "The HTTP server is listening.",
      "server.starting": "The HTTP server is about to bind.",
      "session.compact-failed": "A requested compaction failed.",
      "session.create-failed": "Creating a session failed; the route answered with an error.",
      "session.created": "A session was created or recovered.",
      "session.delete-failed": "Deleting a session failed.",
      "session.fork-failed": "Forking a session failed.",
      "session.policy-widening-refused":
        "A request tried to widen a live session's execution policy and was refused; widened names the axes.",
      "session.rename-failed": "Renaming a session failed.",
      "session.resolve-failed":
        "A session could not be found or loaded for a request; action names the request.",
      "session.rewind-failed": "Rewinding session files failed.",
      "session.task-state-hydrate-failed":
        "Hydrating session task state failed; the route answered with an error.",
      "sessions.reconcile-failed":
        "Reconciling persisted sessions failed; the sessions already known are listed.",
      "sse.aborted": "The client closed an event stream.",
      "sse.cleanup": "An event stream connection was released.",
      "sse.closed": "An event stream was closed by the bridge; the client reconnects.",
      "sse.handshake-failed": "An event stream failed during its handshake; the client reconnects.",
      "sse.keepalive-failed":
        "An event stream keepalive failed, usually a client that has gone; the connection closes.",
      "sse.opened": "An event stream connection opened.",
      "sse.subscribe-requested": "A client asked to subscribe to the event stream.",
      "sse.write-failed":
        "Writing to an event stream failed; the connection closes and the client reconnects.",
      "task.candidate-bound-reached":
        "An unresolved Bash call was not tracked as a background task: the candidate bound is full.",
      "task.details-persist-failed":
        "Background task details could not be saved; the transcript remains available.",
      "task.settling-bound-reached": "A settling task was not tracked: the settling bound is full.",
      "task.stop-failed": "Stopping a background task failed on a control channel that had closed.",
      "task.stop-route-failed": "The stop-task route failed.",
      "transcript.background-hydrate-failed":
        "Hydrating a transcript in the background failed; the next read retries.",
      "transcript.earlier-read-failed":
        "History from before a compaction could not be read, for the logged reason; the page ends there and a later read retries.",
      "transcript.hydrate-failed":
        "Hydrating a transcript before a prompt failed; the prompt runs and a later read retries.",
      "steer.command-backgrounded":
        "A long command was moved to the background so a waiting steer can be read (`attempts`).",
      "steer.command-background-refused":
        "The CLI refused to move a long command to the background; the steer waits for it (`attempts`).",
      "steer.withdraw-failed":
        "Taking back the unread messages before an Interrupt and send failed; Claude may read them first. Error class only.",
      "steer.interrupt-failed":
        "Stopping the current step for an Interrupt and send failed; the message waits instead. Error class only.",
    },
  },
  "bridge.codex": {
    description: "The Codex bridge: its routes, sessions and the app-server child it supervises.",
    events: {
      "project-notes.given-after-compaction":
        "The project notes were added to the context a compaction left. Their revision only.",
      "project-notes.injection-failed":
        "app-server did not take the project notes after a compaction; the next prompt carries them. Revision and error class only.",
      "codex.attached": "Codex thread resume and replay.",
      "account.connector-recovery-failed":
        "Recovering account connectors failed; the account answer stands.",
      "account.login-reload-failed": "Reloading the stored account login failed.",
      "account.sign-in-check-failed":
        "An account sign-in check failed; admission is left unchanged.",
      "account.usage-read-failed": "Reading account usage failed; the route answers 503.",
      "app-server.drain-expired":
        "The drain deadline expired, so app-server restarted with turns still in flight.",
      "app-server.exited": "app-server exited unexpectedly; the code and signal say how.",
      "app-server.invariant-violation": "app-server asked for something its configuration forbids.",
      "app-server.protocol-violation":
        "app-server wrote a line that is not valid protocol; it was ignored.",
      "app-server.overflow-restart-failed":
        "Replacing the child after a notification queue overflow failed; the next request tries again.",
      "app-server.recording": "Notification recording is on; recordings hold content.",
      "app-server.stale-reaped": "A stale app-server left by an earlier bridge was stopped.",
      "app-server.stderr": "Metadata of an app-server stderr line, never its content.",
      "app-server.stderr-suppressed":
        "app-server stderr lines beyond the budget were counted, not described.",
      "app-server.termination-unconfirmed":
        "app-server did not report an exit after SIGKILL; the restart or shutdown went on without it.",
      "approval.cancel-failed": "Cancelling a turn after an approval answer failed.",
      "approval.present-failed": "Presenting an approval threw; it is auto-declined.",
      "approval.refusal-check-failed":
        "Checking whether a read-only turn refuses an approval threw; it is declined.",
      "approval.resolved-callback-failed": "An approval resolved callback threw.",
      "command-changes.record-failed":
        "Recording line changes for a command failed; the turn carries on.",
      "dispatch.reconcile-failed":
        "A dispatch could not be reconciled against its thread; it stays recovering.",
      "dispatch.restore-failed":
        "A journaled dispatch could not be restored after a restart; recovery retries.",
      "engine.listener-failed": "An engine event listener threw; the others still ran.",
      "engine.ready": "The app-server engine started.",
      "engine.start-failed": "The app-server engine failed to start; reported through health.",
      "engine.stop-failed":
        "Stopping the Codex engine failed during shutdown; the bridge exits anyway.",
      "generation.recovery-failed":
        "Recovering sessions after an app-server generation change failed.",
      "http.engine-failed": {
        description:
          "An HTTP route answered 500 after a Codex app-server timeout, exit, unavailability or RPC failure.",
        essential: true,
        fields: { method: "label", route: "label", ...ESSENTIAL_ERROR_FIELDS },
      },
      "http.request-failed": {
        description:
          "An HTTP route threw on a bridge fault; it answered 500. `route` is the route template, never a session id.",
        essential: true,
        minLevel: "error",
        fields: { method: "label", route: "label", ...ESSENTIAL_ERROR_FIELDS },
      },
      "idle-sweep.failed": "An idle sweep failed; the next one retries.",
      "interaction.present-failed": "Presenting an interaction threw; it is cancelled.",
      "interaction.resolved-callback-failed": "An interaction resolved callback threw.",
      "journal.persist-failed": "Saving the dispatch journal failed.",
      "login-state.adopted":
        "State an earlier bridge kept in this login's own directory was adopted into the shared state directory; `adopted` lists what.",
      "login-state.change-evidence-failed":
        "Adopting this login's change evidence failed; it stays in place for the next start and the spool opens without it.",
      "login-state.command-changes-failed":
        "Adopting this login's command-change journals failed; the next start retries.",
      "login-state.dispatch-journal-failed":
        "Adopting this login's dispatch journal failed; every dispatch is refused until a start adopts it.",
      "login-state.titles-failed":
        "Adopting this login's session titles failed; the next start retries.",
      "managed-requirements.unreadable":
        "configRequirements/read failed, so sessions keep the sandbox they asked for on this generation.",
      "message.publish-failed": "Publishing a message update failed.",
      "models.cache-persist-failed": "Saving the model cache failed.",
      "models.debug-read-failed": "`codex debug models` failed; another source is used.",
      "models.list-failed": "model/list failed; the cached models are served.",
      "models.refresh-failed": "A background model refresh failed; the cache stands.",
      "notification.enqueue-failed": "Queueing a notification threw.",
      "ordered-events.flush-failed": "Flushing before ordered-event reconciliation failed.",
      "ordered-events.publish-failed":
        "Publishing an ordered event failed; clients are told to rehydrate.",
      "ordered-events.reconcile-failed": "Reconciling ordered events failed.",
      "parent.gone":
        "The backend that launched this bridge has gone; stopping turns and shutting down.",
      "queue.overflow": "The notification queue passed a bound and dropped its backlog.",
      "queue.task-failed": "A task on a per-thread queue failed.",
      "read-only-rules.write-failed":
        "Writing the read-only exec-policy rules failed; the turn's reads are declined instead.",
      "recorder.notice":
        "The notification recorder needs attention: it is on, or was asked for without its confirmation.",
      "recorder.threw": "The notification recorder threw.",
      "recorder.write-failed": "Writing a notification recording failed; its lines were dropped.",
      "registry.persist-failed": "Saving the session registry failed; a later write retries.",
      "rollout.hydrate-failed": "A rollout could not be read to hydrate a thread.",
      "runtime-env.refresh-failed":
        "Refreshing the runtime environment failed; the last values stay.",
      "runtime-env.refresh-timed-out":
        "Refreshing the runtime environment took too long and was stopped; the last values stay.",
      "runtime-env.refreshed": "Runtime environment variables changed; names only, never values.",
      "server-request.answer-failed": "Answering a server request failed.",
      "server-request.flush-timeout": "An answer to a server request did not flush in time.",
      "server-request.handoff-failed": "Handing a server request to the router threw.",
      "session.config-apply-failed":
        "Applying session configuration failed; the route answers unavailable.",
      "session.policy-widening-refused":
        "A request tried to widen a live session's execution policy and was refused; widened names the axes.",
      "sse.closed": "An event stream was closed by the bridge; the client reconnects.",
      "sse.keepalive-failed": "An event stream keepalive failed.",
      "sse.subscriber-failed": "An event stream subscriber failed; it reconnects.",
      "subagent.activity-load-failed":
        "Sub-agent activity could not be loaded; the transcript renders without it.",
      "thread.archive-failed": "Archiving or unarchiving a thread failed.",
      "thread.fork-failed": "thread/fork failed; the route answers 503.",
      "thread.fork-hydrate-failed": "A forked thread could not be hydrated and was closed.",
      "thread.reattach-failed": "A thread could not be re-attached.",
      "thread.rename-failed": "thread/name/set failed; the bridge title index stays authoritative.",
      "thread.turns-read-after-revert-failed": "A thread's turns could not be read after a revert.",
      "thread.turns-read-failed": "A thread's turns could not be read.",
      "thread.unsubscribe-failed":
        "thread/unsubscribe failed; the binding is kept so a retry can unsubscribe.",
      "threads.list-failed": "thread/list failed; sessions come from the rollout parser.",
      "transcript.serving-last-known":
        "A thread read failed, so the last known transcript is served.",
      "turn.capacity-retry-failed": "Retrying a turn after a capacity failure failed.",
      "turn.capacity-retry-journal-failed": "A capacity retry could not be journaled.",
      "turn.finalize-failed": "Finalizing a turn failed.",
      "turns.stopped": "Running turns were stopped because the backend went away.",
    },
  },
  "bridge.cursor": {
    description: "The Cursor bridge: its routes, sessions and saved state.",
    events: {
      "project-notes.given-after-compaction":
        "The project notes were added to the context a compaction left. Their revision only.",
      "project-notes.steer-failed":
        "The run did not take the project notes after a compaction; the next prompt carries them. Revision and error class only.",
      "agent.archive-failed": "Archiving or unarchiving an agent failed.",
      "http.route-failed":
        "An HTTP route failed unexpectedly; its error is not logged because it can hold content.",
      "session.policy-widening-refused":
        "A request tried to widen a live session's execution policy and was refused; widened names the axes.",
      "startup.closes-failed": "Finishing closes a previous process left behind failed at startup.",
      "startup.closes-incomplete":
        "Some closes a previous process left behind did not finish at startup; a retried close finishes them.",
      "state.publication-failing":
        "Saving bridge state is failing; new prompts and steers are refused until it recovers.",
      "state.publication-recovered": "Saving bridge state recovered.",
      "state.transcripts-shortened":
        "The state file reached its limit, so some sessions were saved with a shortened transcript copy.",
      "session.resume-fell-back": {
        description:
          "A saved conversation could not be resumed, so a new one started; its error message is not logged because it can hold content.",
        essential: true,
        fields: ESSENTIAL_ERROR_FIELDS,
      },
      "turn.failed":
        "A turn failed; its error message is not logged because it can hold content. A cancelled turn is not a failure.",
      "turn.recovery-failed":
        "A run recovered after a bridge restart ended in failure, or could not be followed. A cancelled run is not a failure.",
      "turn.send-failed":
        "Sending a prompt to Cursor failed, so whether its run started is unknown; its error message is not logged because it can hold content.",
      "turn.timed-out":
        "A turn outlived its time budget, so its run was asked to cancel; `turn.failed` follows if it never stops.",
    },
  },
  "bridge.pi": {
    description: "The Pi bridge: its routes, sessions and saved state.",
    events: {
      "project-notes.given-after-compaction":
        "The project notes were added to the context a compaction left. Their revision only.",
      "project-notes.add-failed":
        "Pi did not take the project notes after a compaction; the next prompt carries them. Revision and error class only.",
      "capability-skills.refused":
        "A prompt's Agent Capabilities session plugin was outside the backend's root or was a link; its skills were not loaded (`reason`, `count`).",
      "http.route-failed":
        "An HTTP route failed unexpectedly; its error is not logged because it can hold content.",
      "session.policy-widening-refused":
        "A request tried to widen a live session's execution policy and was refused; widened names the axes.",
      "session-list.failed":
        "Reading the resumable sessions failed, so none were offered; its error message is not logged because it can hold content.",
      "session-list.read-by-pi":
        "A session file was in a format the header reader does not recognise, so the resumable sessions were read through Pi's own full listing; reason names the part not recognised.",
      "state.over-budget":
        "The state file stayed over budget after shedding transcripts, so the write was skipped.",
      "state.transcripts-shed":
        "The state file was over budget, so some sessions were saved without their transcript.",
      "session.resume-fell-back": {
        description:
          "A saved conversation could not be reopened, so a new one started; its error message is not logged because it can hold content.",
        essential: true,
        fields: ESSENTIAL_ERROR_FIELDS,
      },
      "session.write-lost":
        "Pi could not write its session file, so a resume may miss part of the conversation; logged once per session, with no error message because it names the path.",
      "turn.failed":
        "A turn failed; its error message is not logged because it can hold content. A cancelled turn is not a failure.",
      "turn.refused":
        "Pi refused a prompt before starting a run, so nothing ran; its error message is not logged because it can hold content.",
      "turn.startup-timed-out":
        "Pi did not start a turn within its startup deadline, so the prompt was abandoned.",
    },
  },
});
