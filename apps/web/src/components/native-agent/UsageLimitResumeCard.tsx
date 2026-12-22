import { useEffect, useState } from "react";
import { CalendarClock, Loader2, Play, TimerOff, TimerReset } from "lucide-react";
import { MAX_USAGE_LIMIT_RESENDS } from "@orkestrator/protocol/agent-account-auto-switch";
import {
  newerUsageLimitStop,
  type UsageLimitResumeAction,
  type UsageLimitStopReason,
  type UsageLimitStopView,
} from "@orkestrator/protocol/usage-limit-resume";
import { Button } from "@/components/ui/button";
import { formatResetTime } from "@/lib/provider-failure";

/** Browsers bound a timer by a signed 32-bit delay. */
const MAX_TIMEOUT_MS = 2_147_483_647;

const UNAVAILABLE: Record<UsageLimitStopReason, { title: string; body: string }> = {
  "usage-unreadable": {
    title: "Reset time not known",
    body: "The account’s usage could not be read, so this work cannot be set to resume.",
  },
  "other-limit": {
    title: "Reset time not known",
    body: "The account has room on its 5-hour and weekly limits, so another limit stopped this work and its reset time is not reported.",
  },
  "no-reset-time": {
    title: "Reset time not known",
    body: "The provider did not say when this limit resets, so this work cannot be set to resume.",
  },
  "own-login": {
    title: "Reset time not known",
    body: "This container signs in by itself, so Orkestrator cannot read when its limit resets.",
  },
  "resend-limit": {
    title: "This work stays stopped",
    body: `It was already continued ${MAX_USAGE_LIMIT_RESENDS} times and stopped on a usage limit each time. Send a message to continue.`,
  },
  "would-pay": {
    title: "Not resumed",
    body: "Another limit is used up, and continuing now would use paid usage. Send a message to continue.",
  },
  "send-unknown": {
    title: "Not resumed again",
    body: "The agent restarted while the work was being resumed, so part of it may have run. Check the conversation, then send a message.",
  },
  // `ask` reasons, which have their own wording below.
  late: { title: "Not resumed", body: "Send a message to continue." },
  "not-sent": { title: "Not resumed", body: "Send a message to continue." },
};

interface CardContent {
  title: string;
  body: string;
  action?: { kind: UsageLimitResumeAction; label: string };
}

/** What the card says about a stop at `now`. */
export function usageLimitCardContent(stop: UsageLimitStopView, now: number): CardContent {
  const reset = Date.parse(stop.resetsAt ?? "");
  const ahead = reset > now;
  const time = Number.isFinite(reset) ? formatResetTime(reset, now) : undefined;
  if (stop.state === "available") {
    return ahead
      ? {
          title: `The usage limit resets at ${time}`,
          body: "This work can continue by itself then, in this conversation.",
          action: { kind: "schedule", label: "Resume at reset" },
        }
      : {
          title: "The usage limit has reset",
          body: "This work can continue now, in this conversation.",
          action: { kind: "now", label: "Resume now" },
        };
  }
  if (stop.state === "scheduled") {
    const cancel = { kind: "cancel" as const, label: "Cancel" };
    if (ahead) {
      return {
        title: `Resumes at ${time}`,
        body: `${
          stop.waitingFor === "still-limited"
            ? "The account was still at its limit, so this waits for the new reset."
            : stop.automatic
              ? "Set automatically, because a usage limit stopped this work."
              : "This work continues by itself once the usage limit resets."
        } Your own message or Stop cancels it.`,
        action: cancel,
      };
    }
    return {
      title: "Resuming soon",
      body:
        stop.waitingFor === "environment"
          ? "The limit has reset. This work continues once the environment is running."
          : stop.waitingFor === "usage-unreadable"
            ? "The account’s usage cannot be read right now. This work continues once it shows room."
            : stop.waitingFor === "still-limited"
              ? "The account is still at its limit and names no new reset time. It is checked again every few minutes."
              : "The limit has reset. The account’s usage is checked first.",
      action: cancel,
    };
  }
  if (stop.state === "ask") {
    const action = { kind: "now" as const, label: "Resume now" };
    return stop.reason === "not-sent"
      ? {
          title: "This work was not resumed",
          body: "The limit has reset, but the agent did not accept the work and nothing was sent.",
          action,
        }
      : {
          title: "Do you still want to resume this work?",
          body: `The usage limit reset${time ? ` at ${time}` : ""}, but this work could not continue within a day of that. Nothing was sent.`,
          action,
        };
  }
  return UNAVAILABLE[stop.reason ?? "usage-unreadable"];
}

/** Now, moving on when the reset passes, which is when the card says something else. */
function useNowAtReset(resetsAt: string | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const reset = Date.parse(resetsAt ?? "");
    if (!Number.isFinite(reset)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      const current = Date.now();
      setNow(current);
      if (current < reset) {
        timer = setTimeout(look, Math.min(MAX_TIMEOUT_MS, reset - current + 50));
      }
    };
    timer = setTimeout(look, 0);
    return () => clearTimeout(timer);
  }, [resetsAt]);
  return now;
}

/**
 * What a tab a usage limit stopped offers: "Resume at reset", the pending resume
 * with its cancel, or why there is neither. The backend owns all of it; this
 * shows its record and sends the user's choice.
 */
export function UsageLimitResumeCard({
  stop,
  onAction,
  now: fixedNow,
}: {
  stop: UsageLimitStopView;
  onAction: (
    requestId: string,
    action: UsageLimitResumeAction,
  ) => Promise<UsageLimitStopView | null>;
  /** Fixed for tests and previews. */
  now?: number;
}) {
  // The answer stands in until the session's own state is as new. Compared by
  // revision: cancelling elsewhere brings back exactly the content it answered.
  const [answer, setAnswer] = useState<UsageLimitStopView | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = answer ? newerUsageLimitStop(stop, answer) : stop;
  const clock = useNowAtReset(shown.resetsAt);
  const { title, body, action } = usageLimitCardContent(shown, fixedNow ?? clock);
  const Icon =
    shown.state === "scheduled"
      ? CalendarClock
      : shown.state === "unavailable"
        ? TimerOff
        : TimerReset;

  const run = (kind: UsageLimitResumeAction) => {
    if (pending) return;
    setPending(true);
    setError(null);
    onAction(shown.requestId, kind)
      .then(
        (stored) => {
          if (stored) setAnswer(stored);
        },
        (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
      )
      .finally(() => setPending(false));
  };

  return (
    <div
      role="group"
      aria-label="Usage limit"
      data-usage-limit-stop={shown.state}
      className="flex gap-3 rounded-md border border-border/60 bg-white/[0.02] p-3"
    >
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-56" role="status">
          <p className="text-sm font-medium text-foreground">{title}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{body}</p>
          {error ? (
            <p role="alert" className="mt-1 text-xs text-failure">
              {error}
            </p>
          ) : null}
        </div>
        {action ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => run(action.kind)}
          >
            {pending ? (
              <Loader2 className="animate-spin" aria-hidden="true" />
            ) : action.kind === "cancel" ? null : (
              <Play aria-hidden="true" />
            )}
            {action.label}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
