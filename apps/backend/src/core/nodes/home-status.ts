import {
  AGENT_MAIL_MAX_BODY_BYTES,
  normalizeAgentMessagingSettings,
  wasAlreadySent,
} from "@orkestrator/protocol/agent-mail";
import {
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorMainConversation,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import type { BackendId } from "@orkestrator/protocol/federation";
import type {
  HomeStatusRound,
  HomeStatusTarget,
  HomeStatusTargetState,
  StorageService,
} from "../storage/index.js";
import { HomeReportRefusedError, receiveHomeReport } from "./home-reports.js";
import type { HomeReport } from "./node-mail.js";

/** The id of one project's status question, distinct from a delegation's `home-` id. */
const HOME_STATUS_QUESTION_ID = /^status-[a-f0-9]{64}$/;

export function isHomeStatusQuestionId(id: unknown): id is string {
  return typeof id === "string" && HOME_STATUS_QUESTION_ID.test(id);
}

/** How long a round waits for answers once every project was asked. */
export const HOME_STATUS_WAIT_MS = 10 * 60_000;
/** A round ends this long after it was asked, even while machines are still being tried. */
export const HOME_STATUS_MAX_WAIT_MS = 30 * 60_000;
/** A project coordinator's reply, kept whole for `get_status_update`. */
export const HOME_STATUS_REPLY_MAX_BYTES = 4 * 1024;

/** Cuts to a byte length without splitting a character. */
export function clipBytes(text: string, max: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= max) return text;
  let end = Math.max(0, max - 3);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString("utf8")}…`;
}

export function validStatusReply(body: unknown): body is string {
  return (
    typeof body === "string" &&
    body.trim().length > 0 &&
    Buffer.byteLength(body, "utf8") <= HOME_STATUS_REPLY_MAX_BYTES
  );
}

/**
 * Records a project coordinator's one reply. The question's id names the
 * round and the project; the authenticated link names the machine. A reply
 * after the wait ended is kept and marked late, even when no pass has closed
 * the round yet: it is closed here first, so its update says the same either
 * way. Nothing here sends mail or starts a turn: the combined update does, once.
 */
export async function receiveHomeStatusReply(
  storage: StorageService,
  nodeId: BackendId,
  report: HomeReport,
  body: string,
  now = Date.now(),
): Promise<{ late: boolean }> {
  const { delegationId: questionId, projectId } = report;
  if (!isHomeStatusQuestionId(questionId) || !validStatusReply(body))
    throw new HomeReportRefusedError("Invalid status reply");
  const owns = (target: HomeStatusTarget) =>
    target.questionId === questionId && target.nodeId === nodeId && target.projectId === projectId;
  const round = (await storage.homeStatusRounds.listHomeStatusRounds()).find((row) =>
    row.targets.some(owns),
  );
  const refused = () => new HomeReportRefusedError("Reply does not match a status question");
  if (!round) throw refused();
  let conflict = false;
  const stored = storage.homeStatusRounds.updateHomeStatusRound(round.id, (current) => {
    const target = current.targets.find(owns);
    if (!target || target.deleted) return null;
    if (target.reply) {
      // A lost acknowledgement replays the same reply; a second, different one is refused.
      conflict = target.reply.body !== body;
      return null;
    }
    if (!current.closedAt && now >= current.deadline) closeRound(current, now);
    target.state = "replied";
    delete target.reason;
    delete target.retryAt;
    target.reply = { body, at: new Date(now).toISOString(), late: Boolean(current.closedAt) };
    return current;
  });
  if (conflict) throw new HomeReportRefusedError("This status question was already answered");
  const reply = stored?.targets.find(owns)?.reply;
  if (!reply) throw refused();
  return { late: reply.late };
}

/**
 * What a leaf queued for Orkestrator: an update on delegated work, or a status
 * reply. Only a definitive refusal leaves its outbox. A pending handoff, a
 * muted inbox or a storage failure stays queued and is retried.
 */
export async function receiveCollectedHomeReport(
  storage: StorageService,
  nodeId: BackendId,
  report: HomeReport,
  body: string,
  /** The item's number in that node's outbox, which offers it again until it is acknowledged. */
  seq: number,
): Promise<"delivered" | "refused"> {
  try {
    if (isHomeStatusQuestionId(report.delegationId))
      await receiveHomeStatusReply(storage, nodeId, report, body);
    else await receiveHomeReport(storage, nodeId, report, body, { outboxItem: { nodeId, seq } });
    return "delivered";
  } catch (error) {
    if (error instanceof HomeReportRefusedError) return "refused";
    throw error;
  }
}

const count = (n: number, singular: string, plural = `${singular}s`) =>
  `${n} ${n === 1 ? singular : plural}`;

const LISTED: readonly [HomeStatusTargetState, string][] = [
  ["no-answer", "Did not answer in time"],
  ["offline", "Machine offline"],
  ["could-not-start", "Coordinator could not start"],
  ["unavailable", "Could not be asked"],
  ["unsupported", "Machine runs a version without status questions; nothing sent"],
  ["not-asked", "Not asked: inactive for the last 7 days"],
];

/** The day alone: enough to judge how stale a project is. */
export function lastActiveText(at: string | null | undefined): string {
  return at ? `last active ${at.slice(0, 10)}` : "no recorded activity";
}

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

const SHORTENED = "\n(shortened; get_status_update has the full reply)";
/** A reply gets at least this much, heading included; below it, later ones are counted instead. */
const MIN_REPLY_SECTION = 320;
/** Kept free for the line that counts replies left out, and the blank lines around it. */
const OMITTED_RESERVE = 128;

/** Each reply under its project's name, in at most `room` bytes, and how many did not fit. */
function replySections(replied: readonly HomeStatusTarget[], room: number): string[] {
  const sections: string[] = [];
  let left = room - OMITTED_RESERVE;
  for (const target of replied) {
    const { body, late } = target.reply!;
    const title = `${clipBytes(target.label, 80)} (${clipBytes(target.machine, 60)}) replied${late ? " late" : ""}:\n`;
    const quoted = body
      .trim()
      .split(/\r\n|[\r\n\u2028\u2029]/)
      .map((line) => `> ${line}`)
      .join("\n");
    // What is left is shared evenly, so one long reply cannot crowd out another.
    const even = Math.floor(left / (replied.length - sections.length));
    // The 2 is the blank line before the next section.
    const space = Math.min(left, Math.max(even, MIN_REPLY_SECTION)) - bytes(title) - 2;
    let text = quoted;
    if (bytes(quoted) > space) {
      if (space < MIN_REPLY_SECTION / 2) break;
      text = clipBytes(quoted, space - bytes(SHORTENED)) + SHORTENED;
    }
    sections.push(title + text);
    left -= bytes(title) + bytes(text) + 2;
  }
  const omitted = replied.length - sections.length;
  if (omitted > 0)
    sections.push(
      `${count(omitted, "more project")} replied, left out here for length; get_status_update has every reply.`,
    );
  return sections;
}

/**
 * The one combined update. Every project is accounted for: a section that
 * does not fit ends with how many it left out, and `get_status_update` has
 * the rest. Replies are quoted line by line, so one cannot pass itself off
 * as another project's section.
 */
export function renderHomeStatusUpdate(round: HomeStatusRound): string {
  const replied = round.targets.filter((target) => target.reply);
  const asked = round.targets.filter((target) =>
    ["asked", "replied", "no-answer"].includes(target.state),
  );
  const head = [
    `Status question: ${clipBytes(round.question.replace(/\s+/g, " ").trim(), 600)}`,
    `Request ${round.requestId}. ${count(replied.length, "project")} replied of ${asked.length} asked.`,
  ];
  const lists = LISTED.flatMap(([state, title]) => {
    const rows = round.targets.filter((target) => target.state === state);
    if (rows.length === 0) return [];
    let used = 0;
    const lines: string[] = [];
    for (const target of rows) {
      const detail =
        state === "not-asked" ? lastActiveText(target.lastActiveAt) : (target.reason ?? "");
      const line = `- ${clipBytes(target.label, 80)} (${clipBytes(target.machine, 60)})${detail ? `: ${clipBytes(detail, 200)}` : ""}`;
      used += bytes(line) + 1;
      if (used > 3_500) break;
      lines.push(line);
    }
    if (lines.length < rows.length)
      lines.push(`- and ${rows.length - lines.length} more; get_status_update lists them`);
    return [`${title} (${rows.length}):\n${lines.join("\n")}`];
  });
  if (round.unlisted?.length)
    lists.push(
      `Projects unknown, because these machines could not be read in full: ${clipBytes(round.unlisted.join(", "), 1_000)}`,
    );
  const room = AGENT_MAIL_MAX_BODY_BYTES - bytes([...head, ...lists].join("\n\n")) - 2;
  return clipBytes(
    [...head, ...replySections(replied, room), ...lists].join("\n\n"),
    AGENT_MAIL_MAX_BODY_BYTES,
  );
}

const writeUpdate = (round: HomeStatusRound) => ({
  subject: homeStatusSubject(round),
  body: renderHomeStatusUpdate(round),
});

/** Ends the wait: whoever has not answered is named as such, and the update's text is fixed. */
function closeRound(round: HomeStatusRound, now: number): void {
  for (const target of round.targets) {
    if (target.state === "pending" && !target.contacted) {
      target.state = "unavailable";
      target.reason ??= "The wait ended before it could be asked.";
    } else if (target.state === "pending" || target.state === "asked") {
      target.state = "no-answer";
    }
    delete target.retryAt;
  }
  round.closedAt = new Date(now).toISOString();
  round.updatePending = true;
  round.update = writeUpdate(round);
}

/** Ends rounds that are complete or out of time and hands each combined update to Agent Mail. */
export async function settleHomeStatusRounds(
  storage: StorageService,
  now = Date.now(),
): Promise<void> {
  const rounds = await storage.homeStatusRounds.listHomeStatusRounds();
  for (const { id, closedAt } of rounds) {
    if (closedAt) continue;
    storage.homeStatusRounds.updateHomeStatusRound(id, (round) => {
      if (round.closedAt) return null;
      const has = (state: HomeStatusTargetState) =>
        round.targets.some((target) => target.state === state);
      let changed = false;
      if (!round.askedAll && !has("pending")) {
        round.askedAll = true;
        round.deadline = Math.min(round.deadline, now + HOME_STATUS_WAIT_MS);
        changed = true;
      }
      if (now < round.deadline && (has("pending") || has("asked"))) return changed ? round : null;
      closeRound(round, now);
      return round;
    });
  }
  const waiting = (await storage.homeStatusRounds.listHomeStatusRounds()).filter(
    (round) => round.closedAt && round.updatePending,
  );
  if (waiting.length === 0) return;
  const settings = normalizeAgentMessagingSettings(
    (await storage.loadConfig()).global.agentMessaging,
  );
  // Kept: it is sent once messaging is on again, and stays readable until then.
  if (!settings.enabled) return;
  const home = await storage.coordinators.getCoordinatorWorkspace(ORKESTRATOR_WORKSPACE_ID);
  const main = home && coordinatorMainConversation(home);
  let failure: unknown;
  for (const round of waiting) {
    if (
      !home ||
      !main ||
      main.id !== round.conversationId ||
      main.mailboxIncarnationId !== round.mailboxIncarnationId
    ) {
      // The conversation that asked was replaced; nobody else may receive its answers.
      storage.homeStatusRounds.updateHomeStatusRound(round.id, dropUpdate);
      continue;
    }
    // Read again: a project may have been deleted since, and its reply with it.
    const update = storage.homeStatusRounds.updateHomeStatusRound(round.id, (current) => {
      if (!current.updatePending || current.update) return null;
      current.update = writeUpdate(current);
      return current;
    })?.update;
    if (!update) continue;
    try {
      // Idempotent by request id: a crash before the row is updated sends nothing twice.
      const sent = await storage.sendAgentMail(
        {
          kind: "system",
          source: "home-status-update",
          projectId: home.projectId,
          resourceId: round.id,
          recipientIncarnation: main.mailboxIncarnationId,
        },
        {
          toEnvironmentId: coordinatorRuntimeId(home.id, main.id),
          toTabId: main.tabId,
          requestId: `status-update-${round.id}`,
          subject: update.subject,
          body: update.body,
        },
        {
          notice: {
            resource: { kind: "home-status", id: round.id },
            state: "completed",
            tone: round.targets.every((target) => target.reply) ? "success" : "info",
          },
        },
      );
      storage.homeStatusRounds.updateHomeStatusRound(round.id, (current) => ({
        ...dropUpdate(current),
        ...(sent.placement === "bounced" ? {} : { updateMessageId: sent.id }),
      }));
    } catch (error) {
      if (wasAlreadySent(error)) {
        // An earlier text was accepted, then rewritten for a deleted project, or
        // accepted so long ago that its message is gone. One is enough.
        storage.homeStatusRounds.updateHomeStatusRound(round.id, dropUpdate);
        continue;
      }
      // One refused update must not hold back another conversation's; retried next time.
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}

function dropUpdate(round: HomeStatusRound): HomeStatusRound {
  delete round.update;
  delete round.updatePending;
  return round;
}

function homeStatusSubject(round: HomeStatusRound): string {
  const replied = round.targets.filter((target) => target.reply).length;
  return `Status update · ${count(replied, "project")} replied of ${round.targets.length} · #${round.id.slice(7, 13)}`;
}
