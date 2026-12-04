/**
 * Plain-language explanations of diagnostics signals, for the tickets the loop
 * files. A signal's signature and title name a log event or a measurement
 * (`bridge.claude prompt.processing-failed (claude)`), which says nothing to
 * someone who does not know the code. This module says what that event or
 * measurement means, what a person using the app would notice, what the
 * recorded figures mean, and where in the code to start.
 *
 * Log events are explained from the log vocabulary
 * (`@orkestrator/protocol/log-vocabulary`), which already holds one sentence
 * per event; the signals `signals.ts` derives itself (crashes, memory, the
 * database figures) have their own text here. Pure: no I/O.
 */
import { LOG_VOCABULARY, type LogAreaSpec } from "@orkestrator/protocol/log-vocabulary";
import type { Signal, SignalCategory } from "./signals.js";

export interface SignalExplanation {
  /** A title a person can read; falls back to the signal's own title. */
  title: string;
  /** What happened, in plain words. */
  what: string;
  /** What someone using the app notices, and why it matters. */
  impact: string;
  /** What the part of the app involved is and does, for a reader who does not know it. */
  background: string | null;
  /** What the app recorded: the event and its area, with their documented meaning. */
  recorded: string[];
  /** The evidence fields, each as a sentence. */
  details: string[];
  /** Where in the code or docs to start. */
  lookFirst: string[];
}

/** What a category costs the person using the app. */
const CATEGORY_IMPACT: Readonly<Record<SignalCategory, string>> = {
  crash:
    "A crash ends a process without warning: whatever it was doing is lost, and agent sessions, terminals or the window connected to it drop until it restarts.",
  data: "Problems with saved data can lose or corrupt projects, environments, conversations or settings, so they rank just below crashes.",
  error:
    "Something the user asked for, or that the app was doing on their behalf, did not complete. Depending on where it happens the user sees an error, a spinner that never ends, or work that quietly did not happen.",
  fault:
    "A part of the app kept failing and was retried or skipped. While the fault lasts the feature behind it is degraded, and the retries cost time and resources.",
  performance:
    "The app was slow or stopped responding for a while: the window, terminals and agent sessions can freeze until the work finishes.",
  resource:
    "The app used more memory, CPU or disk than it should. That slows the whole machine and, left alone, can end in a crash.",
  warning:
    "The app carried on, but the condition is not expected in normal use and can hide a real problem.",
  insight: "Found in conversations with agents.",
};

/**
 * What each part of the app is, by log area prefix (the longest match wins),
 * so a ticket can say what failed before it says how.
 */
const AREA_BACKGROUND: ReadonlyArray<readonly [prefix: string, text: string]> = [
  [
    "bridge",
    "An agent bridge is the small server Orkestrator runs for each agent platform (Claude, Codex, Cursor, Pi, Grok). It receives the prompts sent from an agent tab, runs the agent, and streams its replies, tool calls and questions back. A failure here usually shows up in an agent tab: a turn that errors, stops early or never starts.",
  ],
  [
    "local-server",
    "The backend runs each agent bridge as its own process on the machine. When a bridge process ends unexpectedly, the agent tabs it served lose their connection until the backend starts it again, and a turn in progress can be cut off.",
  ],
  [
    "native-agent",
    "Native agent sessions are the agent tabs (the chat view). The backend sends their prompts to an agent bridge and reads their status and transcripts back.",
  ],
  [
    "storage",
    "Orkestrator keeps its state (projects, environments, conversations, the board, settings) in a SQLite database on the machine. Every store is read and written through the backend.",
  ],
  [
    "docker",
    "Container environments run in Docker. The backend creates, starts, watches and rebuilds their containers.",
  ],
  [
    "desktop",
    "The desktop app's main process opens the windows and starts and watches the local backend.",
  ],
  [
    "backend",
    "The backend is the process that does Orkestrator's work: it runs environments, agents, terminals and storage, and every window and the CLI talk to it.",
  ],
  [
    "event-loop",
    "The backend is the process that does Orkestrator's work. It answers every request on one thread (its event loop), so anything that blocks that thread delays everything else.",
  ],
  [
    "process",
    "The backend is the process that does Orkestrator's work. A failure nothing inside it handled can take the whole process down.",
  ],
  [
    "recurring",
    "The backend runs recurring jobs on timers: activity checks, maintenance, reconciliation and monitoring.",
  ],
  [
    "logging",
    "Each Orkestrator process writes the essential event log, a small always-on record of important events, and marks when it starts and stops writing.",
  ],
  [
    "renderer-errors",
    "The renderer is the app's interface inside a window. It reports the errors it catches to the backend, without their messages.",
  ],
  ["web", "The renderer is the app's interface inside a window or browser tab."],
  [
    "git",
    "Orkestrator runs Git in environment worktrees and containers: branches, diffs, commits, rebases and pushes.",
  ],
  [
    "build-pipeline",
    "Build pipelines take a ticket through build, review, fixes, verification and the pull request on their own.",
  ],
  [
    "build.pipeline",
    "Build pipelines take a ticket through build, review, fixes, verification and the pull request on their own.",
  ],
  [
    "review",
    "Multi Review runs several reviewing agents over a branch and collects their findings.",
  ],
  ["pull-request", "Orkestrator watches pull requests for checks, reviews and merges."],
  ["gateway", "The gateway is how the desktop, browsers and other devices connect to a backend."],
  ["terminal", "Terminals are the shell tabs in an environment, run by the backend."],
  ["tmux", "Claude tmux tabs run the Claude Code CLI inside tmux, driven by the backend."],
  [
    "environment",
    "Environments are the isolated workspaces (local worktrees or containers) agents work in.",
  ],
  ["scheduler", "Scheduled jobs are prompts and actions the backend fires at set times."],
  ["agent-mail", "Agent mail carries messages between agent sessions and the coordinator."],
  ["coordinator", "Coordinators plan work and hand it to worker environments."],
  ["nodes", "Command nodes link several machines so one can see and drive the others."],
];

function backgroundFor(area: string): string | null {
  let best: readonly [string, string] | null = null;
  for (const entry of AREA_BACKGROUND) {
    const [prefix] = entry;
    if (area !== prefix && !area.startsWith(`${prefix}.`) && !area.startsWith(`${prefix}-`))
      continue;
    if (!best || prefix.length > best[0].length) best = entry;
  }
  return best?.[1] ?? null;
}

/** Built-in explanations for the signals `signals.ts` derives rather than reads from the log. */
interface Derived {
  what: string;
  impact?: string;
  lookFirst: string[];
}

const HEALTH_DOC =
  "docs/architecture/logging.md, “Health summary and the clean exit marker”, explains how runs and their endings are recorded.";
const STORAGE_DOC =
  "docs/architecture/storage.md describes the stores, their leases and transactions.";

/** Keep archive identifiers literal even when they contain Markdown punctuation. */
export function diagnosticLiteral(value: string): string {
  const text = value.replace(/\s+/g, " ").trim();
  let longestRun = 0;
  for (const [run] of text.matchAll(/`+/g)) longestRun = Math.max(longestRun, run.length);
  if (longestRun === 0) return `\`${text}\``;
  const delimiter = "`".repeat(longestRun + 1);
  return `${delimiter} ${text} ${delimiter}`;
}

/** Derived signatures normally use labels. Recheck them before rendering a command. */
function labelSearch(label: string, directory: string): string {
  return /^[A-Za-z0-9._-]+$/.test(label) ? ` (\`git grep -nF -e '${label}' -- ${directory}\`)` : "";
}

function derived(signal: Pick<Signal, "signature" | "source">): Derived | null {
  const [head = "", second = "", ...rest] = signal.signature.split(":");
  const name = rest.join(":");
  if (head === "backend" && second === "crashed") {
    return {
      what: "The backend process (the part of Orkestrator that runs agents, environments, terminals and storage) stopped without writing its clean-exit marker. It crashed, something killed it, or the machine lost power under it.",
      lookFirst: [
        HEALTH_DOC,
        "Look at what the backend was doing just before each ending: memory just before the crash (below) points at an out-of-memory kill; the essential event log around the last time seen shows the final events.",
      ],
    };
  }
  if (head === "backend" && second === "host-restarted") {
    return {
      what: "The machine itself stopped or restarted while the backend was running: a power loss, a freeze or a forced restart.",
      impact:
        "Usually not something the app can fix, since nothing survives a power cut. Worth investigating only if it happens often, which can mean the app made the machine freeze.",
      lookFirst: [HEALTH_DOC],
    };
  }
  if (head === "backend" && second === "rss-growth") {
    return {
      what: "The backend's memory use (its resident set size) kept rising steadily through a single run instead of levelling off. That is the usual sign of a memory leak: something keeps holding on to data it no longer needs.",
      lookFirst: [
        "Compare heap snapshots taken an hour apart on a long-running backend, and look for caches, maps or listeners that grow with every session, turn or request.",
        HEALTH_DOC,
      ],
    };
  }
  if (head === "backend" && second === "rss-peak") {
    return {
      what: "The backend's memory use reached a high peak during a run.",
      lookFirst: [
        "Find what loads large data at once: whole transcripts, rollout files or big query results read into memory.",
        HEALTH_DOC,
      ],
    };
  }
  if (head === "backend" && second === "cpu") {
    return {
      what: "Averaged over a whole run, the backend kept a large share of one CPU core busy, even though it should mostly be idle between requests.",
      lookFirst: [
        "Profile a running backend and look for polling loops, timers that fire too often and recurring jobs that redo work that has not changed.",
      ],
    };
  }
  if (head === "backend" && second === "event-loop-stalls") {
    return {
      what: "The backend's event-loop timer ran late. While the event loop is stalled, requests from the window, agent bridges and CLI can slow down or time out.",
      impact: "The window, terminals and agent sessions can stop responding during a stall.",
      lookFirst: [
        "Look for `event-loop` `stalled` entries near the reported time. The essential log can contain entries for stalls of 10 seconds or more. Shorter stalls may appear in the full application log if Save logs to disk was on and warning entries were enabled.",
        "Check any recorded context for possible causes, including long synchronous work such as SQLite calls. See “What ran during a stall” in docs/architecture/logging.md.",
      ],
    };
  }
  if (head === "recurring") {
    const kind = second;
    const outcome = rest.at(-1);
    if (outcome === "failed") {
      return {
        what: `The backend's recurring job ${diagnosticLiteral(kind)} (work it runs on a timer, such as maintenance or activity checks) failed on some of its runs.`,
        lookFirst: [
          `Find where the job is registered${labelSearch(kind, "apps/backend/src")} and what it throws.`,
        ],
      };
    }
    if (outcome === "busy") {
      return {
        what: `The backend's recurring job ${diagnosticLiteral(kind)} keeps the backend busy for a large share of every hour, which leaves less time for everything else.`,
        lookFirst: [
          `Find where the job is registered${labelSearch(kind, "apps/backend/src")} and whether it can skip unchanged work or run less often.`,
        ],
      };
    }
  }
  if (head === "logging" && second === "writer-died") {
    const owner = rest[0] ?? "unknown";
    return {
      what: `The ${owner} process started writing the essential event log again without having closed it first: its previous run ended abruptly (a crash or a kill) rather than shutting down.`,
      lookFirst: [
        "docs/architecture/logging.md, “Who writes it”, explains the writers and their start and stop lines.",
      ],
    };
  }
  if (head === "renderer-errors") {
    const [errorClass = "unknown", boundary = "unknown", fingerprint = "unknown"] = [
      second,
      ...rest,
    ];
    return {
      what: `A desktop window's interface (the renderer) hit an error of class ${diagnosticLiteral(errorClass)}, caught by ${diagnosticLiteral(boundary)}. Every occurrence has the same fingerprint (${diagnosticLiteral(fingerprint)}), so it is one recurring failure rather than many different ones.`,
      impact:
        "Depending on where it is caught, part of the window stops working or shows an error panel until it is reloaded.",
      lookFirst: [
        "docs/architecture/logging.md, “Renderer failures in the essential log”, explains the class, boundary and fingerprint.",
        `Find the boundary in the renderer${labelSearch(boundary, "apps/web/src")}.`,
      ],
    };
  }
  if (head === "storage" && signal.source === "database") {
    if (second === "slow") {
      return {
        what: `Calls to the app's SQLite database for \`${name}\` were slow. While a call runs, the backend's single thread waits, so slow storage delays everything else.`,
        lookFirst: [
          "Look for queries that scan whole tables, write large rows or run inside a loop.",
          STORAGE_DOC,
        ],
      };
    }
    if (second === "lease-timeout") {
      return {
        what: `Work that needed the \`${name}\` storage lease (a lock that lets one writer change a store at a time) gave up waiting for it.`,
        impact:
          "The change that was waiting did not happen, so a save, a status update or a background job was lost or failed.",
        lookFirst: [
          `Find who holds the lease for a long time${labelSearch(name, "apps/backend/src/core/storage")}.`,
          STORAGE_DOC,
        ],
      };
    }
    if (second === "lease-wait") {
      return {
        what: `Work that needed the \`${name}\` storage lease (a lock that lets one writer change a store at a time) waited a long time for it.`,
        lookFirst: [
          "Look for work that holds the lease across slow awaits (network, child processes) instead of only around the write.",
          STORAGE_DOC,
        ],
      };
    }
    if (second === "busy") {
      return {
        what: "Database transactions gave up because the SQLite database stayed locked by another writer (SQLITE_BUSY).",
        impact: "The change in that transaction was not saved.",
        lookFirst: [STORAGE_DOC],
      };
    }
    if (second === "wal-large") {
      return {
        what: "The main database's write-ahead log (where SQLite keeps changes until it folds them into the database file) grew large. It grows when something keeps a read open for a long time, so the log cannot be emptied.",
        lookFirst: [STORAGE_DOC],
      };
    }
  }
  return null;
}

/** Signals, error codes and exit codes a qualifier or evidence field can name. */
const CODE_MEANINGS: Readonly<Record<string, string>> = {
  SIGKILL:
    "SIGKILL means the process was killed outright, with no chance to clean up: usually the operating system ending it for using too much memory, or something running `kill -9`.",
  SIGTERM:
    "SIGTERM means something asked the process to stop, for example the app shutting it down or the operating system logging out.",
  SIGINT: "SIGINT is an interrupt, as from Ctrl-C.",
  SIGABRT: "SIGABRT means the process aborted itself after an internal failure.",
  SIGSEGV: "SIGSEGV means the process crashed on an invalid memory access.",
  SIGHUP: "SIGHUP means the terminal or parent process the process belonged to went away.",
  SIGPIPE: "SIGPIPE means the process wrote to a pipe or socket whose other end had closed.",
  ENOSPC: "ENOSPC means the disk was full.",
  EACCES: "EACCES means permission was denied.",
  EPERM: "EPERM means the operation was not permitted.",
  ENOENT: "ENOENT means a file or directory it needed did not exist.",
  EIO: "EIO is a low-level input/output error from the disk or device.",
  EBUSY: "EBUSY means the file or resource was in use by something else.",
  EMFILE: "EMFILE means the process had too many files open.",
  ETIMEDOUT: "ETIMEDOUT means a network operation timed out.",
  ECONNREFUSED: "ECONNREFUSED means nothing was listening at the address it connected to.",
  ECONNRESET: "ECONNRESET means the other side closed the connection abruptly.",
  EPIPE: "EPIPE means it wrote to a connection that was already closed.",
  EADDRINUSE: "EADDRINUSE means the port it wanted was already taken.",
  AbortError: "AbortError means the operation was cancelled before it finished.",
  TimeoutError: "TimeoutError means the operation took too long and was given up on.",
};

function meaningOf(code: string): string | null {
  if (Object.hasOwn(CODE_MEANINGS, code)) return CODE_MEANINGS[code]!;
  const exit = /^code-(\d+)$/.exec(code);
  if (exit) {
    return `code-${exit[1]} means the process exited by itself with exit code ${exit[1]}${exit[1] === "0" ? " (it thought it had finished normally)" : " (a failure)"}.`;
  }
  return null;
}

function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 120_000) return `${Math.round(ms / 100) / 10} s`;
  if (ms < 2 * 3_600_000) return `${Math.round(ms / 6_000) / 10} min`;
  return `${Math.round(ms / 360_000) / 10} h`;
}

function times(count: number): string {
  return count === 1 ? "once" : `${count} times`;
}

/** One sentence per evidence field. Unknown fields are kept as they are. */
export function explainEvidence(evidence: Signal["evidence"]): string[] {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(evidence)) {
    const number = typeof value === "number" ? value : Number.NaN;
    const counted = /^(exitCause|error\.signal|crashReport)\.(.+)$/.exec(key);
    if (counted && Number.isFinite(number)) {
      const [, field, label = ""] = counted;
      if (field === "crashReport") {
        const endings = `${number} ending${number === 1 ? "" : "s"}`;
        lines.push(
          label === "true"
            ? `A crash report was written for ${endings}.`
            : `No crash report was written for ${endings}.`,
        );
      } else if (field === "error.signal") {
        const meaning = meaningOf(label);
        lines.push(`Ended by signal ${label} ${times(number)}.${meaning ? ` ${meaning}` : ""}`);
      } else {
        lines.push(`Exit cause \`${label}\` ${times(number)}.`);
      }
      continue;
    }
    switch (key) {
      case "level":
        lines.push(
          value === "error"
            ? "Logged at error level: the code that wrote it treats it as a failure."
            : "Logged at warning level: the code that wrote it carried on.",
        );
        break;
      case "machines":
        // The ticket's "how often" line names the machines.
        break;
      case "lagMs":
        lines.push(`The worst delay was ${duration(number)}.`);
        break;
      case "durationMs":
        lines.push(`The longest took ${duration(number)}.`);
        break;
      case "faultSeconds":
        lines.push(
          `The longest stretch before it recovered on its own was ${duration(number * 1000)}.`,
        );
        break;
      case "recoveries":
        lines.push(`It recovered on its own ${times(number)}.`);
        break;
      case "ranForMs":
        lines.push(`The longest-lived process ran for ${duration(number)} before it ended.`);
        break;
      case "oomKills":
        lines.push(
          `The backend's Linux control group (cgroup) recorded up to ${number} out-of-memory ${number === 1 ? "kill" : "kills"} during a single affected run.`,
        );
        break;
      case "staleForMs":
        lines.push(`The state was stale for up to ${duration(number)}.`);
        break;
      case "exitCode":
      case "error.exitCode":
        lines.push(`The highest exit code seen was ${String(value)}.`);
        break;
      case "longestRunHours":
        lines.push(`The longest affected run had lasted ${String(value)} h.`);
        break;
      case "lastRssMiBBeforeCrash":
        lines.push(`Memory use just before it ended was up to ${String(value)} MiB.`);
        break;
      case "grownMiB":
        lines.push(`Memory grew by up to ${String(value)} MiB within one run.`);
        break;
      case "peakMiB":
        lines.push(`Memory peaked at ${String(value)} MiB.`);
        break;
      case "worstStallMs":
        lines.push(`The worst stall lasted ${duration(number)}.`);
        break;
      case "failureRate":
        lines.push(`${Math.round(number * 1000) / 10}% of its runs failed.`);
        break;
      case "started":
        lines.push(`It ran ${times(number)} in total.`);
        break;
      case "maxMs":
        lines.push(`The slowest call took ${duration(number)}.`);
        break;
      case "totalMs":
        lines.push(`Together the slow calls took ${duration(number)}.`);
        break;
      case "maxWaitMs":
        lines.push(`The longest wait was ${duration(number)}.`);
        break;
      case "sinceBackendStartHours":
        lines.push(`Counted over the ${String(value)} h since the backend last started.`);
        break;
      default:
        lines.push(`${key}: ${String(value)}.`);
    }
  }
  return lines;
}

function firstSentence(text: string): string {
  const match = /^(.+?[.!?])(\s|$)/s.exec(text.trim());
  return (match?.[1] ?? text).trim();
}

function bounded(text: string, max = 600): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** The short name an area's description opens with ("The Claude bridge: …"), if it has one. */
function areaName(spec: LogAreaSpec | undefined): string | null {
  const match = spec ? /^The ([^:.]{3,40}):/.exec(spec.description) : null;
  return match?.[1] ?? null;
}

function humanEvent(event: string): string {
  return event.replace(/[.-]+/g, " ").trim();
}

function capitalise(text: string): string {
  return text.length > 0 ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

interface LoggedEvent {
  area: string;
  event: string;
  provider: string | null;
  qualifier: string | null;
}

/** Splits a logged signal's title (`<area> <event> (<provider>): <qualifier>`) back into its parts. */
function loggedEvent(signal: Pick<Signal, "title">): LoggedEvent | null {
  const match = /^(\S+) (\S+)(?: \(([^)]+)\))?(?:: (.+))?$/.exec(signal.title);
  if (!match) return null;
  return {
    area: match[1]!,
    event: match[2]!,
    provider: match[3] ?? null,
    qualifier: match[4] ?? null,
  };
}

// Same grammar as the area and event names checked by log-vocabulary.test.ts.
const LOG_NAME = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;

export function explainSignal(signal: Signal): SignalExplanation {
  const details = explainEvidence(signal.evidence);
  const special = derived(signal);
  if (special) {
    return {
      title: signal.title,
      what: special.what,
      impact: special.impact ?? CATEGORY_IMPACT[signal.category],
      background: backgroundFor(
        signal.signature.startsWith("backend:event-loop")
          ? "event-loop"
          : signal.signature.split(":")[0]!,
      ),
      recorded: [
        `Measured from the app's ${sourceName(signal.source)}, not from a single log line.`,
      ],
      details,
      lookFirst: special.lookFirst,
    };
  }

  const logged = signal.source === "essential-log" ? loggedEvent(signal) : null;
  if (!logged) {
    return {
      title: signal.title,
      what: `${signal.source === "essential-log" ? diagnosticLiteral(signal.title) : signal.title}.`,
      impact: CATEGORY_IMPACT[signal.category],
      background: backgroundFor(signal.signature.split(":")[0]!),
      recorded: [`Recorded in the app's ${sourceName(signal.source)}.`],
      details,
      lookFirst: [],
    };
  }

  const vocabulary: Readonly<Record<string, LogAreaSpec>> = LOG_VOCABULARY;
  const spec = Object.hasOwn(vocabulary, logged.area) ? vocabulary[logged.area] : undefined;
  const eventSpec =
    spec && Object.hasOwn(spec.events, logged.event) ? spec.events[logged.event] : undefined;
  const description = typeof eventSpec === "string" ? eventSpec : eventSpec?.description;
  const areaText = diagnosticLiteral(logged.area);
  const eventText = diagnosticLiteral(logged.event);
  const named = areaName(spec);
  const extras = [logged.provider, logged.qualifier].filter(Boolean).join(", ");
  const title = capitalise(
    `${named ?? humanEvent(logged.area)}: ${humanEvent(logged.event)}${extras ? ` (${extras})` : ""}`,
  );
  const where = named
    ? `It happened in the ${named}.`
    : spec
      ? `It happened in the ${areaText} part of the app: ${firstSentence(spec.description)}`
      : "";
  const meaning = logged.qualifier ? meaningOf(logged.qualifier) : null;
  const what = [
    description
      ? firstSentence(description)
      : `The app logged the event ${eventText} in its ${areaText} area.`,
    where,
    logged.provider ? `The agent platform involved was ${logged.provider}.` : null,
    logged.qualifier
      ? `It reported \`${logged.qualifier}\`${meaning ? `: ${meaning}` : "."}`
      : null,
  ]
    .filter(Boolean)
    .join(" ");

  const recorded = [
    `Log event ${eventText} in the ${areaText} area${typeof signal.evidence.level === "string" ? `, at ${signal.evidence.level} level` : ""}.`,
  ];
  if (spec) recorded.push(`The \`${logged.area}\` area covers: ${spec.description}`);
  if (!description) {
    recorded.push(
      "This event has no description in the log vocabulary, so its meaning has to be read from the code that writes it.",
    );
  } else if (firstSentence(description) !== description.trim()) {
    recorded.push(`The log vocabulary describes the event in full as: ${bounded(description)}`);
  }
  if (logged.qualifier) {
    recorded.push(
      `\`${logged.qualifier}\` is the kind of failure the event reported (from its kind, reason, error code or signal field).`,
    );
  }

  const lookFirst: string[] = [];
  if (LOG_NAME.test(logged.event)) {
    lookFirst.push(
      `Find where the event is written with \`git grep -nF -e '"${logged.event}"' -- apps bridges packages\`.`,
    );
  }
  if (eventSpec !== undefined) {
    lookFirst.push(
      `Find the declaration in \`packages/protocol/src/log-vocabulary/\` under the \`${logged.area}\` area.`,
    );
  }
  lookFirst.push(
    "The saved diagnostics keep no error messages or stack traces. On an affected machine with Settings → Save logs to disk enabled, check the full application log around the times above (docs/architecture/logging.md).",
  );

  return {
    title: title.length <= 140 ? title : signal.title,
    what,
    impact: CATEGORY_IMPACT[signal.category],
    background: backgroundFor(logged.area),
    recorded,
    details,
    lookFirst,
  };
}

function sourceName(source: Signal["source"]): string {
  switch (source) {
    case "essential-log":
      return "essential event log";
    case "health-summary":
      return "health summary (memory, CPU and run endings sampled while it runs)";
    case "database":
      return "database statistics";
    case "insights":
      return "conversation review";
  }
}
