import { useRef, useState, type KeyboardEvent } from "react";
import { ArrowUp, Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  MAX_PIPELINE_USER_MESSAGE_LENGTH,
  type PipelineQueuedSteerDelivery,
} from "@orkestrator/protocol/build-pipeline";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  SESSION_ACTION_SLASH_COMMANDS,
  parseLeadingSlashCommand,
} from "@orkestrator/protocol/agent-slash-commands";
import { nativeAgentCapabilities } from "@orkestrator/protocol/native-agent";
import type * as backend from "@/lib/backend";
import { COMPOSER_OCCUPIED_MESSAGE } from "@/lib/prompt-queue-errors";
import {
  QueuedPromptStack,
  type NativeComposeQueueState,
  type QueuedPromptStackHandle,
} from "@/components/chat/QueuedPromptStack";
import { shouldAutoSteer } from "@/components/native-agent/auto-steer";
import { Button } from "@/components/ui/button";
import {
  COMPOSE_FRAME_CLASS_NAME,
  COMPOSE_COLUMN_CLASS_NAME,
} from "@/components/chat/NativeComposeBar";
import {
  COMPOSE_MAX_INPUT_HEIGHT,
  COMPOSE_MIN_INPUT_HEIGHT,
} from "@/components/chat/compose-metrics";
import { Textarea } from "@/components/ui/textarea";
import {
  useBuildPipelineStore,
  type BuildPipeline,
  type PipelineSession,
} from "@/stores/buildPipelineStore";
import { useConfigStore } from "@/stores/configStore";
import { useScopeBackend } from "@/hooks/useScopeBackend";

/**
 * A slash or `$` command. The pipeline has no command catalogue to classify one
 * against, so anything shaped like a command waits for the agent's next turn
 * rather than being folded into this one as plain text.
 */
function looksLikeCommand(text: string): boolean {
  return parseLeadingSlashCommand(text) !== null || /^\$\S/.test(text.trim());
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type QueuedSteerNotice = { tone: "success" | "info" | "error"; message: string };

/**
 * What to tell the user after steering a queued message. A failed Steer click is
 * an error, because it was asked for directly. Auto-steer failing is only
 * information: the message is safe in the queue, as it would be with the
 * setting off.
 */
export function queuedSteerNotice(
  result: { delivery: PipelineQueuedSteerDelivery; notice?: string },
  label: string,
  source: "auto-steer" | "steer-button",
): QueuedSteerNotice {
  const auto = source === "auto-steer";
  switch (result.delivery) {
    case "steered":
      return { tone: "success", message: `Steered the active ${label} turn` };
    case "unconfirmed":
      return {
        tone: "error",
        message: result.notice ?? "Delivery could not be confirmed. Check the transcript.",
      };
    case "next-turn":
      return {
        tone: "info",
        message: `${label} has finished its turn, so your message will be sent as a new turn.`,
      };
    case "gone":
      return auto
        ? {
            tone: "info",
            message: `${label} finished the turn first, so your message was sent as the next turn.`,
          }
        : {
            tone: "error",
            message: "This message already left the queue, so it was not used to steer.",
          };
    default: {
      const reason = result.notice ?? "The running turn could not be steered.";
      return auto
        ? { tone: "info", message: `${reason} Your message was queued instead.` }
        : { tone: "error", message: `${reason} The message is still queued.` };
    }
  }
}

function showNotice(notice: QueuedSteerNotice): void {
  if (notice.tone === "success") toast.success(notice.message);
  else if (notice.tone === "info") toast.info(notice.message);
  else toast.error(notice.message);
}

export interface PipelineComposerState {
  draft: string;
  setDraft: (draft: string) => void;
  sendPending: boolean;
  /** The message on its way to the backend, shown while the box is already free. */
  sendingText?: string;
  messageBlocked: boolean;
  recoveredTexts: string[];
  failedTexts: string[];
  recoverFailedText: (text: string) => void;
  backgroundMessageRefusal?: string;
  send: () => Promise<void>;
  sendTitle: string;
  queue: NativeComposeQueueState;
}

/**
 * The message box's state and actions, held by the transcript rather than by
 * the box so a draft survives while the box is hidden behind another view.
 *
 * Mirrors the native agent tab: with Auto-steer on, a plain message sent while a
 * turn runs is queued and then steered out of the queue, the same path as the
 * queue's own Steer button, so anything short of a delivered steer leaves it
 * queued. With it off, the message waits in the queue with a Steer button.
 */
export function usePipelineMessageComposer({
  pipeline,
  session,
  agent,
  agentLabel,
}: {
  pipeline: BuildPipeline;
  session: PipelineSession | undefined;
  /** The harness the session runs on, which may differ from the pipeline's build agent. */
  agent: string | undefined;
  agentLabel: string;
}): PipelineComposerState {
  const nodeBackend = useScopeBackend();
  const replacePipeline = useBuildPipelineStore((state) => state.replacePipeline);
  const autoSteerEnabled = useConfigStore((state) => state.config.global.autoSteer === true);
  const [draft, updateDraft] = useState("");
  const draftRef = useRef("");
  const setDraft = (text: string) => {
    draftRef.current = text;
    updateDraft(text);
  };
  const [recoveredTexts, setRecoveredTexts] = useState<string[]>([]);
  const [failedTexts, setFailedTexts] = useState<string[]>([]);
  const retainText = (text: string) => {
    if (!draftRef.current.trim()) setDraft(text);
    else setRecoveredTexts((current) => (current.includes(text) ? current : [...current, text]));
  };
  const messageBlocked = Boolean(pipeline.validationRun && !pipeline.reviewPackage);
  const [sendPending, setSendPending] = useState(false);
  // Read synchronously: a second Enter in the same frame must not send again.
  const sendPendingRef = useRef(false);
  const [sendingText, setSendingText] = useState<string | undefined>();
  const restoreFailedSend = (text: string) => {
    const typed = draftRef.current;
    const restored = typed.trim() ? `${text}\n\n${typed}` : text;
    if (restored.length <= MAX_PIPELINE_USER_MESSAGE_LENGTH) {
      setDraft(restored);
    } else {
      setFailedTexts((current) => (current.includes(text) ? current : [...current, text]));
    }
  };
  const recoverFailedText = (text: string) => {
    if (draftRef.current.trim() || sendPendingRef.current) return;
    setDraft(text);
    setFailedTexts((current) => current.filter((entry) => entry !== text));
  };

  // A session waiting on background work stays `running`, but its turn is over:
  // a message goes out as a new turn and there is nothing to steer.
  const turnRunning =
    !["paused", "complete", "failed"].includes(pipeline.phase) &&
    session?.status === "running" &&
    !session.awaitingBackgroundWork;
  // The same gate the backend applies before it steers. A bridge that turns out
  // not to support steering is reported by the backend, and the message stays queued.
  const steerAvailable =
    !messageBlocked &&
    turnRunning &&
    !pipeline.pendingPromptAttempt &&
    isAgentPlatform(agent) &&
    nativeAgentCapabilities(agent).actions?.steer === true;
  const willAutoSteer = (text: string) =>
    shouldAutoSteer({
      enabled: autoSteerEnabled,
      steerAvailable,
      command: looksLikeCommand(text),
      preparedPrompt: false,
      text,
      attachments: [],
      pendingHandoff: false,
    });

  /** A message that may already be with the agent goes back in the box, not the queue. */
  const applySteerResult = (
    result: Awaited<ReturnType<typeof backend.steerQueuedBuildPipelineMessage>>,
    text: string,
    source: "auto-steer" | "steer-button",
  ) => {
    replacePipeline(result.pipeline);
    showNotice(queuedSteerNotice(result, agentLabel, source));
    if (result.delivery === "unconfirmed") {
      retainText(text);
    }
  };

  const queueThenSteer = async (text: string): Promise<void> => {
    // The box was cleared when the send began. The backend owns the message
    // once this returns, so whatever happens to the steer it is not put back.
    const queued = await nodeBackend.sendBuildPipelineMessage(pipeline.id, text);
    const priorIds = new Set(pipeline.pendingUserMessages?.map((entry) => entry.id));
    const message = queued.pendingUserMessages?.findLast(
      (entry) => entry.text === text && !priorIds.has(entry.id),
    );
    if (!message) {
      replacePipeline(queued);
      showNotice(queuedSteerNotice({ delivery: "gone" }, agentLabel, "auto-steer"));
      return;
    }
    try {
      const result = await nodeBackend.steerQueuedBuildPipelineMessage(pipeline.id, message.id);
      applySteerResult(result, text, "auto-steer");
    } catch (error) {
      replacePipeline(queued);
      toast.error(
        `Your message was saved to the queue, but steering could not be confirmed. Check the queue before sending it again. ${errorText(error)}`,
      );
    }
  };

  const send = async (): Promise<void> => {
    const text = draftRef.current.trim();
    if (!text || sendPendingRef.current || messageBlocked) return;
    // `/steer` reaches the turn the agent is running now. Queueing it like a
    // message would hold it until the agent goes idle, which in a pipeline is
    // when the stage ends and the work moves on to review.
    const command = parseLeadingSlashCommand(text);
    const steer = command?.name === "/steer";
    if (steer && !command.arguments?.trim()) {
      toast.error(SESSION_ACTION_SLASH_COMMANDS["/steer"]!.requiresArguments);
      return;
    }
    /*
     * Acknowledged in the frame of the press (FB-8): the box clears at once and
     * the message shows as sending, so the user can type the next one. A failed
     * send puts the text back; nothing is ever re-sent by the UI.
     */
    sendPendingRef.current = true;
    setSendPending(true);
    setSendingText(text);
    setDraft("");
    try {
      if (steer) {
        const result = await nodeBackend.steerBuildPipeline(pipeline.id, command.arguments!.trim());
        replacePipeline(result.pipeline);
        if (result.delivery === "steered") {
          toast.success("Sent to the active turn");
        } else {
          toast.info("Could not steer the live turn, so the message was queued.");
        }
      } else if (willAutoSteer(text)) {
        await queueThenSteer(text);
        return;
      } else {
        replacePipeline(await nodeBackend.sendBuildPipelineMessage(pipeline.id, text));
      }
    } catch (error) {
      restoreFailedSend(text);
      toast.error("Failed to send the message", { description: errorText(error) });
    } finally {
      sendPendingRef.current = false;
      setSendPending(false);
      setSendingText(undefined);
    }
  };

  const steerQueued = async (message: { id: string; text: string }) => {
    try {
      const result = await nodeBackend.steerQueuedBuildPipelineMessage(pipeline.id, message.id);
      applySteerResult(result, message.text, "steer-button");
    } catch (error) {
      toast.error(`Could not steer the running turn: ${errorText(error)}`);
    }
  };

  const removeQueued = async (messageId: string): Promise<boolean> => {
    try {
      const result = await nodeBackend.removeQueuedBuildPipelineMessage(pipeline.id, messageId);
      replacePipeline(result.pipeline);
      if (!result.removed) {
        toast.error("This message already left the queue, so it can no longer be changed.");
      }
      return result.removed;
    } catch (error) {
      toast.error("Failed to update the queue", { description: errorText(error) });
      return false;
    }
  };

  const editQueued = async (message: { id: string; text: string }) => {
    // Loading it into the box would destroy anything already there.
    if (draft.trim()) {
      toast.error(COMPOSER_OCCUPIED_MESSAGE);
      return;
    }
    if (await removeQueued(message.id)) retainText(message.text);
  };

  const queued = pipeline.pendingUserMessages ?? [];
  const command = parseLeadingSlashCommand(draft);
  return {
    backgroundMessageRefusal: queued.length ? session?.backgroundMessageRefusal : undefined,
    draft,
    setDraft,
    sendPending,
    sendingText,
    messageBlocked,
    failedTexts,
    recoverFailedText,
    recoveredTexts: Array.from(
      new Set([
        // One the agent has yet to read is still on its way, so it is not offered
        // for sending again.
        ...(pipeline.pendingUserSteers ?? [])
          .filter((entry) => !entry.waiting)
          .map((entry) => entry.text),
        ...recoveredTexts,
      ]),
    ),
    send,
    sendTitle: messageBlocked
      ? "Validation is running against a fixed snapshot"
      : !turnRunning
        ? "Send message"
        : command?.name === "/steer"
          ? `Send to the current ${agentLabel} turn`
          : willAutoSteer(draft)
            ? `Steer the current ${agentLabel} turn`
            : "Add to queue",
    queue: {
      length: queued.length,
      items: queued.map((message) => ({
        id: message.id,
        text: message.text,
        onSteer:
          steerAvailable && !looksLikeCommand(message.text)
            ? () => steerQueued(message)
            : undefined,
        onEdit: () => editQueued(message),
        onRemove: () => removeQueued(message.id).then(() => undefined),
      })),
    },
  };
}

/**
 * The floating message box under a stage's transcript. The native tabs dock
 * their composer as a card rather than a bordered footer strip, so this matches
 * that shape, with the same queued-prompt strips on top of it.
 */
export function PipelineMessageComposer({ state }: { state: PipelineComposerState }) {
  const { draft, setDraft, sendPending, send, sendTitle, queue, messageBlocked, recoveredTexts } =
    state;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const queueStackRef = useRef<QueuedPromptStackHandle>(null);
  // Where the caret was when ArrowUp moved focus to the queued messages.
  const queueReturnCaretRef = useRef<number | null>(null);

  const returnFromQueue = (caret: "restore" | "end") => {
    const input = inputRef.current;
    if (!input) return;
    const offset = (caret === "restore" ? queueReturnCaretRef.current : null) ?? input.value.length;
    queueReturnCaretRef.current = null;
    input.focus();
    input.setSelectionRange(offset, offset);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === "ArrowUp" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      const { selectionStart, selectionEnd, value } = event.currentTarget;
      if (
        selectionStart === selectionEnd &&
        !value.slice(0, selectionStart).includes("\n") &&
        queueStackRef.current?.enter()
      ) {
        event.preventDefault();
        queueReturnCaretRef.current = selectionStart;
      }
      return;
    }
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    void send();
  };

  return (
    <div className={COMPOSE_COLUMN_CLASS_NAME}>
      {state.failedTexts.map((text) => (
        <details key={text} className="mb-2 rounded-lg border border-border bg-input-surface p-3">
          <summary>Message failed to send</summary>
          <p className="mt-2 whitespace-pre-wrap break-words select-text">{text}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-2"
            disabled={messageBlocked || sendPending || Boolean(draft.trim())}
            onClick={() => {
              state.recoverFailedText(text);
              inputRef.current?.focus();
            }}
          >
            Load into composer
          </Button>
        </details>
      ))}
      {recoveredTexts.map((text) => (
        <details key={text} className="mb-2 rounded-lg border border-border bg-input-surface p-3">
          <summary>Retained message — check the transcript before sending again</summary>
          <p className="mt-2 whitespace-pre-wrap break-words select-text">{text}</p>
        </details>
      ))}
      {state.backgroundMessageRefusal && (
        <p role="status" className="mb-2 text-sm text-muted-foreground">
          Message queued: {state.backgroundMessageRefusal}. Waiting for background work to finish or
          stop.
        </p>
      )}
      <QueuedPromptStack ref={queueStackRef} queue={queue} onExit={returnFromQueue} />
      {state.sendingText !== undefined ? (
        <div
          role="status"
          data-testid="pipeline-composer-sending"
          className="mb-2 flex min-w-0 items-center gap-2 rounded-lg border border-border/70 bg-elevated px-3 py-1.5 text-xs text-muted-foreground"
        >
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
          <span className="shrink-0 font-medium text-foreground">Sending…</span>
          <span className="min-w-0 truncate">{state.sendingText}</span>
        </div>
      ) : null}
      <div
        className={`${COMPOSE_FRAME_CLASS_NAME} has-[textarea:focus-visible]:focus-hairline-frame`}
      >
        <div className="flex items-end gap-2">
          <Textarea
            ref={inputRef}
            value={draft}
            disabled={messageBlocked}
            onChange={(event) => setDraft(event.target.value)}
            maxLength={MAX_PIPELINE_USER_MESSAGE_LENGTH}
            rows={1}
            style={{ minHeight: COMPOSE_MIN_INPUT_HEIGHT, maxHeight: COMPOSE_MAX_INPUT_HEIGHT }}
            className="min-h-0 resize-none overflow-y-auto border-none bg-transparent px-1 py-1 leading-5 shadow-none focus-visible:outline-none"
            placeholder="Send a message to the agent..."
            aria-label="Send a message to the agent"
            onKeyDown={handleKeyDown}
          />
          <Button
            type="button"
            size="icon"
            className="h-7 w-7 rounded-lg transition-colors"
            title={sendTitle}
            aria-label="Send message"
            disabled={messageBlocked || sendPending || draft.trim().length === 0}
            onClick={() => void send()}
          >
            {sendPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ArrowUp className="h-4 w-4" />
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}
