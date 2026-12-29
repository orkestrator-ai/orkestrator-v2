/**
 * What an unread environment is said to be waiting with, in one table: the
 * environment row and its bell, the attention list, the message on opening it
 * and the desktop notification all read their words here, so one event never
 * has two names. Failures come from `failureWords` in the protocol, which the
 * coordinator's list reads too.
 */
import { failureSource, type UnreadFailure } from "@orkestrator/protocol/attention-list";
import { failureWords, type FailureSource } from "@orkestrator/protocol/environment-attention";
import { isInterruption } from "@orkestrator/protocol/failure-reasons";
import type { EnvironmentUnreadReason } from "@/types";

export interface UnreadWords {
  /** The row's line; `null` where the bell alone says it. Never "unread": the bell says that. */
  line: string | null;
  /** Where the row is not beside it: the message on opening, the notification, the list. */
  title: string;
  description: string;
}

const UNREAD_WORDS: Record<Exclude<EnvironmentUnreadReason, "agent_failed">, UnreadWords> = {
  agent_finished: {
    line: null,
    title: "Agent finished",
    description: "The agent completed its work.",
  },
  terminal_finished: {
    line: null,
    title: "Terminal agent finished",
    description: "An agent running in a terminal finished.",
  },
  agent_ready: {
    line: "Ready for input",
    title: "Agent ready for input",
    description: "You can send another message while background work continues.",
  },
  agent_waiting: {
    line: "Stopped for input",
    title: "Agent needs your input",
    description: "The agent stopped and is waiting for you to respond.",
  },
  agent_question: {
    line: "Asked a question",
    title: "Agent asked a question",
    description: "The agent asked a question for you to answer.",
  },
  marked_unread: {
    line: "Marked unread",
    title: "Marked unread",
    description: "This environment was marked unread.",
  },
  setup_approval: {
    line: "Setup needs your approval",
    title: "Setup needs your approval",
    description: "This branch changes the setup commands. Review them before they run.",
  },
};

const UNKNOWN_REASON_WORDS: UnreadWords = {
  line: "New activity",
  title: "New activity",
  description: "There is activity here you have not seen yet.",
};

/** What happened, after the name of what it happened to, and how to get there. */
interface FailureSentences {
  /** Said without a tab's name: "The agent", "The build". */
  subject: string;
  stopped: string;
  interrupted: string;
  /** Left out once the failure is on screen; `null` where nothing is known to open. */
  look: string | null;
  resume: string | null;
}

const FAILURE_SENTENCES: Record<FailureSource, FailureSentences> = {
  agent: {
    subject: "The agent",
    stopped: "stopped on an error.",
    interrupted: "was cut off before it finished, so its work may be incomplete.",
    look: "Open its tab to see it.",
    resume: "Open its tab to continue it.",
  },
  "build-pipeline": {
    subject: "The build",
    stopped: "stopped on an error.",
    interrupted: "was cut off before it finished.",
    look: "Open the build to see it.",
    resume: "Open the build to continue it.",
  },
  unknown: {
    subject: "Something here",
    stopped: "stopped on an error.",
    interrupted: "was cut off before it finished, so it may be incomplete.",
    look: null,
    resume: null,
  },
};

/**
 * What a failure did and where to look. `tabName` names an agent's tab as the
 * tab strip does; `inView` says the tab or build is already on screen, so
 * there is nothing to open.
 */
export function failureDescription(
  failure: UnreadFailure | undefined,
  { tabName, inView = false }: { tabName?: string | null; inView?: boolean } = {},
): string {
  const words = FAILURE_SENTENCES[failure ? failureSource(failure) : "unknown"];
  const cutOff = isInterruption(failure?.reason);
  const what = `${tabName ? `“${tabName}”` : words.subject} ${cutOff ? words.interrupted : words.stopped}`;
  const directions = tabName
    ? `Open that tab to ${cutOff ? "continue" : "see"} it.`
    : cutOff
      ? words.resume
      : words.look;
  return inView || !directions ? what : `${what} ${directions}`;
}

/**
 * "Agent failed", "Build failed" or "Failed", with its reason when one is
 * stored; "Interrupted by an app update" for work a planned stop cut off.
 */
export function unreadFailureWords(failure: UnreadFailure | undefined): string {
  return failureWords(failure ? failureSource(failure) : "unknown", failure?.reason);
}

/** The words for what lit the bell; `failure` is the newest one when it is a failure. */
export function unreadWords(
  reason: EnvironmentUnreadReason | null | undefined,
  failure?: UnreadFailure,
): UnreadWords {
  if (reason !== "agent_failed") return (reason && UNREAD_WORDS[reason]) || UNKNOWN_REASON_WORDS;
  const words = unreadFailureWords(failure);
  return {
    line: words,
    title: words,
    description: failureDescription(failure),
  };
}
