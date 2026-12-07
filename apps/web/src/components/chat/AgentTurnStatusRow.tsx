import type { ReactNode } from "react";
import type { NativeAgentTurnActivity } from "@orkestrator/protocol/native-agent";
import { AgentThinkingIndicator } from "@/components/chat/AgentThinkingIndicator";
import { LiveElapsed } from "@/components/chat/LiveElapsed";
import { formatElapsed } from "@/lib/format-elapsed";

/**
 * The line under a transcript while its agent works: what it is doing and for
 * how long. Shared by the interactive agent tab (`NativeChatShell`) and a build
 * pipeline stage (`PipelineSessionTranscript`), so the two read the same.
 */
export function AgentTurnStatusRow({
  agentLabel,
  statusLabel,
  elapsedStartedAt,
  elapsedSeconds = null,
}: {
  agentLabel: string;
  /** Replaces the default "is thinking" indicator. */
  statusLabel?: ReactNode;
  /** The backend's turn clock, in epoch milliseconds; the figure ticks on its own. */
  elapsedStartedAt?: number;
  /** A fixed elapsed figure, for a caller with no turn clock. */
  elapsedSeconds?: number | null;
}) {
  return (
    <div className="px-2 @sm:px-4">
      <div className="chat-status-row mx-auto max-w-3xl min-w-0">
        <div className="flex items-center gap-2 text-muted-foreground">
          {statusLabel ?? <AgentThinkingIndicator agentName={agentLabel} />}
          {elapsedStartedAt !== undefined ? (
            <LiveElapsed startedAt={elapsedStartedAt} />
          ) : elapsedSeconds !== null && elapsedSeconds > 0 ? (
            <span className="text-xs text-muted-foreground">{formatElapsed(elapsedSeconds)}</span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * What a running turn's provider-reported activity says, when it says more
 * than "thinking": compaction (which can take a minute with no transcript
 * movement at all), or the size of the current thinking block.
 */
export function agentTurnActivityStatus(
  agentLabel: string,
  activity: NativeAgentTurnActivity | undefined,
): ReactNode | undefined {
  if (activity?.compacting) {
    return (
      <span role="status" className="agent-thinking-shimmer text-xs">
        Compacting conversation…
      </span>
    );
  }
  if (activity?.thinkingTokens) {
    return (
      <AgentThinkingIndicator agentName={agentLabel} thinkingTokens={activity.thinkingTokens} />
    );
  }
  return undefined;
}
