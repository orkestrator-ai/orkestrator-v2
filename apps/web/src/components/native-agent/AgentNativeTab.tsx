import { createLogger, formatLogError } from "@/lib/logger";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { bugReportIdFromRuntimeId } from "@orkestrator/protocol/bug-report";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { claudeNativeParameterValues } from "@orkestrator/protocol/agent-settings";
import { INTERACTIVE_AGENT_INTERACTION_POLICY } from "@orkestrator/protocol/agent-interactions";
import { Button } from "@/components/ui/button";
import { createPersistedPaneLayoutInput, flushPaneLayoutNow } from "@/lib/pane-layout-persistence";
import { dispatchNativeAgentIntent } from "@/lib/backend";
import { backendForScope } from "@/lib/backend/scope-backend";
import { resolvedPlatformSettings } from "@/lib/agent-settings";
import {
  awaitComposeDraftWrites,
  composeDraftKey,
  discardComposeDraft,
  loadComposeDraft,
  persistComposeDraft,
} from "@/lib/compose-draft-persistence";
import { configStore } from "@/stores/configStore";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { useNodeScope } from "@/lib/node-scope/providers";
import { environmentStore } from "@/stores/environmentStore";
import { createSessionKey } from "@/lib/utils";
import { peekNativeAgentResumeRequest } from "@/lib/native-agent-resume-requests";
import {
  nativeComposeDraftPersistValue,
  nativeComposeStore,
  type NativeComposeDraftPersistValue,
} from "@/stores/nativeComposeStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { type AgentNativeTabProps, findNativeAgentAdapter } from "./adapter";
import { UnassignedNativeAgentComposer } from "./AgentNativeTab.helpers";
import { useNextAttention } from "./useNextAttention";
import type { NextAttention } from "@/lib/next-attention";
import { FirstPromptPending, type FirstPromptPendingState } from "./FirstPromptPending";
import { SharedNativeAgentController } from "./AgentNativeTab.controller";
import { PreviewLinkSourceContext } from "@/components/chat/link-source-context";

const log = createLogger("web.native-agent");

function firstPromptDraftKeys(
  environmentId: string,
  sessionKey: string,
  platform: AgentPlatform,
): { provisionalKey: string; providerKey: string } {
  return {
    provisionalKey: composeDraftKey("agent-native", environmentId, sessionKey),
    providerKey: composeDraftKey(platform, environmentId, sessionKey),
  };
}

function discardFirstPromptDrafts(
  environmentId: string,
  sessionKey: string,
  platform: AgentPlatform,
  scope: NodeScope,
): void {
  const { provisionalKey, providerKey } = firstPromptDraftKeys(environmentId, sessionKey, platform);
  void discardComposeDraft(provisionalKey, undefined, scope).catch(() => undefined);
  void discardComposeDraft(providerKey, undefined, scope).catch(() => undefined);
}

async function persistFirstPromptDraftToLockedProvider(
  environmentId: string,
  sessionKey: string,
  platform: AgentPlatform,
  scope: NodeScope,
): Promise<void> {
  const { provisionalKey, providerKey } = firstPromptDraftKeys(environmentId, sessionKey, platform);
  // Held across the awaits: the scope may be disposed before the node answers.
  const drafts = scope.store(nativeComposeStore);
  await awaitComposeDraftWrites(provisionalKey, scope);
  const live = drafts.getState().drafts.get(sessionKey);
  const snapshot: NativeComposeDraftPersistValue | undefined = live
    ? nativeComposeDraftPersistValue(live)
    : (await loadComposeDraft<NativeComposeDraftPersistValue>(provisionalKey, undefined, scope))
        ?.value;
  if (!snapshot) return;
  const metadata = snapshot.metadata;
  const hasRequestId =
    metadata &&
    typeof metadata === "object" &&
    !Array.isArray(metadata) &&
    typeof (metadata as { requestId?: unknown }).requestId === "string";
  if (!snapshot.text && !hasRequestId) return;
  await persistComposeDraft(providerKey, "environment", environmentId, snapshot, undefined, scope);
}

export const AgentNativeTab = memo(function AgentNativeTab(props: AgentNativeTabProps) {
  const pendingFirstPrompt = useRef<Parameters<typeof dispatchNativeAgentIntent>[0] | null>(null);
  // Where "Send and go to next" takes the user once `pendingFirstPrompt` is
  // accepted. Kept with it, so Retry save goes there too.
  const firstPromptNextRef = useRef<NextAttention | null>(null);
  // What `pendingFirstPrompt` holds, drawn as an already-sent message while the
  // backend answers. Written alongside every assignment to the ref, and kept
  // with it through a failed save so Retry save shows the same message.
  const [firstPromptPending, setFirstPromptPending] = useState<FirstPromptPendingState | null>(
    null,
  );
  const [awaitingDurability, setAwaitingDurability] = useState(false);
  const [durabilityError, setDurabilityError] = useState<string | null>(null);
  const linkSource = useMemo(
    () => ({ environmentId: props.data.environmentId, tabId: props.tabId }),
    [props.data.environmentId, props.tabId],
  );
  const [pendingDurabilityOperation, setPendingDurabilityOperation] = useState<
    "send" | "resume" | null
  >(null);
  const [resumeRequestedPlatform, setResumeRequestedPlatform] = useState<AgentPlatform | null>(
    null,
  );
  const nextAttention = useNextAttention({
    environmentId: props.data.environmentId,
    tabId: props.tabId,
    isActive: props.isActive,
    ownsGlobalShortcuts: props.ownsGlobalShortcuts,
  });
  // Held until the controller has sent the coordinator's opening prompt.
  const openingNextRef = useRef<NextAttention | null>(null);
  const onOpeningPromptSent = useCallback(
    (accepted: boolean) => {
      const next = openingNextRef.current;
      openingNextRef.current = null;
      if (accepted && next) nextAttention.open(next);
    },
    [nextAttention],
  );
  const adapter = useMemo(
    () => (props.data.platform ? findNativeAgentAdapter(props.data.platform) : undefined),
    [props.data.platform],
  );
  // The node whose environment this tab belongs to: the one `useEnvironmentStore`
  // and `useNativeComposeStore` read. Its compose drafts and config are that node's.
  const scope = useNodeScope();
  const composeDrafts = scope.store(nativeComposeStore);
  const paneLayouts = scope.store(paneLayoutStore);
  // A conversation this tab was opened to resume (the palette's past
  // sessions). The controller claims it after the layout save succeeds.
  const [initialResume] = useState(() => {
    // Only a platform that can resume reads one (the picker's own gate).
    if (props.data.sessionId || !props.data.platform || !adapter?.capabilities.resume) return null;
    const ref = {
      nodeId: scope.nodeId,
      environmentId: props.data.environmentId,
      tabId: props.tabId,
    };
    const request = peekNativeAgentResumeRequest(ref);
    return request && request.platform === props.data.platform ? { ref, request } : null;
  });
  const persistLockedPane = useCallback(
    async (operation: "send" | "resume"): Promise<void> => {
      setAwaitingDurability(true);
      setDurabilityError(null);
      setPendingDurabilityOperation(operation);
      const environment = paneLayouts.getState().environments.get(props.data.environmentId);
      const sessionKey = createSessionKey(props.data.environmentId, props.tabId);
      const submission = operation === "send" ? pendingFirstPrompt.current : null;
      // A retry after a failed save is a new wait on the same message: show it
      // again from the saving step, timed from this attempt.
      if (submission) {
        setFirstPromptPending((current) =>
          current ? { ...current, phase: "saving", startedAt: Date.now() } : current,
        );
      }
      if (!environment) {
        setDurabilityError("The locked agent tab is no longer available to save.");
        setAwaitingDurability(false);
        if (submission) {
          composeDrafts.getState().updateDraft(sessionKey, {
            submissionPending: false,
            submissionError: "The locked agent tab is no longer available to save.",
          });
        }
        return;
      }
      let next: NextAttention | null = null;
      try {
        if (submission) {
          await persistFirstPromptDraftToLockedProvider(
            props.data.environmentId,
            sessionKey,
            submission.agent,
            scope,
          );
        }
        await flushPaneLayoutNow(
          props.data.environmentId,
          createPersistedPaneLayoutInput(environment),
          undefined,
          undefined,
          scope,
        );
        // Continue in this submission's promise, even if the tab unmounted while
        // saving. Session creation and dispatch belong to this backend request;
        // neither waits for the controller or a transcript projection to mount.
        if (submission) {
          // The tab is saved; what remains is the agent starting up.
          setFirstPromptPending((current) =>
            current ? { ...current, phase: "starting" } : current,
          );
          composeDrafts.getState().updateDraft(sessionKey, {
            submissionPending: true,
            submissionError: undefined,
          });
          try {
            const outcome = await backendForScope(scope).dispatchNativeAgentIntent(submission);
            const store = composeDrafts.getState();
            const ownsDraft = store.drafts.get(sessionKey)?.requestId === submission.requestId;
            if (outcome.outcome === "accepted") {
              next = firstPromptNextRef.current;
              discardFirstPromptDrafts(
                props.data.environmentId,
                sessionKey,
                submission.agent,
                scope,
              );
              if (ownsDraft) store.clearDraft(sessionKey);
              else
                store.updateDraft(sessionKey, {
                  submissionPending: false,
                  submissionError: undefined,
                });
            } else {
              store.updateDraft(sessionKey, {
                submissionPending: false,
                submissionError: outcome.outcome === "rejected" ? outcome.error : undefined,
                ...(ownsDraft && outcome.outcome === "unknown"
                  ? {
                      pendingTranscriptConfirmation: {
                        requestId: submission.requestId,
                        sessionId: "",
                        priorMessageIds: [],
                      },
                    }
                  : {}),
              });
              const settled = composeDrafts.getState().drafts.get(sessionKey);
              if (settled) {
                void persistComposeDraft(
                  composeDraftKey(submission.agent, props.data.environmentId, sessionKey),
                  "environment",
                  props.data.environmentId,
                  nativeComposeDraftPersistValue(settled),
                  undefined,
                  scope,
                ).catch(() => undefined);
              }
            }
          } catch {
            composeDrafts.getState().updateDraft(sessionKey, {
              submissionPending: false,
              submissionError:
                "The connection dropped before your message was confirmed. Retry with the same message to check its submission.",
            });
          }
          pendingFirstPrompt.current = null;
          firstPromptNextRef.current = null;
          setFirstPromptPending(null);
        }
        setPendingDurabilityOperation(null);
        setAwaitingDurability(false);
      } catch (error) {
        log.warn("provider-lock.persist-failed", { error: formatLogError(error) });
        setDurabilityError("The agent choice is locked, but could not be saved.");
        setAwaitingDurability(false);
        // The prompt is retained for Retry save, so its pending view is too:
        // the ref and the state are only cleared where the prompt is dropped.
        if (submission) {
          composeDrafts.getState().updateDraft(sessionKey, {
            submissionPending: false,
            submissionError: "The agent choice could not be saved. Your message has not been sent.",
          });
        }
      }
      if (next) nextAttention.open(next);
    },
    [composeDrafts, nextAttention, props.data.environmentId, props.tabId, scope, paneLayouts],
  );
  const lockAndSend = useCallback(
    async (
      platform: AgentPlatform,
      prompt: string,
      options: {
        modelId?: string;
        reasoningId?: string;
        fastMode: boolean;
        mode?: "build" | "plan";
        executionProfileId?: string;
        approvalMode?: string;
      },
      next?: NextAttention,
    ) => {
      setAwaitingDurability(true);
      setDurabilityError(null);
      const sessionKey = createSessionKey(props.data.environmentId, props.tabId);
      const composeStore = composeDrafts.getState();
      const draft = composeStore.drafts.get(sessionKey);
      if (draft?.submissionPending) return;
      const requestId = draft?.requestId ?? crypto.randomUUID();
      const environment = scope
        .store(environmentStore)
        .getState()
        .environments.find((candidate) => candidate.id === props.data.environmentId);
      const configured = resolvedPlatformSettings(
        scope.store(configStore).getState().config,
        environment?.projectId,
        environment,
        platform,
      );
      pendingFirstPrompt.current = {
        environmentId: props.data.environmentId,
        agent: platform,
        logicalSessionKey: sessionKey,
        origin: "interactive-native",
        interactionPolicy: INTERACTIVE_AGENT_INTERACTION_POLICY,
        title:
          platform === "cursor"
            ? "Cursor Agent"
            : platform === "grok"
              ? "Grok Build"
              : platform === "antigravity"
                ? "Antigravity"
                : "Agent Session",
        prompt,
        requestId,
        model: options.modelId,
        reasoningEffort: options.reasoningId,
        fastMode: options.fastMode,
        mode: options.mode,
        sessionMode: options.mode,
        executionProfileId: options.executionProfileId,
        executionAgent: platform === "opencode" ? options.executionProfileId : undefined,
        ...(options.approvalMode ? { approvalMode: options.approvalMode } : {}),
        parameterValues:
          platform === "claude" ? claudeNativeParameterValues(configured) : undefined,
        attachments: draft?.attachments.map((attachment) => ({
          type: attachment.type,
          path: attachment.path,
          filename: attachment.name,
        })),
      };
      firstPromptNextRef.current = next ?? null;
      // Drawn on this frame: the message and what is being waited on appear the
      // moment the person presses send, before anything is saved or dispatched.
      setFirstPromptPending({
        platform,
        phase: "saving",
        text: prompt,
        attachments: (draft?.attachments ?? []).map((attachment) => ({
          path: attachment.path,
          name: attachment.name,
          previewUrl: attachment.previewUrl,
        })),
        startedAt: Date.now(),
        createdAt: new Date().toISOString(),
      });
      composeStore.updateDraft(sessionKey, {
        requestId,
        submissionPending: true,
        submissionError: undefined,
      });
      const paneStore = paneLayouts.getState();
      const lockedPlatform = paneStore.lockTabNativePlatform(
        props.tabId,
        platform,
        props.data.environmentId,
        {
          initialAgentModel: options.modelId,
          initialReasoningEffort: options.reasoningId,
          initialConversationMode: options.mode,
          initialFastMode: options.fastMode,
          initialExecutionProfileId: options.executionProfileId,
        },
      );
      if (!lockedPlatform) {
        composeStore.updateDraft(sessionKey, { submissionPending: false });
        pendingFirstPrompt.current = null;
        firstPromptNextRef.current = null;
        setFirstPromptPending(null);
        setDurabilityError("This tab could not be locked to an agent.");
        setPendingDurabilityOperation(null);
        setAwaitingDurability(false);
        return;
      }
      await persistLockedPane("send");
    },
    [composeDrafts, persistLockedPane, props.data.environmentId, props.tabId, scope, paneLayouts],
  );
  /**
   * Bind a coordinator conversation to the platform its first prompt chose.
   *
   * The pane store owns a normal tab's provider lock, but a coordinator
   * conversation is durable backend state that outlives any pane. The backend
   * is therefore the authority here, and nothing is dispatched until it has
   * accepted the assignment — a failure leaves the composer exactly as the user
   * left it, with the draft intact, rather than a half-bound conversation. A
   * surface with a pre-send check holds the prompt meanwhile and passes it back
   * as `coordinatorOpeningPrompt`, which draws it as sent.
   */
  const assignAndSend = useCallback(
    async (
      platform: AgentPlatform,
      prompt: string,
      options: {
        modelId?: string;
        reasoningId?: string;
        fastMode: boolean;
        mode?: "build" | "plan";
        executionProfileId?: string;
      },
      next?: NextAttention,
    ) => {
      setAwaitingDurability(true);
      setDurabilityError(null);
      setPendingDurabilityOperation("send");
      openingNextRef.current = next ?? null;
      try {
        await props.onAssignPlatform?.(platform, prompt, options);
        setPendingDurabilityOperation(null);
      } catch (error) {
        openingNextRef.current = null;
        setDurabilityError(
          error instanceof Error ? error.message : "This conversation could not be started.",
        );
      } finally {
        setAwaitingDurability(false);
      }
    },
    [props],
  );
  const lockAndResume = useCallback(
    async (platform: AgentPlatform) => {
      const selectedAdapter = findNativeAgentAdapter(platform);
      if (!selectedAdapter?.capabilities.resume) return;
      setAwaitingDurability(true);
      setDurabilityError(null);
      const paneStore = paneLayouts.getState();
      const lockedPlatform = paneStore.lockTabNativePlatform(
        props.tabId,
        platform,
        props.data.environmentId,
      );
      const lockedAdapter = lockedPlatform ? findNativeAgentAdapter(lockedPlatform) : undefined;
      if (!lockedPlatform || !lockedAdapter?.capabilities.resume) {
        setDurabilityError("This tab could not be opened for session resume.");
        setPendingDurabilityOperation(null);
        setAwaitingDurability(false);
        return;
      }
      setResumeRequestedPlatform(lockedPlatform);
      await persistLockedPane("resume");
    },
    [persistLockedPane, props.data.environmentId, props.tabId, paneLayouts],
  );

  // Stable across renders: the paste handler re-registers its document
  // listener whenever this identity changes.
  const reportId = bugReportIdFromRuntimeId(props.data.environmentId);
  const writeSpecialImage = useCallback(
    (filename: string, base64Data: string) =>
      reportId
        ? backendForScope(scope).writeBugReportAttachment(reportId, filename, base64Data)
        : backendForScope(scope).writeCoordinatorAttachment(
            props.data.environmentId,
            filename,
            base64Data,
          ),
    [scope, props.data.environmentId, reportId],
  );

  // A tab whose platform has no adapter is a data problem, not a crash. Render
  // the mismatch instead of throwing out of the pane and taking its siblings
  // down with it.
  if (!props.data.platform) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {durabilityError ? (
          // Inline rather than replacing the composer: a failed assignment
          // leaves the conversation unbound, and the draft the user typed is
          // still the thing they want to send.
          <div
            role="alert"
            className="shrink-0 border-b border-destructive/40 bg-destructive/10 px-3 py-2 text-center text-sm text-failure"
          >
            {durabilityError}
          </div>
        ) : null}
        <div className="min-h-0 flex-1">
          <UnassignedNativeAgentComposer
            isActive={props.isActive}
            ownsGlobalShortcuts={props.ownsGlobalShortcuts}
            tabId={props.tabId}
            environmentId={props.data.environmentId}
            containerId={props.data.containerId}
            disabled={awaitingDurability || props.sendingHeldReason !== undefined}
            // Held by the owner whose pre-send check it is waiting on.
            sentPrompt={props.beforeSend ? props.coordinatorOpeningPrompt : undefined}
            initialAgentPlatform={props.initialAgentPlatform}
            initialAgentModel={props.initialAgentModel}
            initialReasoningEffort={props.initialReasoningEffort}
            initialConversationMode={props.initialConversationMode}
            initialFastMode={props.initialFastMode}
            initialExecutionProfileId={props.initialExecutionProfileId}
            // A coordinator's read-only policy leaves nothing to choose.
            offerApprovalModes={!props.onAssignPlatform}
            onSend={(platform, prompt, options, sendOptions) => {
              const next = sendOptions?.next ? nextAttention.choose() : undefined;
              void (props.onAssignPlatform
                ? assignAndSend(platform, prompt, options, next)
                : lockAndSend(platform, prompt, options, next));
            }}
            // A coordinator conversation owns its provider session, so there is no
            // rollout for it to adopt.
            {...(props.onAssignPlatform
              ? {}
              : {
                  onResume: (platform: AgentPlatform) => {
                    void lockAndResume(platform);
                  },
                })}
            mentionHomeDirectory={props.mentionHomeDirectory ?? false}
            {...(props.coordinatorProjectId ? { projectId: props.coordinatorProjectId } : {})}
            {...(props.coordinatorWorkspacePath
              ? { workspacePath: props.coordinatorWorkspacePath }
              : {})}
            {...(props.executionPolicy === "coordinator-read-only" || reportId
              ? {
                  // Synthetic runtimes resolve their attachment root on the backend.
                  writeImage: writeSpecialImage,
                }
              : {})}
            {...(props.availablePlatforms ? { platformFilter: props.availablePlatforms } : {})}
            {...(props.platformNotes ? { platformNotes: props.platformNotes } : {})}
            {...(props.platformBadges ? { platformBadges: props.platformBadges } : {})}
            {...((props.sendingHeldReason ??
            props.composerPlaceholder ??
            props.unassignedPlaceholder)
              ? {
                  placeholder:
                    props.sendingHeldReason ??
                    props.composerPlaceholder ??
                    props.unassignedPlaceholder,
                }
              : {})}
            {...(props.emptyPlatformsMessage
              ? { emptyPlatformsMessage: props.emptyPlatformsMessage }
              : {})}
            {...(props.emptyPlatformsAction
              ? { emptyPlatformsAction: props.emptyPlatformsAction }
              : {})}
            {...(props.unassignedStarterPrompts
              ? { starterPrompts: props.unassignedStarterPrompts }
              : {})}
            {...(props.unassignedIntro ? { intro: props.unassignedIntro } : {})}
            {...(props.composerHint ? { hint: props.composerHint } : {})}
          />
        </div>
      </div>
    );
  }
  if (awaitingDurability) {
    if (firstPromptPending) return <FirstPromptPending pending={firstPromptPending} />;
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Saving agent choice…
      </div>
    );
  }
  if (durabilityError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center text-sm text-failure">
        <p>{durabilityError}</p>
        {pendingDurabilityOperation ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              void persistLockedPane(pendingDurabilityOperation);
            }}
          >
            Retry save
          </Button>
        ) : null}
      </div>
    );
  }
  if (!adapter) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-center text-sm text-muted-foreground">
        This tab refers to an unsupported agent, so it cannot be opened.
      </div>
    );
  }

  const controller = (
    <SharedNativeAgentController
      {...props}
      onOpeningPromptSent={onOpeningPromptSent}
      initialResumeOpen={resumeRequestedPlatform === props.data.platform || initialResume !== null}
      initialResume={initialResume ?? undefined}
    />
  );
  // A coordinator or bug report has no environment to resolve its loopback links in.
  if (
    props.coordinatorProjectId ||
    props.executionPolicy === "coordinator-read-only" ||
    bugReportIdFromRuntimeId(props.data.environmentId)
  )
    return controller;
  return (
    <PreviewLinkSourceContext.Provider value={linkSource}>
      {controller}
    </PreviewLinkSourceContext.Provider>
  );
});
