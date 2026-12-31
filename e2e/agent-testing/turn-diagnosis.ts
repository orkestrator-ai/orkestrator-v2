/**
 * What a container cell says when a turn does not answer in time.
 *
 * "Pi never answered" alone cannot tell a lost approval from a stalled turn or
 * a slow machine, and the isolated runner deletes the profile and its logs
 * afterwards. So the failure itself carries the turn's phase and messages,
 * whether an approval is still pending, what became of the click on its card
 * and whether the command ran. It only describes: it never turns a failure into
 * a pass.
 *
 * What the wait itself last saw comes first. The turn is read once more after
 * it, but that read can fail, or find a turn that has finished since, so it is
 * reported beside the earlier state and never in its place.
 */
import type { Page, Request, Response } from "@playwright/test";
import { invokeRequestBody } from "./invoke-request";

/** The part of a session's projection the report reads. */
export type DiagnosedTurn = {
  turn: { phase: string; error?: string };
  messages: Array<{ id: string; role: string; content?: unknown; parts?: unknown }>;
  interactions: Array<{ id: string; kind: string; state: string; expiresAt?: number }>;
} | null;

/** One answer the page sent for an interaction, as the gateway replied to it. */
export interface InteractionAnswer {
  sentAt: number;
  action: string;
  answeredAt?: number;
  /** The backend's `result` (`applied`, `stale`, ...), or why there is none. */
  outcome?: string;
}

/** How the time-limited reads of the projection went, and the last turn they saw. */
export interface TurnReads {
  answered: number;
  failed: number;
  slowestMs: number;
  lastAnsweredAt?: number;
  /** Set while a read has not come back. */
  waitingSince?: number;
  /** The last session a read returned. A later read that finds none keeps it. */
  lastTurn?: { at: number; turn: NonNullable<DiagnosedTurn> };
}

export interface TurnReport {
  label: string;
  /** When the wait gave up. Every age counts back from here. */
  now: number;
  waitedMs: number;
  reads: TurnReads;
  /** The turn as read once more after the wait, or why it could not be read. */
  later: { at: number; turn: DiagnosedTurn } | { unreadable: string };
  previous: ReadonlySet<string>;
  /** Message text belongs in a report only when the model is a fake. */
  showText: boolean;
  /** Undefined when the wait followed no approval. */
  answers?: readonly InteractionAnswer[];
  /** `ran`, `not run`, or why that is unknown; undefined without a marker. */
  command?: string;
  /** The container's clock against this machine's: an answer dated before its request is refused. */
  clock?: string;
  /** What the page showed, such as the card's own error. */
  screen?: string;
  bridgeLog?: string;
}

/** Bounds each look at a turn that has already missed its time limit. */
export const EVIDENCE_TIMEOUT_MS = 10_000;
const MAX_MESSAGES = 12;
const MAX_TEXT = 200;

export function newTurnReads(): TurnReads {
  return { answered: 0, failed: 0, slowestMs: 0 };
}

/** Runs one read and records how it went and what it saw; its result and errors pass through. */
export async function recordRead<T extends DiagnosedTurn>(
  reads: TurnReads,
  read: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  reads.waitingSince = started;
  try {
    const value = await read();
    reads.answered += 1;
    reads.lastAnsweredAt = Date.now();
    if (value) reads.lastTurn = { at: reads.lastAnsweredAt, turn: value };
    return value;
  } catch (error) {
    reads.failed += 1;
    throw error;
  } finally {
    reads.slowestMs = Math.max(reads.slowestMs, Date.now() - started);
    reads.waitingSince = undefined;
  }
}

function clip(text: string, limit = MAX_TEXT): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

function describeParts(parts: unknown): string {
  if (!Array.isArray(parts) || parts.length === 0) return "";
  const names = parts.map((part) => {
    const { type, toolName, toolState } = (part ?? {}) as Record<string, unknown>;
    if (typeof toolName !== "string") return typeof type === "string" ? type : "part";
    return `${toolName}:${typeof toolState === "string" ? toolState : "no state"}`;
  });
  return ` [${names.join(", ")}]`;
}

function describeTurn(report: TurnReport, turn: NonNullable<DiagnosedTurn>): string[] {
  const lines = [
    `turn phase: ${turn.turn.phase}` +
      (turn.turn.error
        ? ` (error: ${report.showText ? clip(turn.turn.error) : "text withheld"})`
        : ""),
  ];
  const pending = turn.interactions.filter((request) => request.state === "pending");
  lines.push(
    pending.length === 0
      ? "approval still pending: no"
      : `approval still pending: yes (${pending
          .map((request) =>
            request.expiresAt === undefined
              ? request.kind
              : `${request.kind}, expires in ${Math.round((request.expiresAt - report.now) / 1000)} s`,
          )
          .join("; ")})`,
  );
  const added = turn.messages.filter((message) => !report.previous.has(message.id));
  const shown = added.slice(-MAX_MESSAGES);
  lines.push(
    `new messages: ${added.length}` +
      (shown.length < added.length ? ` (last ${shown.length} shown)` : ""),
  );
  for (const message of shown) {
    const text = typeof message.content === "string" ? message.content : "";
    lines.push(
      `  ${message.role}${describeParts(message.parts)}: ` +
        (report.showText ? JSON.stringify(clip(text)) : `${text.length} characters`),
    );
  }
  return lines;
}

function describeAnswers(answers: readonly InteractionAnswer[], now: number): string[] {
  if (answers.length === 0) return ["approval answer: the page never sent one"];
  return answers.map((answer) => {
    const sent = `approval answer: "${answer.action}" sent ${now - answer.sentAt} ms ago, `;
    if (answer.answeredAt === undefined) return `${sent}no reply yet`;
    const outcome = answer.outcome ?? "unknown outcome";
    // The page goes on listening while the evidence is gathered.
    return answer.answeredAt > now
      ? `${sent}no reply until ${answer.answeredAt - now} ms after the wait: ${outcome}`
      : `${sent}${outcome} after ${answer.answeredAt - answer.sentAt} ms`;
  });
}

function indent(lines: readonly string[]): string[] {
  return lines.map((line) => `  ${line}`);
}

/** What the wait last saw, then what one more read found. */
function describeBothTurns(report: TurnReport): string[] {
  const { reads, later, now } = report;
  const seen = reads.lastTurn && describeTurn(report, reads.lastTurn.turn);
  const lines = seen
    ? [`last seen ${now - reads.lastTurn!.at} ms before the wait ended:`, ...indent(seen)]
    : [
        reads.answered > 0
          ? "during the wait: the backend held no such session"
          : "during the wait: no read came back",
      ];
  if ("unreadable" in later) {
    return [...lines, `read again after the wait: could not be read (${later.unreadable})`];
  }
  const again = `read again ${later.at - now} ms after the wait ended:`;
  if (later.turn === null) return [...lines, `${again} the backend holds no such session`];
  const found = describeTurn(report, later.turn);
  return seen && found.join("\n") === seen.join("\n")
    ? [...lines, `${again} no change`]
    : [...lines, again, ...indent(found)];
}

/** The report as text, one fact per line. */
export function describeUnansweredTurn(report: TurnReport): string {
  const { reads, now } = report;
  const lines = [`${report.label} turn after ${Math.round(report.waitedMs / 1000)} s:`];
  lines.push(...describeBothTurns(report));
  if (report.answers) lines.push(...describeAnswers(report.answers, now));
  if (report.command !== undefined) lines.push(`command: ${report.command}`);
  if (report.clock) lines.push(`container clock: ${report.clock}`);
  if (report.screen) lines.push(`on screen: ${report.screen}`);
  lines.push(
    `reads: ${reads.answered} answered, ${reads.failed} failed, slowest ${reads.slowestMs} ms` +
      (reads.lastAnsweredAt === undefined ? "" : `, last ${now - reads.lastAnsweredAt} ms ago`) +
      (reads.waitingSince === undefined
        ? ""
        : `, one unanswered for ${now - reads.waitingSince} ms`),
  );
  if (report.bridgeLog) {
    lines.push("bridge log:", ...report.bridgeLog.split("\n").map((line) => `  ${line}`));
  }
  return lines.join("\n");
}

/** A wait that gave up, as it stood then. */
export interface TurnWait extends Pick<
  TurnReport,
  "label" | "reads" | "previous" | "showText" | "answers"
> {
  startedAt: number;
}

/** Where the rest of the report comes from; each source is read once. */
export interface TurnSources {
  turn: () => Promise<DiagnosedTurn>;
  command?: () => string | Promise<string>;
  clock?: () => string | Promise<string>;
  screen?: () => string | Promise<string>;
  bridgeLog?: () => string | Promise<string>;
}

type Evidence<T> = { value: T } | { missing: string };

/**
 * Reads one piece of evidence; failing to is itself worth reporting. A source
 * that blocks this process has to bound itself: the timer cannot run meanwhile.
 */
async function readEvidence<T>(
  source: () => T | Promise<T>,
  limitMs: number,
): Promise<Evidence<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<Evidence<T>>((resolve) => {
    timer = setTimeout(() => resolve({ missing: `no answer in ${limitMs} ms` }), limitMs);
  });
  try {
    return await Promise.race([
      Promise.resolve()
        .then(source)
        .then((value) => ({ value })),
      limit,
    ]);
  } catch (error) {
    return { missing: error instanceof Error ? error.message.split("\n")[0]! : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** Gathers what can still be learned about a turn that did not answer, and describes it. */
export async function diagnoseTurn(
  wait: TurnWait,
  sources: TurnSources,
  limitMs = EVIDENCE_TIMEOUT_MS,
): Promise<string> {
  const { startedAt, ...known } = wait;
  const now = Date.now();
  // Copied: a read still in flight would go on changing it.
  const reads = { ...wait.reads };
  const turn = await readEvidence(
    async () => ({ turn: await sources.turn(), at: Date.now() }),
    limitMs,
  );
  const text = async (source?: () => string | Promise<string>) => {
    if (!source) return undefined;
    const found = await readEvidence(source, limitMs);
    return "value" in found ? found.value : `unknown (${found.missing})`;
  };
  return describeUnansweredTurn({
    ...known,
    now,
    waitedMs: now - startedAt,
    reads,
    later: "value" in turn ? turn.value : { unreadable: turn.missing },
    // One after the other: most of them block this process.
    command: await text(sources.command),
    clock: await text(sources.clock),
    screen: await text(sources.screen),
    bridgeLog: await text(sources.bridgeLog),
  });
}

type AnswerPage = Pick<Page, "on" | "off">;

/**
 * Records every interaction answer the page sends and what the backend made of
 * it. A click can finish without one (a card replaced under the pointer), and
 * an answer can come back refused; the turn looks the same in both cases.
 */
export function watchInteractionAnswers(page: AnswerPage): {
  answers: InteractionAnswer[];
  stop(): void;
} {
  const answers: InteractionAnswer[] = [];
  const byRequest = new Map<Request, InteractionAnswer>();
  const onRequest = (request: Request) => {
    if (!request.url().endsWith("/__orkestrator/invoke")) return;
    const body = invokeRequestBody<{
      command?: string;
      args?: { resolution?: { action?: string } };
    }>(request);
    if (body?.command !== "resolve_native_agent_interaction") return;
    const answer = { sentAt: Date.now(), action: body.args?.resolution?.action ?? "unknown" };
    answers.push(answer);
    byRequest.set(request, answer);
  };
  const settle = (request: Request, outcome: string) => {
    const answer = byRequest.get(request);
    if (!answer) return;
    answer.answeredAt = Date.now();
    answer.outcome = outcome;
  };
  const onResponse = (response: Response) => {
    const request = response.request();
    if (!byRequest.has(request)) return;
    void response
      .json()
      .then((reply: { result?: { result?: string } }) =>
        settle(request, reply.result?.result ?? `HTTP ${response.status()} without a result`),
      )
      .catch(() => settle(request, `HTTP ${response.status()}, unreadable reply`));
  };
  const onFailed = (request: Request) =>
    settle(request, `request failed (${request.failure()?.errorText ?? "no reason"})`);
  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onFailed);
  return {
    answers,
    stop() {
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("requestfailed", onFailed);
    },
  };
}
