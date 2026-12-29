import { BUG_REPORT_WORKSPACE_ENV } from "@orkestrator/protocol/bug-report";
import { hasEnvironmentInteractionFrame } from "@orkestrator/protocol/environment-interaction";
import { stat } from "node:fs/promises";
import {
  DEFAULT_INITIAL_PROMPT_RETRY_DELAY_MS,
  DEFAULT_ENVIRONMENT_DRAIN_TIMEOUT_MS,
  DEFAULT_AMBIGUOUS_RECOVERY_TIMEOUT_MS,
  IDLE_WAIT_POLL_MS,
  AMBIGUOUS_DISPATCH_FAILURE_MESSAGE,
  AmbiguousDispatchResolution,
  buildRecoveredContextPrompt,
  PromptAcceptedResult,
} from "./app-server-runtime-base.js";
import type { CodexRuntimeContext } from "./app-server-runtime-context.js";
import type { CodexRuntimeLifecycle } from "./app-server-runtime-lifecycle.js";
import { SESSION_CLOSING_ERROR, type CodexRuntimeSessions } from "./app-server-runtime-sessions.js";

import type { AppServerEngine } from "./engine/app-server-engine.js";

import type { EngineGeneration, EngineTurnConfig, EngineUserInput } from "./engine/types.js";
import { codexApprovalConfig, type CodexApprovalMode } from "./codex-approval-mode.js";
import { codexLoadsProjectSkills, codexReadOnlyTurnPolicy } from "./codex-config.js";
import { codexReadOnlyCommandSandboxOff } from "./codex-read-only-sandbox.js";
import { ensureCodexReadOnlyExecRules } from "./codex-read-only-exec-rules.js";
import {
  OverlappingTurnError,
  phaseToExternalStatus,
  type BridgeSession,
  type PromptAttachmentInput,
  type ThreadContext,
} from "./sessions/thread-registry.js";
import { TurnAccumulator, unconfirmedTurnId } from "./sessions/turn-accumulator.js";
import { DispatchJournalAdmissionError } from "./sessions/dispatch-journal.js";
import { recordTypedPrompt } from "./sessions/typed-prompts.js";

import { createMessageId, type NormalizedMessage, type NormalizedPart } from "./messages/types.js";

import { parseCodexSteerCommand, wrapPromptForConversationMode } from "./prompts/slash-commands.js";
import { skillUnavailability } from "./commands/skill-inventory.js";
import type { CommandPlan } from "./commands/codex-command-catalogue.js";
import {
  NATIVE_AGENT_COMMAND_CATALOGUE_VERSION,
  type BridgeCommandCatalogueResponse,
  type NativeAgentBridgeCommandInvocation,
} from "@orkestrator/protocol/agent-command-catalogue";
import type { NativeAgentCommandRefreshOutcome } from "@orkestrator/protocol/native-agent";
import { invalidateTranscriptCatalogCache } from "./history/rollout.js";
import { RecentlyRevisedRows } from "@orkestrator/protocol/node/revised-rows";
import { stripCoordinatorContext } from "@orkestrator/protocol/coordinator";
import { isTabInitialPromptRequestId } from "@orkestrator/protocol/tab-initial-prompt";

import type { BridgeModel } from "./models-cache.js";
import { structuredOutputFailure, type JsonSchema } from "@orkestrator/protocol/structured-output";
import type { WorkflowResultTurn } from "@orkestrator/protocol/workflow-results";

import { promptThreadConfig } from "./prompt-thread-config.js";

import { toEngineInput, withSkillInput } from "./app-server-runtime-helpers.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("bridge.codex");

/**
 * `422` is a selected command that no longer matches this bridge's registry.
 * Nothing was journaled or sent, so the backend reports it as a rejection and
 * keeps the draft rather than parking an ambiguous dispatch.
 */
export type PromptDispatchOutcome =
  | { ok: true; result: PromptAcceptedResult }
  | { ok: false; status: 400 | 404 | 409 | 503; error: string }
  | { ok: false; status: 422; error: string; kind: "command-unavailable" }
  /**
   * The thread could not expose the workflow result tool the turn must call.
   * Nothing was journaled or sent; the backend fails the step with this text.
   */
  | { ok: false; status: 424; error: string };

function commandRefusal(message: string): PromptDispatchOutcome {
  return { ok: false, status: 422, error: message, kind: "command-unavailable" };
}

/** Nothing was journaled or sent: a close is retiring this session. */
function closingRefusal(): PromptDispatchOutcome {
  return { ok: false, status: 409, error: SESSION_CLOSING_ERROR };
}

export class CodexRuntimePrompt {
  constructor(
    private readonly ctx: CodexRuntimeContext,
    private readonly lifecycle: CodexRuntimeLifecycle,
    private readonly sessions: CodexRuntimeSessions,
  ) {}

  async prompt(
    sessionId: string,
    input: {
      prompt: string;
      requestId?: string;
      attachments: PromptAttachmentInput[];
      outputSchema?: JsonSchema;
      readOnly?: boolean;
      agentMcp?: EngineTurnConfig["agentMcp"];
      workflowResultTool?: string;
      /** The whole attempt, when the backend named its key (graph activation slots). */
      workflowResultTurn?: WorkflowResultTurn;
      /** The session's composer approval mode. */
      approvalMode?: CodexApprovalMode;
      /** `false` is literal intent: no bridge command resolution at all. */
      allowProviderCommands?: boolean;
      /** A selection resolved against this bridge's own catalogue. */
      command?: NativeAgentBridgeCommandInvocation;
    },
  ): Promise<PromptDispatchOutcome> {
    // The exact id the journal records (the route has already trimmed it).
    const claimed = input.requestId?.trim() ? input.requestId : undefined;
    if (!claimed) return this.promptUnclaimed(sessionId, input);
    // Held from route entry to return, so `/dispatch` cannot answer `absent`
    // for an id this request may still journal and send.
    const inFlight = this.ctx.promptRequestsInFlight;
    inFlight.set(claimed, (inFlight.get(claimed) ?? 0) + 1);
    try {
      return await this.promptUnclaimed(sessionId, input);
    } finally {
      const remaining = (inFlight.get(claimed) ?? 1) - 1;
      if (remaining > 0) inFlight.set(claimed, remaining);
      else inFlight.delete(claimed);
    }
  }

  private async promptUnclaimed(
    sessionId: string,
    input: Parameters<CodexRuntimePrompt["prompt"]>[1],
  ): Promise<PromptDispatchOutcome> {
    const session = this.ctx.registry.getSession(sessionId);
    if (!session) return { ok: false, status: 404, error: "Session not found" };
    if (this.sessions.sessionAdmissionClosed(session)) return closingRefusal();
    if (!input.requestId?.trim()) {
      return { ok: false, status: 400, error: "requestId is required" };
    }
    if (input.agentMcp) {
      const scoped = this.lifecycle.toEngineConfig({
        mode: session.config.mode,
        model: session.config.model,
        modelReasoningEffort: session.config.reasoningEffort,
        fastMode: session.config.serviceTier === "fast",
        agentMcp: input.agentMcp,
        policy: session.config.policy,
      }).agentMcp;
      if (scoped) session.config = { ...session.config, agentMcp: scoped };
    }
    await this.ctx.callbacks.touchSession(sessionId);
    // Startup recovery may still be deciding whether this thread's last turn is
    // running. Dispatching underneath it would race that decision.
    await this.ctx.dispatchRecovery;

    try {
      return await this.ctx.registry.withDispatchLock(session, () =>
        this.ctx.withDispatchAdmission(() => this.dispatchPrompt(session, input)),
      );
    } catch (error) {
      if (error instanceof OverlappingTurnError) {
        return { ok: false, status: 409, error: "Session is already running" };
      }
      return {
        ok: false,
        status: 503,
        error: error instanceof Error ? error.message : "Codex is unavailable",
      };
    }
  }

  async dispatchPrompt(
    session: BridgeSession,
    input: {
      prompt: string;
      requestId?: string;
      attachments: PromptAttachmentInput[];
      outputSchema?: JsonSchema;
      readOnly?: boolean;
      agentMcp?: EngineTurnConfig["agentMcp"];
      workflowResultTool?: string;
      /** The whole attempt, when the backend named its key (graph activation slots). */
      workflowResultTurn?: WorkflowResultTurn;
      /** The session's composer approval mode. */
      approvalMode?: CodexApprovalMode;
      /** `false` is literal intent: no bridge command resolution at all. */
      allowProviderCommands?: boolean;
      /** A selection resolved against this bridge's own catalogue. */
      command?: NativeAgentBridgeCommandInvocation;
    },
  ): Promise<PromptDispatchOutcome> {
    const requestId = input.requestId!;
    await this.ctx.generationRecovery;

    // 1. Has this exact request been seen? Never dedupe on prompt text — the same
    //    text under a new id is a legitimately different turn.
    {
      const decision = this.ctx.journal.classify(requestId);
      if (decision.action === "blocked") {
        return {
          ok: false,
          status: 503,
          error: decision.reason ?? "Dispatch journal is unavailable",
        };
      }
      if (decision.action === "already-done") {
        return {
          ok: true,
          result: { status: "already-processed", requestId, duplicate: true },
        };
      }
      if (decision.action === "attach") {
        return {
          ok: true,
          result: {
            status: "processing",
            requestId,
            threadId: decision.record?.threadId ?? null,
            turnId: decision.record?.turnId,
            ...(decision.record?.threadId &&
            this.ctx.registry.getThread(decision.record.threadId)?.turnStartedAt
              ? {
                  turnStartedAt: this.ctx.registry.getThread(decision.record.threadId)!
                    .turnStartedAt,
                }
              : {}),
            duplicate: true,
          },
        };
      }
      if (decision.action === "reconcile" && decision.record?.threadId) {
        const outcome = await this.ctx.options.engine.reconcileRequest(
          decision.record.threadId,
          decision.record.providerRequestId ?? requestId,
        );
        if (outcome.result === "terminal") {
          await this.ctx.journal.markTerminal(requestId, outcome.status ?? "completed", {
            threadId: decision.record.threadId,
            turnId: outcome.turnId,
          });
          return {
            ok: true,
            result: { status: "already-processed", requestId, duplicate: true },
          };
        }
        if (outcome.result === "attach") {
          await this.ctx.journal.markAccepted(requestId, {
            threadId: decision.record.threadId,
            turnId: outcome.turnId!,
          });
          return {
            ok: true,
            result: {
              status: "processing",
              requestId,
              threadId: decision.record.threadId,
              turnId: outcome.turnId,
              ...(this.ctx.registry.getThread(decision.record.threadId)?.turnStartedAt
                ? {
                    turnStartedAt: this.ctx.registry.getThread(decision.record.threadId)!
                      .turnStartedAt,
                  }
                : {}),
              duplicate: true,
            },
          };
        }
        // Absent: proven not to have run, so dispatching once is safe.
        await this.ctx.journal.forget(requestId);
      }
    }
    // What the journal held for this id when it was classified. Checked again
    // at the claim below: the dispatch lock is keyed by the thread once one
    // exists, so a first prompt that is still creating this session's thread
    // does not exclude a second one for the same id.
    const classifiedRecord = this.ctx.journal.get(requestId);

    // Literal intent (workflows, mail, structured requests from the backend)
    // skips every bridge resolver: the text goes to Codex exactly as written.
    const interpretCommands = input.allowProviderCommands !== false;

    // A selection is validated before anything is journaled, attached or
    // prepared, so a stale one costs nothing and keeps the user's draft.
    let plan: CommandPlan | undefined;
    if (input.command) {
      plan = await this.ctx.commandCatalogue.resolveSelected(
        input.command,
        codexLoadsProjectSkills(session.config.policy),
      );
      if (plan.kind === "refused") return commandRefusal(plan.message);
      if (plan.kind === "builtin" && input.outputSchema) {
        return commandRefusal(
          `${input.command.name} answers locally and cannot produce structured output.`,
        );
      }
    } else if (interpretCommands) {
      // `/steer` is reserved even for a schema-constrained prompt. Structured
      // output bypasses other local commands so the provider can satisfy the
      // schema, but allowing this command through would start a brand-new model
      // turn containing raw steering text.
      const steer = parseCodexSteerCommand(input.prompt);
      if (steer && input.outputSchema) {
        return {
          ok: false,
          status: 400,
          error: "/steer cannot be used with structured output",
        };
      }
      // Orkestrator's session action owns a *running* `/steer`. One arriving as
      // an ordinary prompt means there is no turn to steer; answer locally so
      // the raw command never starts a model turn.
      if (steer) {
        this.emitLocalResponse(
          session,
          input.prompt,
          steer.args
            ? "There is no active Codex turn to steer. Start a turn, then use /steer while it is running."
            : "Usage: /steer <instructions>. Run it while a Codex turn is active.",
        );
        return { ok: true, result: { status: "processing", requestId } };
      }
    }

    if (input.outputSchema) {
      session.structuredOutput = undefined;
      session.structuredOutputRequestId = requestId;
    }

    // Re-attach first: without this a detached session would fall through to
    // `thread/start` below and silently fork a second thread, orphaning the
    // conversation the user was looking at.
    let context = await this.ctx.callbacks.ensureAttached(session.id);
    this.ctx.registry.assertNoActiveTurn(context);

    // 2. A persistent child snapshots its environment at launch, so re-read
    //    managed runtime variables and restart before dispatching if they moved.
    const generationBeforeDrain = this.ctx.options.engine.info().generation;
    // This thread is excluded from its own drain. The wait runs inside the
    // supervisor's `drainPromise` and every RPC queues behind it, so waiting on
    // work this call is itself about to perform would be a wait on ourselves.
    const drainingThreadId = context?.threadId ?? null;
    await this.ctx.options.engine.ensureEnvironmentIsCurrent({
      hasActiveTurns: () => this.hasActiveWorkOtherThan(drainingThreadId),
      waitForIdle: () =>
        this.waitForAllThreadsIdle(generationBeforeDrain, { excludeThreadId: drainingThreadId }),
    });
    // A controlled environment restart and an unexpected child death both
    // announce the new generation before ensureEnvironmentIsCurrent resolves.
    // Recovery refreshes handles and reconciles active turns; never dispatch on
    // the pre-restart context while that work is still in flight.
    await this.ctx.generationRecovery;
    context = await this.ctx.callbacks.ensureAttached(session.id);
    this.ctx.registry.assertNoActiveTurn(context);

    // 3. Resolve typed commands. Structured turns must reach the provider: a
    //    local reply is plaintext and can never satisfy the caller's schema.
    if (!plan) {
      plan =
        interpretCommands && !input.outputSchema
          ? await this.ctx.commandCatalogue.resolveTyped(
              input.prompt,
              codexLoadsProjectSkills(session.config.policy),
            )
          : { kind: "text" };
    } else if (plan.kind === "skill") {
      // The environment check above can replace the child. A binding listed by
      // the dead generation is withdrawn; re-validate against the live one.
      const revalidated = await this.ctx.commandCatalogue.resolveSelected(
        input.command!,
        codexLoadsProjectSkills(session.config.policy),
      );
      if (revalidated.kind === "refused") return commandRefusal(revalidated.message);
      plan = revalidated;
    }

    // 4. Local commands never reach the model. A refused *typed* command is
    //    explained locally rather than sent as half-understood slash text.
    if (plan.kind === "refused") {
      this.emitLocalResponse(session, input.prompt, plan.message);
      return { ok: true, result: { status: "processing", requestId } };
    }
    if (plan.kind === "builtin") {
      const response =
        plan.builtin === "help"
          ? await this.ctx.commandCatalogue.helpText(codexLoadsProjectSkills(session.config.policy))
          : await this.modelsListText(session);
      this.emitLocalResponse(session, input.prompt, response);
      return { ok: true, result: { status: "processing", requestId } };
    }

    // The visible user message stays the original text; only the wire input
    // carries the expanded template or the skill binding.
    let executionPrompt = input.prompt;
    let skillInput: { name: string; path: string } | undefined;
    if (plan.kind === "template") {
      const expansion = await this.ctx.commandCatalogue.expandTemplate(plan.entry, plan.args);
      if (!expansion.ok) {
        if (input.command) return commandRefusal(expansion.message);
        this.emitLocalResponse(session, input.prompt, expansion.message);
        return { ok: true, result: { status: "processing", requestId } };
      }
      executionPrompt = expansion.text;
    } else if (plan.kind === "skill") {
      executionPrompt = `$${plan.binding.name}${plan.args ? ` ${plan.args}` : ""}`;
      skillInput = { name: plan.binding.name, path: plan.binding.path };
    }
    if (plan.kind === "skill") {
      const unavailable = skillUnavailability(
        plan.binding,
        codexLoadsProjectSkills(session.config.policy),
      );
      if (unavailable) return commandRefusal(unavailable.message);
    }
    // Workflows also use plan sessions for their sandbox. An explicitly
    // read-only dispatch carries its own task (e.g. report findings), so it
    // must neither request an implementation plan nor offer to approve one.
    const isPlanReview = session.config.mode === "plan" && !input.readOnly;
    // Consolidation is a structured report turn, not a planning turn. Keep the
    // reusable Fix session in build mode while applying the read-only boundary
    // and workflow-result approval only to this dispatch. Where Codex's command
    // sandbox cannot run (an environment's container), `read-only` would fail
    // every command before it starts; such a turn runs only the reading
    // programs the bridge's exec-policy rules allow and the bridge declines
    // everything else (`codex-read-only-sandbox.ts`,
    // `codex-read-only-exec-rules.ts`).
    //
    // Decided once per dispatch, not on every `promptConfig()` read: the
    // thread is started (or reloaded) and the turn dispatched from separate
    // reads, and a policy change accepted between them must not leave the
    // thread on one sandbox and the turn on the other. The decision is also
    // in the thread reload key (`promptThreadConfig`), so an attached thread
    // started under the other decision is reloaded before the turn.
    const reportWorkspace = Boolean(process.env[BUG_REPORT_WORKSPACE_ENV]);
    const sandboxOff =
      input.readOnly && !reportWorkspace
        ? (this.ctx.options.readOnlyCommandSandboxOff ?? codexReadOnlyCommandSandboxOff)(
            session.config,
          )
        : undefined;
    if (sandboxOff) {
      // Codex reads its rules when a thread starts or resumes, and a
      // sandbox-off thread is always started or reloaded under that decision
      // (it is in the reload key), so the file is in place before the thread
      // that needs it. A failed write costs the reads, not the boundary:
      // every command then asks and is declined.
      await (
        this.ctx.options.ensureReadOnlyExecRules ??
        (() => ensureCodexReadOnlyExecRules(this.ctx.options.codexHome))
      )().catch((error: unknown) => {
        log.warn("read-only-rules.write-failed", { error: formatLogError(error) });
      });
    }
    const promptConfig = (): EngineTurnConfig => {
      return {
        ...session.config,
        ...codexApprovalConfig(
          session.config.policy,
          session.config.sandbox,
          input.approvalMode,
          reportWorkspace,
        ),
        ...(input.readOnly
          ? {
              sandbox: sandboxOff ? "danger-full-access" : "read-only",
              networkAccessEnabled: false,
              approvalPolicy: sandboxOff ? "untrusted" : "never",
              approvalsReviewer: "user",
              policy: codexReadOnlyTurnPolicy(session.config.policy),
              ...(sandboxOff ? { readOnlyCommandSandboxOff: sandboxOff } : {}),
            }
          : {}),
        ...(input.workflowResultTool ? { workflowResultTool: input.workflowResultTool } : {}),
      };
    };
    // Thread-scoped configuration a prompt can change: MCP approvals, and
    // hosted web search when a read-only turn denies a network the session
    // allows. app-server applies both only when a thread starts or resumes.
    let projectSkillsRevision = this.ctx.projectSkillsRevision;
    const needsThreadReload = (config: EngineTurnConfig): boolean =>
      Boolean(input.workflowResultTool) ||
      context?.promptThreadConfig !== promptThreadConfig(config) ||
      (!codexLoadsProjectSkills(config.policy) &&
        context?.projectSkillsRevision !== projectSkillsRevision);
    if (context && !context.materialized && needsThreadReload(promptConfig())) {
      // A thread that was never prompted has no rollout, so reloading it for
      // changed MCP approvals would lose it. Release it and start a fresh
      // thread that carries the selected configuration.
      await this.lifecycle.detachThread(context);
      context = undefined;
    }
    const hadAttachedContext = context !== undefined;
    // 4. Lazily create the Codex thread on first prompt.
    if (!context) {
      const started = await this.startPromptThread(session, promptConfig());
      if (!("threadId" in started)) return started;
      context = started;
    }
    // Re-read after thread/start: updateConfig can be accepted while that RPC is
    // in flight, and turn/start must use the configuration that won that race.
    const turnConfig = promptConfig();
    if (hadAttachedContext && needsThreadReload(turnConfig)) {
      // app-server's turn/start protocol has no `config` field. Reload an
      // already attached thread so MCP tools follow the selected reviewer and
      // attempt-scoped workflow permissions, and hosted web search follows a
      // read-only turn's network denial, before dispatch.
      context = await this.resumeThreadForPrompt(session.id, context, turnConfig);
    }
    // A watcher can invalidate the inventory while start/resume is in flight.
    // Rebuild with fresh exclusions before certifying this turn's configuration.
    for (
      let attempt = 0;
      !codexLoadsProjectSkills(turnConfig.policy) &&
      projectSkillsRevision !== this.ctx.projectSkillsRevision;
      attempt += 1
    ) {
      if (attempt >= 3) {
        context.promptThreadConfig = undefined;
        return {
          ok: false,
          status: 503,
          error: "Codex project skills kept changing; retry when the inventory settles",
        };
      }
      // Taken before the re-read below, so a change after it moves the
      // revision again and costs another pass.
      projectSkillsRevision = this.ctx.projectSkillsRevision;
      // app-server also announces plugin changes as skills/changed (its startup
      // plugin sync does, often during a cold child's first `thread/start`). A
      // thread whose disabled project skills are still exactly right keeps
      // running rather than being rebuilt.
      if (await this.ctx.options.engine.projectSkillsUnchanged(context.engineHandle)) continue;
      if (!context.materialized) {
        // No rollout exists until the first turn, so a reload has nothing to
        // resume from. Release the empty thread and start one from the current
        // inventory; nothing has been journaled yet.
        await this.lifecycle.detachThread(context, true);
        const started = await this.startPromptThread(session, turnConfig);
        if (!("threadId" in started)) return started;
        context = started;
        continue;
      }
      context = await this.resumeThreadForPrompt(session.id, context, turnConfig);
    }
    context.promptThreadConfig = promptThreadConfig(turnConfig);
    context.projectSkillsRevision = projectSkillsRevision;
    if (input.workflowResultTool && turnConfig.agentMcp) {
      // The turn can only finish by calling these tools: a graph activation
      // submits every slot through its own. Without one the model runs to the
      // end and pastes its result as text, which the backend waits on for
      // minutes before failing with no explanation.
      const submitTools = new Set(
        input.workflowResultTurn?.slots?.map((slot) => slot.tool) ?? [input.workflowResultTool],
      );
      for (const tool of submitTools) {
        const availability = await this.ctx.options.engine.workflowResultToolAvailability(
          context.threadId,
          tool,
        );
        if (availability.state === "missing") {
          return {
            ok: false,
            status: 424,
            error: `Codex could not offer ${tool} to this session: the orkestrator MCP server ${availability.reason}`,
          };
        }
      }
    }

    // Last admission check, with no await between it and the claim below: a
    // close that fenced the session during any of the awaits above must not
    // find a turn starting after it decided the thread was quiet.
    if (this.sessions.sessionAdmissionClosed(session)) return closingRefusal();
    // Another prompt claimed this thread, or journaled this id, during the
    // awaits above. Without this both could write `turn/start` for one id.
    this.ctx.registry.assertNoActiveTurn(context);
    if (this.ctx.journal.get(requestId) !== classifiedRecord) {
      throw new OverlappingTurnError(context.threadId);
    }
    context.dispatchInFlight = true;
    // The approval refusal reads the thread's marker, so it is armed before
    // every `turn/start` (a retry may dispatch on a replacement context) and
    // withdrawn when the turn proved not to run. `/session/:id/status` reports
    // the session's until its next turn, as Claude's bridge does, so that is
    // published only once the turn may be running.
    const armReadOnlySandboxOff = (target: ThreadContext) => {
      if (turnConfig.readOnlyCommandSandboxOff !== undefined) {
        target.readOnlyCommandSandboxOff = turnConfig.readOnlyCommandSandboxOff;
      } else delete target.readOnlyCommandSandboxOff;
    };
    const withdrawReadOnlySandboxOff = (target: ThreadContext) => {
      delete target.readOnlyCommandSandboxOff;
    };
    const publishReadOnlySandboxOff = () => {
      if (turnConfig.readOnlyCommandSandboxOff !== undefined) {
        session.readOnlyCommandSandboxOff = turnConfig.readOnlyCommandSandboxOff;
      } else delete session.readOnlyCommandSandboxOff;
    };
    armReadOnlySandboxOff(context);
    this.ctx.registry.setPhase(context, "starting");

    // `turn/start` applies the session's configured model but does not echo it
    // in its response and does not reliably emit `thread/settings/updated`.
    // Resolve the fallback only after `starting` closes the updateConfig window:
    // thread creation above is awaited, and an update accepted during that wait
    // must label the row with the same configuration `startTurn` will dispatch.
    // An engine-observed thread model or a later reroute still supersedes it.
    const modelForTurn = context.modelId ?? session.config.model;

    const suppressAsyncQuestions = hasEnvironmentInteractionFrame(input.prompt, "task");
    const userMessage = this.appendUserMessage(context, input.prompt, input.attachments);
    // Supersedes earlier coordinator questions only once the dispatch is
    // proven: on acceptance below, or when an ambiguous one is reconciled.
    this.ctx.registry.holdCoordinatorPrompt(context, userMessage, requestId);
    const assistantMessage: NormalizedMessage = {
      id: createMessageId(),
      role: "assistant",
      content: "",
      parts: [],
      createdAt: new Date(this.ctx.now()).toISOString(),
      revision: 1,
      ...(modelForTurn ? { modelId: modelForTurn } : {}),
      ...(isPlanReview ? { planReview: true } : {}),
    };
    const streamingState = this.lifecycle.stateFor(context.threadId);
    streamingState.publishedMessageId = assistantMessage.id;
    streamingState.publishedParts = [];
    streamingState.publishedModelId = assistantMessage.modelId;
    context.messages.push(assistantMessage);
    this.bumpMessageRevision(context);

    const provisionalSessionIds = [...context.bridgeSessionIds];
    let provisionalMessagesRetracted = false;
    const retractProvisionalMessages = () => {
      if (provisionalMessagesRetracted) return;
      provisionalMessagesRetracted = true;
      this.ctx.registry.settleCoordinatorPrompt(context!, requestId, false);
      this.retractPromptMessages(context!, provisionalSessionIds, [
        userMessage.id,
        assistantMessage.id,
      ]);
    };
    // A close fenced this session while an overload retry was waiting. The
    // overload proved the first attempt did not run, so the thread is idle and
    // the request id is safe to forget.
    const refuseRetryForClose = async (): Promise<PromptDispatchOutcome> => {
      context!.dispatchInFlight = false;
      withdrawReadOnlySandboxOff(context!);
      retractProvisionalMessages();
      this.ctx.registry.setPhase(context!, "idle");
      this.lifecycle.emitStatus(context!);
      await this.ctx.journal.forget(requestId);
      return closingRefusal();
    };
    // Set only after app-server explicitly says an initial attempt did not run.
    // It stays true throughout retry preparation, where any failure is still a
    // definite non-dispatch, and clears immediately before the replacement
    // turn/start enters its own ambiguous write window.
    let dispatchDefinitelyDidNotRun = false;
    for (const id of provisionalSessionIds) {
      // Direct renderer sends already have an optimistic user row, but prompts
      // dispatched by the backend queue do not. Publish the authoritative user
      // row as well as the assistant placeholder so every mounted client sees
      // the complete turn immediately. The renderer reconciles this echo with
      // any matching optimistic row.
      this.ctx.options.emit({
        type: "message.updated",
        sessionId: id,
        data: { message: userMessage },
      });
      this.ctx.options.emit({
        type: "message.updated",
        sessionId: id,
        data: { message: assistantMessage },
      });
    }
    this.lifecycle.emitStatus(context);

    const promptWithRecoveredContext = session.recoveredContextPending
      ? buildRecoveredContextPrompt(session.localMessages, executionPrompt)
      : executionPrompt;
    // A reload rebuilds this row from the rollout, which keeps only what was
    // sent. Where that cannot be read back as typed (a command's wire form,
    // the recovered transcript), the typed text is recorded once the turn is
    // accepted. The plan-mode preamble is stripped on reload without one.
    const recordsTypedPrompt = promptWithRecoveredContext !== input.prompt;
    const engineInput: EngineUserInput[] = withSkillInput(
      toEngineInput(
        isPlanReview
          ? wrapPromptForConversationMode(promptWithRecoveredContext, "plan")
          : promptWithRecoveredContext,
        input.attachments,
      ),
      skillInput,
    );
    // Give the probe a bounded chance to capture a pre-dispatch baseline.
    await this.ctx.callbacks.primeCommandChanges(context);
    try {
      // 5. Journal *before* the write: everything from here to `markAccepted` is
      //    the ambiguous window.
      await this.ctx.journal.markPrepared({
        requestId,
        bridgeSessionId: session.id,
        threadId: context.threadId,
      });

      let refusedCellOffset: number | undefined;
      const startTurn = async () => {
        const path = this.ctx.options.engine.rolloutPath(context!.threadId);
        refusedCellOffset = path
          ? await stat(path).then(
              (stats) => stats.size,
              (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? 0 : undefined),
            )
          : undefined;
        // Only an actual dispatch makes the restored policy live.
        session.policyPending = false;
        return this.ctx.options.engine.startTurn({
          handle: context!.engineHandle,
          input: engineInput,
          config: turnConfig,
          requestId,
          outputSchema: input.outputSchema,
        });
      };
      let turn;
      try {
        turn = await startTurn();
      } catch (error) {
        const failure = this.ctx.options.engine.classifyFailure(error);
        if (!isTabInitialPromptRequestId(requestId) || !failure.retryImmediately) {
          throw error;
        }
        dispatchDefinitelyDidNotRun = true;
        // Overload is the sole definite rejection: app-server guarantees the
        // turn did not run. Persist that fact throughout the delay so a bridge
        // shutdown cannot erase the only evidence that reusing this id is safe.
        // Generation recovery can start as soon as the failed request exposes a
        // dead child. It clears an unmaterialized context's `messages` property
        // when detaching that thread, so retain the actual array before the first
        // await in this recovery path. Capturing it after the journal write left
        // a race where the replacement turn ran with an empty local transcript.
        const retryMessages = context.messages;
        await this.ctx.journal.markRetryable(requestId);
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            this.ctx.options.initialPromptRetryDelayMs ?? DEFAULT_INITIAL_PROMPT_RETRY_DELAY_MS,
          ),
        );
        // A `deleteSession` claimed during the delay keeps the session registered until
        // its removal is published, which can outlast the delay; it is gone.
        const registeredSession = (): BridgeSession | undefined =>
          this.sessions.sessionDeleteClaimed(session)
            ? undefined
            : this.ctx.registry.getSession(session.id);
        let liveSession = registeredSession();
        if (
          !this.ctx.stopping &&
          liveSession === session &&
          this.sessions.sessionAdmissionClosed(session)
        ) {
          return await refuseRetryForClose();
        }
        if (this.ctx.stopping || liveSession !== session) {
          context.dispatchInFlight = false;
          withdrawReadOnlySandboxOff(context);
          // The phase was moved to `starting` before the dispatch, and `starting`
          // reports `running`. Settling it is not optional: the thread can outlive
          // this bridge session (another tab may share it, and `releaseSession`
          // only drops the thread once the last reference goes), so an unsettled
          // context would 409 every later prompt with nothing scheduled to
          // resolve it. `failed` rather than `idle` because it carries the reason
          // to the surviving tabs, and it matches the rejected-dispatch exit
          // below — the overload already proved this turn did not run, so this is
          // not a `cancelling`/`recovering` phase that must keep reporting busy.
          if (liveSession === session) {
            retractProvisionalMessages();
            this.ctx.registry.setPhase(context, "failed", "Codex bridge is stopping");
            this.lifecycle.emitStatus(context);
            // The marker was persisted before the delay, so shutdown can return
            // without launching work or writing new state after engine stop.
            return { ok: false, status: 503, error: "Codex bridge is stopping" };
          }
          retractProvisionalMessages();
          this.ctx.registry.setPhase(context, "failed", "Session was deleted before its retry");
          this.lifecycle.emitStatus(context);
          // A deleted session has no consumer to rehydrate this marker and must
          // never launch work after its final tab has gone away.
          await this.ctx.journal.forget(requestId);
          return { ok: false, status: 404, error: "Session not found" };
        }

        // The child may restart while the retry is deliberately delayed. Wait
        // for generation recovery, then resolve the handle again instead of
        // dispatching through the closure's pre-restart context. An initial
        // prompt's empty thread has no rollout and is intentionally discarded by
        // generation recovery, so recreate it and carry the already-published
        // optimistic transcript onto the replacement context.
        await this.ctx.generationRecovery;
        liveSession = registeredSession();
        if (
          !this.ctx.stopping &&
          liveSession === session &&
          this.sessions.sessionAdmissionClosed(session)
        ) {
          return await refuseRetryForClose();
        }
        if (this.ctx.stopping || liveSession !== session) {
          context.dispatchInFlight = false;
          withdrawReadOnlySandboxOff(context);
          const message = this.ctx.stopping
            ? "Codex bridge stopped during retry recovery"
            : "Session was deleted during retry recovery";
          retractProvisionalMessages();
          this.ctx.registry.setPhase(context, "failed", message);
          this.lifecycle.emitStatus(context);
          if (liveSession !== session) await this.ctx.journal.forget(requestId);
          return {
            ok: false,
            status: liveSession === session ? 503 : 404,
            error: message,
          };
        }
        const staleContext = context;
        let reboundContext = await this.ctx.callbacks.ensureAttached(session.id);
        // The replacement child can still be inside supervisor startup when the
        // delay expires. In that case the wait above observes the prior settled
        // recovery; ensureAttached is the RPC that finishes startup and publishes
        // the new generation event. Wait again, then discard any context that
        // recovery detached while that RPC was in flight.
        await this.ctx.generationRecovery;
        reboundContext = this.ctx.registry.getThreadForSession(session.id);
        if (reboundContext) {
          context = reboundContext;
          // Recovery can win the race and create the replacement canonical
          // context before this retry resumes. That context may have hydrated an
          // empty, not-yet-materialized rollout, so carry the optimistic exchange
          // just as the explicit thread/start path below does. Merge by id in
          // case re-attachment did recover part of the same transcript.
          if (context.messages !== retryMessages) {
            const reboundMessageIds = new Set(context.messages.map((message) => message.id));
            context.messages.push(
              ...retryMessages.filter((message) => !reboundMessageIds.has(message.id)),
            );
          }
        } else {
          let thread;
          try {
            thread = await this.ctx.options.engine.startThread({ config: turnConfig });
          } catch (error) {
            const message =
              error instanceof Error
                ? error.message
                : "Codex failed to create a replacement thread";
            staleContext.dispatchInFlight = false;
            withdrawReadOnlySandboxOff(staleContext);
            retractProvisionalMessages();
            this.ctx.registry.setPhase(staleContext, "failed", message);
            this.lifecycle.emitStatus(staleContext);
            return { ok: false, status: 503, error: message };
          }
          if (!thread.id) {
            const message = "Codex did not return a thread id";
            staleContext.dispatchInFlight = false;
            withdrawReadOnlySandboxOff(staleContext);
            retractProvisionalMessages();
            this.ctx.registry.setPhase(staleContext, "failed", message);
            this.lifecycle.emitStatus(staleContext);
            return { ok: false, status: 503, error: message };
          }
          invalidateTranscriptCatalogCache();
          context = this.ctx.registry.attach(session.id, thread.id, {
            engineHandle: thread.handle,
            engineGeneration: this.ctx.options.engine.info().generation,
            cwd: thread.cwd,
            modelId: thread.model,
            transcriptHydrated: true,
          });
          if (thread.model) {
            assistantMessage.modelId = thread.model;
          }
        }
        if (context === reboundContext && needsThreadReload(turnConfig)) {
          // Generation recovery resumes with the durable session config, which
          // omits prompt-scoped approval overrides. Reapply them before the
          // retry enters the ambiguous turn/start window.
          context = await this.resumeThreadForPrompt(session.id, context, turnConfig);
        }
        context.promptThreadConfig = promptThreadConfig(turnConfig);
        context.projectSkillsRevision = projectSkillsRevision;
        // Close the overlap window before the first await below, exactly as the
        // main dispatch path does. Recovery leaves a re-attached thread `idle`
        // with `turnStartedAt` cleared, so this also restores the busy state a
        // shared tab needs to see; `starting` reports `running`.
        context.dispatchInFlight = true;
        this.ctx.registry.setPhase(context, "starting");
        if (context !== staleContext) {
          // Only the replacement-thread branch above can reach this today: every
          // path that removes a thread from the registry also clears the session
          // binding, so `ensureAttached` returns undefined rather than a second
          // context. Kept as a guard rather than an assertion because the cost is
          // one identity check, and a future rebind would otherwise silently lose
          // the optimistic exchange published before the rejected dispatch.
          context.messages = retryMessages;
          const replacementState = this.lifecycle.stateFor(context.threadId);
          replacementState.publishedMessageId = assistantMessage.id;
          replacementState.publishedParts = [];
          replacementState.publishedModelId = assistantMessage.modelId;
          await this.ctx.callbacks.persistSession(session);
        }
        await this.ctx.journal.markPrepared({
          requestId,
          bridgeSessionId: session.id,
          threadId: context.threadId,
        });
        dispatchDefinitelyDidNotRun = false;
        // A replacement or re-attached context carries no marker of its own;
        // without this its approvals would be parked instead of declined.
        if (context !== staleContext) withdrawReadOnlySandboxOff(staleContext);
        armReadOnlySandboxOff(context);
        turn = await startTurn();
      }
      // Both halves of the exchange, so "fork from here" works on either bubble
      // for the lifetime of this process; hydration re-derives the same ids from
      // the rollout afterwards.
      userMessage.turnId = turn.turnId;
      assistantMessage.turnId = turn.turnId;

      await this.ctx.journal.markAccepted(requestId, {
        threadId: context.threadId,
        turnId: turn.turnId,
      });
      publishReadOnlySandboxOff();
      session.lastAcceptedRequestId = requestId;
      this.ctx.registry.noteCoordinatorPrompt(context, userMessage, requestId);
      session.recoveredContextPending = false;
      if (recordsTypedPrompt) {
        const sent = engineInput.find(
          (item): item is Extract<EngineUserInput, { type: "text" }> => item.type === "text",
        );
        if (sent) {
          // Failure-silent and serialized per thread; a reload's read waits for it.
          void recordTypedPrompt(
            this.ctx.options.codexHome,
            context.threadId,
            turn.turnId,
            sent.text,
            userMessage.content,
          );
        }
      }
      // A new accepted user turn supersedes the restart notice for every tab
      // sharing this Codex thread, including tabs restored but not attached.
      const clearedRestartNotices = this.ctx.registry
        .boundSessionsForThread(context.threadId)
        .filter((entry) => {
          if (!entry.restartFailure) return false;
          entry.restartFailure = undefined;
          return true;
        });

      // The user message is persisted now, so the thread has a rollout and can be
      // detached and resumed later.
      context.materialized = true;
      const ledgerSessions = input.outputSchema
        ? this.ctx.registry.recordStructuredOutputTurn(context.threadId, turn.turnId, false)
        : [];
      await Promise.all(
        [...new Set([session, ...ledgerSessions, ...clearedRestartNotices])].map((entry) =>
          this.ctx.callbacks.persistSession(entry),
        ),
      );

      const accumulator = new TurnAccumulator({
        threadId: context.threadId,
        turnId: turn.turnId,
        requestId,
        engineGeneration: turn.engineGeneration,
        assistantMessageId: assistantMessage.id,
        configurationRevision: session.configurationRevision,
        expectsStructuredOutput: input.outputSchema !== undefined,
        suppressAsyncQuestions,
        startedAt: context.turnStartedAt,
      });
      accumulator.markRunning();
      // A capacity refusal continues this turn with the same configuration.
      accumulator.capacityRetry = {
        config: turnConfig,
        ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
        attempt: 1,
      };
      context.activeTurn = accumulator;
      context.engineGeneration = turn.engineGeneration;
      context.dispatchInFlight = false;
      this.ctx.registry.setPhase(context, "running");
      // Re-read: `recoverAfterGenerationChange` releases runtime state for an
      // unmaterialized thread — precisely a first prompt in flight — so the
      // reference captured before the dispatch may now be orphaned. Every later
      // reader goes through `stateFor`, and writing the streaming identity to a
      // dead object would leave the turn running but never streaming.
      const liveState = this.lifecycle.stateFor(context.threadId);
      liveState.refusedCellOffset = refusedCellOffset;
      this.lifecycle.beginAssistantTurnRender(liveState, assistantMessage);

      // The turn is registered now, so anything that arrived while `turn/start`
      // was still in flight can be applied. A fast turn may already have
      // completed here, which is why this runs before returning.
      this.lifecycle.drainPendingEvents(context, turn.turnId);

      return {
        ok: true,
        result: {
          status: "processing",
          requestId,
          threadId: context.threadId,
          turnId: turn.turnId,
          turnStartedAt: context.turnStartedAt,
        },
      };
    } catch (error) {
      context.dispatchInFlight = false;
      if (error instanceof DispatchJournalAdmissionError) {
        withdrawReadOnlySandboxOff(context);
        retractProvisionalMessages();
        this.ctx.registry.setPhase(context, "failed", error.message);
        this.lifecycle.emitStatus(context);
        this.ctx.options.emit({
          type: "session.error",
          sessionId: session.id,
          data: { error: error.message, code: "dispatch_journal_capacity" },
        });
        return { ok: false, status: 503, error: error.message };
      }
      const classified = this.ctx.options.engine.classifyFailure(error);
      let ambiguousResolution: AmbiguousDispatchResolution | undefined;

      /**
       * A rejected dispatch definitely did not run, so the session is genuinely
       * idle again. An ambiguous one might be running: report `recovering` rather
       * than idle, so nothing advances a build phase or accepts a new prompt on a
       * turn that may still be executing.
       */
      if (classified.class === "rejected" || dispatchDefinitelyDidNotRun) {
        withdrawReadOnlySandboxOff(context);
        retractProvisionalMessages();
        this.ctx.registry.setPhase(context, "failed", classified.engineError.message);
        await this.ctx.journal.markRetryable(requestId);
      } else {
        ambiguousResolution = await this.settleAmbiguousDispatch(
          context,
          requestId,
          assistantMessage.id,
          { suppressAsyncQuestions },
        );
        // `absent` is a *proven* non-dispatch, exactly like an explicit
        // rejection: persisted history is the one authority that can say the write
        // never landed, and it said no turn ever carried this request. Withdraw
        // the exchange announced before the write, or the renderer keeps a
        // prompt bubble and a blank reply for a turn that never existed — its
        // own rollback targets the optimistic id, which this turn's authoritative
        // user echo has already retired.
        //
        // `attached` and `terminal` must keep the rows: that turn really ran.
        // `recovering` is still unknown, and retracting there would erase a
        // prompt that may be executing.
        if (ambiguousResolution === "absent") {
          withdrawReadOnlySandboxOff(context);
          retractProvisionalMessages();
        }
        // A turn proven to have run to its end ran under this turn's sandbox
        // decision, so the session reports it, as an accepted turn would.
        if (ambiguousResolution === "terminal") publishReadOnlySandboxOff();
      }

      if (ambiguousResolution === "attached" || ambiguousResolution === "recovering") {
        // A lost turn/start response is not a rejected prompt. The provider may
        // still be executing it, so keep structured output pending and return
        // the same accepted/processing contract as an ordinary dispatch.
        if (ambiguousResolution === "attached") {
          session.lastAcceptedRequestId = requestId;
        }
        // The turn ran or may be running under this turn's sandbox decision.
        publishReadOnlySandboxOff();
        await this.ctx.callbacks.persistSession(session);
        this.lifecycle.emitStatus(context);
        return {
          ok: true,
          result: {
            status: "processing",
            requestId,
            threadId: context.threadId,
            ...(ambiguousResolution === "attached" && context.activeTurn
              ? { turnId: context.activeTurn.turnId }
              : {}),
            ...(context.turnStartedAt ? { turnStartedAt: context.turnStartedAt } : {}),
            duplicate: true,
          },
        };
      }

      if (input.outputSchema) {
        const marker =
          `${classified.engineError.code ?? ""} ${classified.engineError.message}`.toLowerCase();
        const compactMarker = marker.replace(/[^a-z0-9]/g, "");
        session.structuredOutput = structuredOutputFailure(
          "codex",
          (marker.includes("structured") && marker.includes("retr")) ||
            compactMarker.includes("structuredoutputretry")
            ? "schema_retry_exhausted"
            : "provider_error",
          classified.engineError.message,
          {
            requestId,
            details: classified.engineError.code
              ? { code: classified.engineError.code }
              : undefined,
          },
        );
        await this.ctx.callbacks.persistSession(session);
        this.ctx.options.emit({
          type: "session.structured-output",
          sessionId: session.id,
          data: { structuredOutput: session.structuredOutput },
        });
      }
      this.lifecycle.emitStatus(context);
      this.ctx.options.emit({
        type: "session.error",
        sessionId: session.id,
        data: { error: classified.engineError.message, code: classified.engineError.code },
      });
      return { ok: false, status: 503, error: classified.engineError.message };
    }
  }

  /**
   * Starts and attaches a session's Codex thread for a prompt, or the refusal
   * to answer with. The thread has no rollout until its first turn.
   */
  private async startPromptThread(
    session: BridgeSession,
    config: EngineTurnConfig,
  ): Promise<ThreadContext | PromptDispatchOutcome> {
    if (this.sessions.sessionAdmissionClosed(session)) return closingRefusal();
    const thread = await this.ctx.options.engine.startThread({ config });
    if (!thread.id) return { ok: false, status: 503, error: "Codex did not return a thread id" };
    if (this.sessions.sessionAdmissionClosed(session)) {
      // Close retired the session during `thread/start`. Attaching now would
      // bind a thread to a session nothing references; the empty thread has
      // no rollout, so releasing it loses nothing.
      await this.ctx.options.engine.unsubscribeThread(thread.handle).catch(() => undefined);
      return closingRefusal();
    }
    // A new thread means a new rollout on disk; the next /session/list must
    // not answer from a catalog scanned before it existed.
    invalidateTranscriptCatalogCache();
    const context = this.ctx.registry.attach(session.id, thread.id, {
      engineHandle: thread.handle,
      engineGeneration: this.ctx.options.engine.info().generation,
      cwd: thread.cwd,
      modelId: thread.model,
      transcriptHydrated: true,
    });
    context.promptThreadConfig = promptThreadConfig(config);
    await this.ctx.callbacks.persistSession(session);
    return context;
  }

  /**
   * Applies the prompt's thread-scoped MCP configuration to an attached thread.
   * A plain `thread/resume` would rejoin the loaded thread and keep its old MCP
   * servers, so this reloads it (see `AppServerEngine.reloadThread`).
   */
  private async resumeThreadForPrompt(
    sessionId: string,
    context: ThreadContext,
    config: EngineTurnConfig,
  ): Promise<ThreadContext> {
    let thread;
    try {
      thread = await this.ctx.options.engine.reloadThread(context.engineHandle, { config });
    } catch (error) {
      // Unsubscribe or resume failed. Make the next request re-attach rather
      // than dispatch through the dropped handle. A plain resume may rejoin
      // the still-loaded thread, so no configuration is certified until a
      // successful reload (or a new process generation).
      context.promptThreadConfig = undefined;
      context.unsubscribed = true;
      throw error;
    }
    if (!thread.id) throw new Error("Codex did not return a thread id");
    return this.ctx.registry.attach(sessionId, thread.id, {
      engineHandle: thread.handle,
      engineGeneration: this.ctx.options.engine.info().generation,
      cwd: thread.cwd ?? context.cwd,
      name: thread.name ?? context.name,
      modelId: thread.model ?? context.modelId,
      transcriptHydrated: context.transcriptHydrated,
    });
  }

  /**
   * Resolves an ambiguous `turn/start` failure to a definite phase.
   *
   * The dispatch is **never** re-sent — only an explicit overload proves a turn
   * did not run — but leaving the thread in `recovering` is not neutral either:
   * it reports `running`, so `assertNoActiveTurn` rejects every later prompt with
   * a 409 and the session is bricked. persisted history is the one authority that can
   * say whether the write landed, so ask it and settle from the answer.
   */
  async settleAmbiguousDispatch(
    context: ThreadContext,
    requestId: string,
    assistantMessageId: string,
    options: {
      forgetIfAbsent?: boolean;
      suppressAsyncQuestions?: boolean;
      /** Someone asked an earlier bridge process to stop this turn. */
      stoppedBy?: "user" | "session";
    } = {},
  ): Promise<AmbiguousDispatchResolution> {
    this.ctx.registry.setPhase(context, "recovering");
    let accumulator = context.activeTurn;
    if (!accumulator || accumulator.requestId !== requestId) {
      accumulator = new TurnAccumulator({
        threadId: context.threadId,
        turnId: unconfirmedTurnId(requestId),
        suppressAsyncQuestions: options.suppressAsyncQuestions,
        requestId,
        engineGeneration: this.ctx.options.engine.info().generation,
        assistantMessageId,
        configurationRevision: Math.max(
          0,
          ...[...context.bridgeSessionIds].map(
            (sessionId) => this.ctx.registry.getSession(sessionId)?.configurationRevision ?? 0,
          ),
        ),
        startedAt:
          context.turnStartedAt ??
          context.messages.find((message) => message.id === assistantMessageId)?.createdAt ??
          new Date(this.ctx.now()).toISOString(),
        expectsStructuredOutput: [...context.bridgeSessionIds].some(
          (sessionId) =>
            this.ctx.registry.getSession(sessionId)?.structuredOutputRequestId === requestId,
        ),
      });
      accumulator.markRunning();
      if (options.stoppedBy) accumulator.markCancelling(options.stoppedBy);
      context.activeTurn = accumulator;
      // `recovering` was set before the accumulator existed. Re-apply it so the
      // registry can adopt the recovered backend/rollout timestamp immediately.
      this.ctx.registry.setPhase(context, "recovering");
      // Goes through the shared helper so the publish baseline is reset with the
      // render state. Resetting only `render` left the first publish of this
      // recovered row emitting a patch against the previous turn's parts.
      const recoveredModelId = context.messages.find(
        (message) => message.id === assistantMessageId,
      )?.modelId;
      this.lifecycle.beginAssistantTurnRender(this.lifecycle.stateFor(context.threadId), {
        id: assistantMessageId,
        ...(recoveredModelId ? { modelId: recoveredModelId } : {}),
      });
    }

    accumulator.providerRequestId = this.ctx.journal.get(requestId)?.providerRequestId ?? requestId;

    // Armed before the read so a reconciliation that hangs or throws still ends
    // in a definite phase.
    this.scheduleRecoveryBackstop(context);
    let outcome: Awaited<ReturnType<AppServerEngine["reconcileRequest"]>>;
    try {
      outcome = await this.ctx.options.engine.reconcileRequest(
        context.threadId,
        accumulator.providerRequestId,
      );
    } catch (error) {
      log.warn("dispatch.reconcile-failed", {
        requestId,
        threadId: context.threadId,
        error: formatLogError(error, { stack: false }),
      });
      return "recovering";
    }

    if (outcome.result === "attach") {
      // It really is executing. Adopt the turn so its terminal event finalizes
      // the transcript instead of arriving for a turn nobody is tracking.
      await this.ctx.journal.markAccepted(requestId, {
        threadId: context.threadId,
        turnId: outcome.turnId!,
      });
      // The turn that carried the recovered transcript did run, so the next
      // prompt must not prepend it a second time.
      this.clearRecoveredContextPending(context);
      accumulator.turnId = outcome.turnId!;
      accumulator.engineGeneration = this.ctx.options.engine.info().generation;
      this.clearRecoveryBackstop(context.threadId);
      this.ctx.registry.settleCoordinatorPrompt(context, requestId, true);
      this.ctx.registry.setPhase(context, "running");
      // Anything that arrived for this turn while it had no owner.
      this.lifecycle.drainPendingEvents(context, outcome.turnId!);
      return "attached";
    }

    this.clearRecoveryBackstop(context.threadId);
    context.activeTurn = null;
    // Proven either way now: a turn carried this request, or none ever did.
    this.ctx.registry.settleCoordinatorPrompt(context, requestId, outcome.result === "terminal");
    if (outcome.result === "terminal") {
      if (outcome.status === "interrupted") {
        // This unresolved record survived a bridge-process restart. A stop
        // whose turn never settled before it arrives here as `stoppedBy`.
        context.activeTurn = accumulator;
        accumulator.turnId = outcome.turnId ?? accumulator.turnId;
        this.lifecycle.completeRecoveredTurn(accumulator, "interrupted");
        await this.lifecycle.runFinalization(context, accumulator);
        this.clearRecoveredContextPending(context);
        return "terminal";
      }
      await this.ctx.journal.markTerminal(requestId, outcome.status ?? "completed", {
        threadId: context.threadId,
        turnId: outcome.turnId,
      });
      // It ran to completion carrying the recovered transcript; do not resend it.
      this.clearRecoveredContextPending(context);
      this.ctx.registry.setPhase(
        context,
        outcome.status === "failed" ? "failed" : "idle",
        AMBIGUOUS_DISPATCH_FAILURE_MESSAGE,
      );
      this.notifyThreadActivity();
      return "terminal";
    }

    // Absent: provably never executed, so release the id for a clean retry.
    if (options.forgetIfAbsent !== false) {
      await this.ctx.journal.forget(requestId);
    } else {
      await this.ctx.journal.markTerminal(requestId, "failed", {
        threadId: context.threadId,
        turnId: outcome.turnId,
      });
    }
    this.ctx.registry.setPhase(context, "failed", AMBIGUOUS_DISPATCH_FAILURE_MESSAGE);
    this.notifyThreadActivity();
    return "absent";
  }

  /**
   * Escalates unresolved ambiguity by replacing the child.
   *
   * A timeout alone proves nothing about whether the turn is executing. Killing
   * its generation is the only safe way to release the overlap guard.
   */
  scheduleRecoveryBackstop(context: ThreadContext): void {
    this.clearRecoveryBackstop(context.threadId);
    const timeoutMs =
      this.ctx.options.ambiguousRecoveryTimeoutMs ?? DEFAULT_AMBIGUOUS_RECOVERY_TIMEOUT_MS;
    const timer = setTimeout(() => {
      this.ctx.recoveryBackstops.delete(context.threadId);
      void this.restartForAmbiguousDispatch(context.threadId);
    }, timeoutMs);
    timer.unref?.();
    this.ctx.recoveryBackstops.set(context.threadId, timer);
  }

  async restartForAmbiguousDispatch(threadId: string): Promise<void> {
    const context = this.ctx.registry.getThread(threadId);
    if (!context || context.phase !== "recovering") return;
    try {
      await this.ctx.options.engine
        .getSupervisor()
        .restartNow(`ambiguous dispatch on thread ${threadId}`);
      await this.ctx.generationRecovery;
    } catch (error) {
      // Safe failure: keep the overlap guard in recovering. Reporting failed/idle
      // here would permit a second turn without proof that the first stopped.
      const message = error instanceof Error ? error.message : "Failed to restart Codex safely";
      for (const sessionId of context.bridgeSessionIds) {
        this.ctx.options.emit({
          type: "session.error",
          sessionId,
          data: { error: message },
        });
      }
      /**
       * Re-arm rather than give up.
       *
       * A restart can fail for reasons that clear on their own — an open circuit
       * breaker, transient pidfile ownership contention. The backstop timer
       * already removed itself before calling us, so without this the thread
       * stays `recovering` (reported as `running`) with nothing left to move it,
       * and every later prompt 409s until an unrelated generation change.
       */
      const current = this.ctx.registry.getThread(threadId);
      if (current && current.phase === "recovering") {
        this.scheduleRecoveryBackstop(current);
      }
    }
  }

  /**
   * Marks the recovered-rollout transcript as delivered for every session on the
   * thread. Only the clean `markAccepted` path clears this inline; reconciliation
   * has to do the same whenever it proves the carrying turn actually ran.
   */
  clearRecoveredContextPending(context: ThreadContext): void {
    for (const sessionId of context.bridgeSessionIds) {
      const session = this.ctx.registry.getSession(sessionId);
      if (session) session.recoveredContextPending = false;
    }
  }

  /**
   * Advances every bridge view of the canonical thread transcript together,
   * noting each of the `revised` rows a newer row already follows in
   * `BridgeSession.revisedRows`.
   *
   * Noted here, in the same step as the bump, never when the change is sent:
   * a read between the two would cache a token without the row, and a later
   * note bumps nothing, so that reader would be told "unchanged" for good. A
   * send can also be dropped (an ordered-event overflow), which must not lose
   * the note. The newest row is in every live window, so only rows behind it
   * are noted; noting every write would carry rows that merely aged out of
   * the window in every snapshot.
   */
  bumpMessageRevision(context: ThreadContext, revised: readonly NormalizedMessage[] = []): void {
    const newestId = context.messages.at(-1)?.id;
    const noted = revised.filter((message) => message.id !== newestId);
    for (const sessionId of context.bridgeSessionIds) {
      const session = this.ctx.registry.getSession(sessionId);
      if (!session) continue;
      session.messageRevision += 1;
      if (noted.length === 0) continue;
      const rows = (session.revisedRows ??= new RecentlyRevisedRows());
      for (const message of noted) rows.note(message.id);
    }
  }

  /**
   * Removes a prompt exchange that was announced before dispatch but is now
   * known not to have run. The original context can be detached during the
   * initial-prompt retry path, so clean both it and any live replacement before
   * publishing removal frames to every client that saw the provisional rows.
   */
  retractPromptMessages(
    context: ThreadContext,
    sessionIds: readonly string[],
    messageIds: readonly string[],
  ): void {
    const ids = new Set(messageIds);
    const contexts = new Set<ThreadContext>([context]);
    for (const sessionId of sessionIds) {
      const liveContext = this.ctx.registry.getThreadForSession(sessionId);
      if (liveContext) contexts.add(liveContext);
    }
    for (const candidate of contexts) {
      candidate.messages = candidate.messages.filter((message) => !ids.has(message.id));
    }

    for (const sessionId of sessionIds) {
      const session = this.ctx.registry.getSession(sessionId);
      if (session) session.messageRevision += 1;
      for (const removedMessageId of messageIds) {
        this.ctx.options.emit({
          type: "message.updated",
          sessionId,
          data: { removedMessageId },
        });
      }
    }
  }

  clearRecoveryBackstop(threadId: string): void {
    const timer = this.ctx.recoveryBackstops.get(threadId);
    if (!timer) return;
    clearTimeout(timer);
    this.ctx.recoveryBackstops.delete(threadId);
  }

  appendUserMessage(
    context: ThreadContext,
    prompt: string,
    attachments: PromptAttachmentInput[],
  ): NormalizedMessage {
    // The coordinator preamble is authority for the model, not something the
    // user typed. Strip it here so the transcript row shows their message
    // instead of the injected block; the wire prompt is unaffected.
    const displayed = stripCoordinatorContext(prompt);
    const parts: NormalizedPart[] = [];
    if (displayed.length > 0) parts.push({ type: "text", content: displayed });
    for (const attachment of attachments) {
      // `content` is the path, not the filename: this row has to be identical
      // to the one `extractAttachmentTags` rebuilds after a rehydration, and
      // the renderer reads the path from `content` to load the bytes. An inline
      // `dataUrl` is still preferred for `fileUrl` while we have it, since it
      // shows the thumbnail without a workspace read.
      parts.push({
        type: "file",
        content: attachment.path,
        fileUrl: attachment.dataUrl || attachment.path,
        ...(attachment.filename ? { filename: attachment.filename } : {}),
      });
    }
    const message: NormalizedMessage = {
      id: createMessageId(),
      role: "user",
      content: displayed,
      parts,
      createdAt: new Date(this.ctx.now()).toISOString(),
    };
    context.messages.push(message);
    return message;
  }

  // ------------------------------------------------------------ commands

  /**
   * Enhanced command catalogue for one session.
   *
   * A metadata read: it checks the session exists but never touches
   * `lastAccessed`, hydrates a transcript or re-attaches a thread, and skill
   * discovery lists the workspace without resuming any thread.
   */
  async getCommandCatalogue(sessionId: string): Promise<BridgeCommandCatalogueResponse> {
    if (!this.ctx.registry.getSession(sessionId)) {
      return {
        catalogueVersion: NATIVE_AGENT_COMMAND_CATALOGUE_VERSION,
        status: "missing",
        commands: [],
      };
    }
    return this.ctx.commandCatalogue.list(
      codexLoadsProjectSkills(this.ctx.registry.getSession(sessionId)?.config.policy),
    );
  }

  async refreshCommandCatalogue(
    sessionId: string,
  ): Promise<{ outcome: NativeAgentCommandRefreshOutcome; message?: string }> {
    if (!this.ctx.registry.getSession(sessionId)) {
      return { outcome: "failed", message: "Session not found" };
    }
    return this.ctx.commandCatalogue.refresh();
  }

  /** `/models`: the catalogue the model picker uses, with the current selection. */
  async modelsListText(session: BridgeSession): Promise<string> {
    const { models } = await this.ctx.callbacks.listModels();
    const current = session.config.model || models[0]?.id || "UNCONFIRMED";
    return [
      "Available Codex models:",
      ...models.map(
        (model: BridgeModel) =>
          `- ${model.id}${model.id === current ? " (current)" : ""}${model.description ? `: ${model.description}` : ""}`,
      ),
    ].join("\n");
  }

  /** Answers a built-in command without involving Codex at all. */
  emitLocalResponse(session: BridgeSession, prompt: string, response: string): void {
    const userMessage: NormalizedMessage = {
      id: createMessageId(),
      role: "user",
      content: prompt,
      parts: [{ type: "text", content: prompt }],
      createdAt: new Date(this.ctx.now()).toISOString(),
    };
    const assistantMessage: NormalizedMessage = {
      id: createMessageId(),
      role: "assistant",
      content: response,
      parts: [{ type: "text", content: response }],
      createdAt: new Date(this.ctx.now()).toISOString(),
    };
    // Capped: these have no rollout to fall back on and survive detaching, so
    // they are the one transcript buffer nothing else ever evicts.
    this.ctx.registry.appendLocalMessages(session, userMessage, assistantMessage);

    for (const message of [userMessage, assistantMessage]) {
      this.ctx.options.emit({
        type: "message.updated",
        sessionId: session.id,
        data: { message },
      });
    }
    this.ctx.options.emit({ type: "session.updated", sessionId: session.id });
    this.ctx.options.emit({
      type: "session.idle",
      sessionId: session.id,
      data: { title: session.title },
    });
  }

  messagesForSession(session: BridgeSession, context: ThreadContext): NormalizedMessage[] {
    if (session.localMessages.length === 0) return context.messages;
    // Context order is authoritative (steers can be inserted above already
    // opened response rows). Only local commands need a timestamp merge.
    const messages = [...context.messages];
    for (const local of [...session.localMessages].sort((left, right) =>
      left.createdAt.localeCompare(right.createdAt),
    )) {
      const next = messages.findIndex((message) => message.createdAt > local.createdAt);
      messages.splice(next < 0 ? messages.length : next, 0, local);
    }
    return messages;
  }

  threadHasActiveWork(context: ThreadContext): boolean {
    return (
      context.activeTurn !== null ||
      context.dispatchInFlight ||
      context.compacting ||
      phaseToExternalStatus(context.phase) === "running"
    );
  }

  reloadStoredAccountLogin(): Promise<void> {
    if (this.ctx.accountReload) return this.ctx.accountReload;
    if (this.ctx.stopping) {
      this.ctx.options.engine.cancelStoredAccountReload();
      return Promise.resolve();
    }
    // Publish the fence synchronously, before any new prompt/review can enter.
    // Existing admissions may still need RPCs for preparation or dispatch: do
    // not install the supervisor's drain gate until those calls have settled.
    const reload = (async () => {
      await Promise.race([
        Promise.all(this.ctx.admittedDispatches),
        this.ctx.dispatchAdmissionStopped,
      ]);
      if (this.ctx.stopping) {
        this.ctx.options.engine.cancelStoredAccountReload();
        return;
      }
      const generation = this.ctx.options.engine.info().generation;
      await this.ctx.options.engine.reloadAccountFromStoredLogin({
        hasActiveTurns: () => this.hasActiveWorkOtherThan(null),
        waitForIdle: () => this.waitForAllThreadsIdle(generation),
      });
      // Rebind every loaded thread before reopening dispatch admission.
      await this.ctx.generationRecovery;
    })();
    const settled = reload.finally(() => {
      if (this.ctx.accountReload === settled) this.ctx.accountReload = null;
    });
    this.ctx.accountReload = settled;
    return settled;
  }

  /** Active work anywhere except the thread asking, which never waits on itself. */
  hasActiveWorkOtherThan(threadId: string | null | undefined): boolean {
    return this.ctx.registry
      .listThreads()
      .some((entry) => entry.threadId !== threadId && this.threadHasActiveWork(entry));
  }

  /** Wakes the drain; over-notifying is free because it re-checks the registry. */
  notifyThreadActivity(): void {
    if (this.ctx.idleWaiters.size === 0) return;
    const waiters = [...this.ctx.idleWaiters];
    this.ctx.idleWaiters.clear();
    for (const wake of waiters) wake();
  }

  /**
   * Waits for other threads' turns to finish before the child is replaced.
   *
   * Three properties are load-bearing, because this runs inside the supervisor's
   * drain and therefore blocks *every* RPC in the environment:
   *
   *   - it is driven by turn transitions, not by a spin;
   *   - it never waits on the calling thread, which is about to dispatch itself;
   *   - it gives up at a deadline, so a turn that never reports terminal costs one
   *     interrupted turn rather than a wedged bridge.
   */
  async waitForAllThreadsIdle(
    expectedGeneration: EngineGeneration,
    options: { excludeThreadId?: string | null } = {},
  ): Promise<void> {
    // Deliberately real time, not the injected clock: this bounds an actual wait
    // on real timers, and a frozen test clock must not disable the deadline.
    const deadline =
      Date.now() +
      (this.ctx.options.environmentDrainTimeoutMs ?? DEFAULT_ENVIRONMENT_DRAIN_TIMEOUT_MS);

    while (this.hasActiveWorkOtherThan(options.excludeThreadId)) {
      if (this.ctx.stopping || this.shouldAbandonDrain(expectedGeneration)) return;
      if (Date.now() >= deadline) {
        log.warn("app-server.drain-expired");
        return;
      }
      await this.waitForThreadActivity();
    }
  }

  /** True when nothing this drain is waiting for can still finish. */
  shouldAbandonDrain(expectedGeneration: EngineGeneration): boolean {
    if (this.ctx.options.engine.info().generation !== expectedGeneration) return true;
    const health = this.ctx.options.engine.getHealth();
    if (health.state === "restarting" || health.state === "failed" || health.state === "stopped") {
      return true;
    }
    // `draining` covers two cases. The environment drain that called us still
    // owns a live child, so its turns can genuinely still finish; a shutdown
    // drain has already released the generation, so nothing ever will.
    return health.state === "draining" && health.pid === null;
  }

  waitForThreadActivity(): Promise<void> {
    return new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        this.ctx.idleWaiters.delete(wake);
        resolve();
      };
      // Backstop only: a phase change that forgets to notify must not strand the
      // drain until its deadline.
      const timer = setTimeout(() => {
        this.ctx.idleWaiters.delete(wake);
        resolve();
      }, IDLE_WAIT_POLL_MS);
      timer.unref?.();
      this.ctx.idleWaiters.add(wake);
    });
  }

  // ------------------------------------------------------------------- abort

  /**
   * Requests interruption and returns immediately with `cancelling`.
   *
   * The session is **not** idle yet. `turn/interrupt` is asynchronous, so going
   * straight to idle would allow a new prompt to overlap a turn that is still
   * executing. The terminal transition happens in the background.
   */
}
