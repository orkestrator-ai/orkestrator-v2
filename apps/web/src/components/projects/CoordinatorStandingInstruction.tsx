import { useEffect, useState } from "react";
import { Loader2, Repeat } from "lucide-react";
import {
  standingInstructionState,
  type CoordinatorStandingInstruction,
} from "@orkestrator/protocol/coordinator-standing-instruction";
import {
  standingWakeStopText,
  type StandingWakeNotice,
} from "@orkestrator/protocol/coordinator-standing-wake";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** `setTimeout` keeps a delay in 32 bits. */
const MAX_TIMER_MS = 2 ** 31 - 1;

function when(iso: string): string {
  return new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

/**
 * The clock, moved on when the instruction's end time passes, so the view says
 * so at once. It looks again whenever the end time changes (the new one may
 * have passed already) and after each timer that could not reach the end.
 */
function useNow(endsAt: string | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const end = Date.parse(endsAt ?? "");
    if (!Number.isFinite(end)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      const current = Date.now();
      setNow(current);
      if (current < end) timer = setTimeout(look, Math.min(end - current + 50, MAX_TIMER_MS));
    };
    timer = setTimeout(look, 0);
    return () => clearTimeout(timer);
  }, [endsAt]);
  return now;
}

/**
 * The user's standing instruction ("keep going"), above the main
 * coordinator's transcript: its text, how long it stands, and one button to
 * clear it. Clearing takes effect at once; the coordinator hears of it on its
 * next turn. An instruction that ended on its own stays, saying so, until the
 * user dismisses it. While nobody is working on it, it says why and what to do.
 * Nothing here grants a permission.
 */
export function CoordinatorStandingInstructionStrip({
  instruction,
  notice,
  busy,
  onClear,
}: {
  instruction: CoordinatorStandingInstruction;
  /** Why nobody is working on it now: it is no longer woken, or waits for the user. */
  notice?: StandingWakeNotice;
  busy: boolean;
  onClear: () => void;
}) {
  const now = useNow(instruction.endsAt);
  const state = standingInstructionState(instruction, now);
  // The user's own clear or dismissal is the user's act; nothing is left to show.
  if (state === "cleared" || (state === "expired" && instruction.dismissedAt)) return null;
  const active = state === "active";
  const heading = active
    ? "Standing instruction"
    : state === "expired"
      ? "Standing instruction ended: its time passed"
      : "Standing instruction finished";
  return (
    <section
      aria-label="Standing instruction"
      data-coordinator-standing-instruction={state}
      className={cn(
        "flex shrink-0 items-start gap-2 border-b border-border/70 bg-muted/40 px-3 py-2 text-sm",
        !active && "text-muted-foreground",
      )}
    >
      <Repeat className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-xs font-medium text-muted-foreground">{heading}</p>
        <p className="break-words font-medium">{instruction.summary}</p>
        <p className="max-h-20 overflow-auto break-words whitespace-pre-wrap text-xs text-muted-foreground">
          {instruction.text}
        </p>
        {active && notice ? (
          <p
            role="status"
            data-coordinator-standing-notice={notice.kind}
            className="max-h-20 overflow-auto break-words whitespace-pre-wrap text-xs text-amber-400"
          >
            {notice.kind === "stopped"
              ? `Stopped ${when(notice.at)}. ${standingWakeStopText(notice.reason, notice.wakes)} Send it a message to go on.`
              : `Waiting for you: ${notice.text}`}
          </p>
        ) : null}
        <p className="text-xs text-muted-foreground">
          Since {when(instruction.savedAt)}
          {instruction.endsAt ? `. Until ${when(instruction.endsAt)}` : ""}
          {instruction.endsWhen ? `. Ends when: ${instruction.endsWhen}` : ""}
          {active ? ". It grants no permission: merges and other approvals still ask you." : ""}
        </p>
      </div>
      <Button size="sm" variant="secondary" className="shrink-0" disabled={busy} onClick={onClear}>
        {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
        {active ? "Clear" : "Dismiss"}
      </Button>
    </section>
  );
}
