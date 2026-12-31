/**
 * What a container cell says when a turn does not answer in time.
 *
 * "Pi never answered" alone cannot tell a lost approval from a stalled turn or
 * a slow machine, and the isolated runner deletes the profile and its logs
 * afterwards. So the failure itself carries the turn's phase and messages,
 * whether an approval is still pending, what became of the click on its card
 * and whether the command ran. It only describes: it waits for nothing and
 * never turns a failure into a pass.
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

/** How the time-limited reads of the projection went. */
export interface TurnReads {
  answered: number;
  failed: number;
  slowestMs: number;
  lastAnsweredAt?: number;
  /** Set while a read has not come back. */
  waitingSince?: number;
}

export interface TurnReport {
  label: string;
  now: number;
  waitedMs: number;
  reads: TurnReads;
  /** The turn as read after the time limit, or why it could not be read. */
  turn: DiagnosedTurn | { unreadable: string };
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

const MAX_MESSAGES = 12;
const MAX_TEXT = 200;

export function newTurnReads(): TurnReads {
  return { answered: 0, failed: 0, slowestMs: 0 };
}

/** Runs one read and records how long it took; its result and errors pass through. */
export async function recordRead<T>(reads: TurnReads, read: () => Promise<T>): Promise<T> {
  const started = Date.now();
  reads.waitingSince = started;
  try {
    const value = await read();
    reads.answered += 1;
    reads.lastAnsweredAt = Date.now();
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
    return answer.answeredAt === undefined
      ? `${sent}no reply yet`
      : `${sent}${answer.outcome ?? "unknown outcome"} after ${answer.answeredAt - answer.sentAt} ms`;
  });
}

/** The report as text, one fact per line. */
export function describeUnansweredTurn(report: TurnReport): string {
  const { reads, turn, now } = report;
  const lines = [`${report.label} turn after ${Math.round(report.waitedMs / 1000)} s:`];
  if (turn === null) lines.push("turn: the backend holds no such session");
  else if ("unreadable" in turn) lines.push(`turn: could not be read (${turn.unreadable})`);
  else lines.push(...describeTurn(report, turn));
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
