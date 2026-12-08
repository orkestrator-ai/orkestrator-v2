import { useRef, useState } from "react";
import type {
  NativeAgentComposerState,
  NativeAgentControlUpdate,
} from "@orkestrator/protocol/native-agent";
import {
  ComposerIconPicker,
  conversationModeIconOption,
} from "../../apps/web/src/components/chat/ComposerIconPicker";
import type { MentionableInputRef } from "../../apps/web/src/components/chat/MentionableInput";
import { NativeComposeBar } from "../../apps/web/src/components/chat/NativeComposeBar";
import { PipelineMessageComposer } from "../../apps/web/src/components/build-pipeline/PipelineMessageComposer";
import { useOptimisticComposerControls } from "../../apps/web/src/components/native-agent/useOptimisticComposerControls";

/**
 * ui-performance 1002: Stop, the mode picker and the pipeline message box
 * acknowledge a press before the backend answers. The "backend" here holds
 * every answer until its button is pressed, so the in-between state stays on
 * screen to be checked and captured.
 */
export function AcknowledgeActionsFixture() {
  const inputRef = useRef<MentionableInputRef | null>(null);
  const inputContainerRef = useRef<HTMLDivElement | null>(null);
  const showRecovery = new URLSearchParams(window.location.search).has("failed-draft");
  const [draft, setDraft] = useState(showRecovery ? "A newer draft stays here." : "");
  const [failedTexts, setFailedTexts] = useState(
    showRecovery ? ["Please also update the release notes with the changes from this build."] : [],
  );
  const [turnRunning, setTurnRunning] = useState(true);
  const [stopRequested, setStopRequested] = useState(false);
  const held = useRef<Array<() => void>>([]);
  const [heldCount, setHeldCount] = useState(0);
  const [composer, setComposer] = useState<NativeAgentComposerState>({
    models: [],
    fastModeEnabled: null,
    fastModeAvailable: false,
    selectedModeId: "build",
    modes: [
      { id: "build", label: "Build" },
      { id: "plan", label: "Plan" },
    ],
  });
  const hold = <T,>(answer: () => T) =>
    new Promise<T>((resolve) => {
      held.current.push(() => resolve(answer()));
      setHeldCount(held.current.length);
    });
  const answerAll = () => {
    const answers = held.current;
    held.current = [];
    setHeldCount(0);
    for (const answer of answers) answer();
  };
  const controls = useOptimisticComposerControls({
    composer,
    updateControls: (update: NativeAgentControlUpdate) =>
      hold(() => {
        setComposer((current) => ({ ...current, selectedModeId: update.mode }));
        return update;
      }),
    onError: () => {},
  });
  const stopping = turnRunning && stopRequested;

  return (
    <main
      data-testid="acknowledge-actions-fixture"
      className="flex flex-col gap-4 bg-background pt-48 pb-4 text-foreground"
    >
      <div className="mx-auto flex w-full max-w-[56rem] items-center gap-2 px-4 text-xs">
        <span data-testid="fixture-working-indicator" role="status">
          {!turnRunning ? "Idle" : stopping ? "Stopping…" : "Working…"}
        </span>
        <button
          type="button"
          className="ml-auto rounded border border-border px-2 py-1"
          onClick={answerAll}
        >
          Backend answers ({heldCount})
        </button>
      </div>
      <div data-testid="fixture-pipeline-composer">
        <PipelineMessageComposer
          state={{
            draft,
            setDraft,
            sendPending: !showRecovery,
            sendingText: showRecovery ? undefined : "Please also update the release notes",
            failedTexts,
            recoverFailedText: (text) => {
              setDraft(text);
              setFailedTexts([]);
            },
            messageBlocked: false,
            recoveredTexts: [],
            send: async () => {},
            sendTitle: "Send message",
            queue: { length: 0, items: [] },
          }}
        />
      </div>
      <NativeComposeBar
        attachments={[]}
        onRemoveAttachment={() => {}}
        inputRef={inputRef}
        inputContainerRef={inputContainerRef}
        text=""
        mentions={[]}
        onTextAndMentionsChange={() => {}}
        onCursorPositionChange={() => {}}
        onKeyDown={() => {}}
        placeholder="Send a message"
        isLoading={turnRunning}
        isStopping={stopping}
        onSend={async () => {}}
        onStop={async () => {
          setStopRequested(true);
          await hold(() => setTurnRunning(false));
        }}
        primaryControls={
          <ComposerIconPicker
            label="Mode"
            shortcut="Shift+Tab"
            testId="fixture-mode-picker"
            options={composer.modes.map((mode) => conversationModeIconOption(mode.id, mode.label))}
            value={controls.displayComposer?.selectedModeId ?? "build"}
            onValueChange={(mode) => {
              void controls.apply({ mode: mode as "build" | "plan" });
            }}
          />
        }
      />
    </main>
  );
}
