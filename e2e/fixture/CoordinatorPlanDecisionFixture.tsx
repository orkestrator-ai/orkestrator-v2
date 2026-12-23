import { NativeChatShell } from "../../apps/web/src/components/chat/NativeChatShell";
import { useVirtuosoScrollState } from "../../apps/web/src/hooks/useVirtuosoScrollState";
import type { NativeMessage } from "../../apps/web/src/lib/chat/native-message-types";
import { withPlanDecisionRows } from "../../apps/web/src/lib/chat/plan-decision-rows";

/** A worker's tab after its coordinator sent one plan back and accepted the next. */

const at = (minute: number) => new Date(Date.UTC(2026, 11, 23, 10, minute)).toISOString();

const text = (
  id: string,
  role: NativeMessage["role"],
  minute: number,
  content: string,
): NativeMessage => ({
  id,
  role,
  content,
  createdAt: at(minute),
  parts: [{ type: "text", content }],
});

const messages = withPlanDecisionRows(
  [
    text("ask", "user", 0, "Plan the retry limit for the upload queue."),
    text(
      "plan-1",
      "assistant",
      3,
      "**Plan**\n\n1. Rewrite the upload queue.\n2. Add a retry limit.",
    ),
    text(
      "plan-2",
      "assistant",
      9,
      "**Plan**\n\n1. Add a retry limit to the existing queue.\n2. Cover it with a test.",
    ),
    text("build", "assistant", 14, "The retry limit is in place. I am adding the test now."),
  ],
  [
    { planId: "a".repeat(64), decision: "returned", by: "coordinator", at: at(5) },
    { planId: "b".repeat(64), decision: "accepted", by: "coordinator", at: at(11) },
  ],
);

export function CoordinatorPlanDecisionFixture() {
  const { isAtBottom, scrollToBottom, scrollProps, virtuosoRef } = useVirtuosoScrollState();
  return (
    <main className="h-dvh bg-background text-foreground">
      <NativeChatShell
        agentLabel="Claude"
        platform="claude"
        agentExpansionScope="fixture-coordinator-plan"
        isActive
        connectionState="connected"
        displayAvailable
        sessionEstablished
        onRetry={() => {}}
        centerCompose={false}
        messages={messages}
        isLoading={false}
        elapsedSeconds={null}
        finalElapsedSeconds={null}
        composer={
          <textarea className="w-full rounded-md border bg-background p-2" aria-label="Prompt" />
        }
        isAtBottom={isAtBottom}
        scrollToBottom={scrollToBottom}
        scrollProps={scrollProps}
        virtuosoRef={virtuosoRef}
      />
    </main>
  );
}
