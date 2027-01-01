/**
 * A main coordinator's standing instruction: what the coordinator saves and
 * finishes through its tool, what the user clears from the coordinator's view,
 * and which coordinators are no longer woken for theirs
 * (docs/architecture/coordinator.md, "Standing work").
 *
 * Only a turn the user started may save or change one. Mail, a status message
 * and a timer cannot, because their text is untrusted. Any turn may finish it,
 * or say that everything left needs the user.
 * Nothing here grants a permission, and nothing logs the user's words.
 */
import { randomUUID } from "node:crypto";
import {
  clearCoordinatorStandingInstructionCommand,
  listStoppedCoordinatorsCommand,
  setCoordinatorStandingInstructionCommand,
} from "@orkestrator/protocol/contract/domains/coordinator";
import {
  coordinatorMainConversation,
  ORKESTRATOR_WORKSPACE_ID,
  type CoordinatorConversation,
  type CoordinatorWorkspace,
} from "@orkestrator/protocol/coordinator";
import {
  activeStandingInstruction,
  parseStandingInstruction,
  STANDING_INSTRUCTION_CLEARED_REFUSAL,
  STANDING_INSTRUCTION_LIMITS,
  STANDING_INSTRUCTION_USER_TURN_REFUSAL,
  standingInstructionState,
  type CoordinatorStandingInstruction,
} from "@orkestrator/protocol/coordinator-standing-instruction";
import {
  parseStandingWake,
  STANDING_NEEDS_USER_MAX_CHARS,
  standingWakeNotice,
  standingWakeTurn,
  type CoordinatorStandingWake,
} from "@orkestrator/protocol/coordinator-standing-wake";
import { createLogger } from "@orkestrator/protocol/logger";
import {
  hostTimeZone,
  isValidTimeZone,
  resolveOneShotTime,
  ScheduleTimeError,
} from "@orkestrator/protocol/schedule-time";
import type { CommandContext } from "./context.js";
import type { CommandRegistrar } from "./registry-types.js";
import { userTurnActive } from "./registry-home-delegation.js";
import { asNonBlankString } from "./validation.js";

const log = createLogger("coordinator");

/** An end further away than this is most likely a mistake. */
const MAX_END_AHEAD_MS = 366 * 24 * 60 * 60_000;

interface StandingCaller {
  projectId: string;
  coordinatorId: string;
  conversationId: string;
  scheduledTurnOrigin: boolean;
}

function callerOf(scope: unknown): StandingCaller {
  const { projectId, coordinatorId, conversationId, turnOrigin } = (scope ?? {}) as Record<
    string,
    unknown
  >;
  if (
    typeof projectId !== "string" ||
    typeof coordinatorId !== "string" ||
    typeof conversationId !== "string"
  ) {
    throw new Error("Coordinator scope is required");
  }
  return {
    projectId,
    coordinatorId,
    conversationId,
    // Only a scheduled fire carries one: a timer's turn is never the user's.
    scheduledTurnOrigin: turnOrigin !== undefined && turnOrigin !== null,
  };
}

/** The workspace and main conversation this caller is, or why it is not. */
async function mainOf(
  caller: StandingCaller,
  context: CommandContext,
): Promise<{ workspace: CoordinatorWorkspace; main: CoordinatorConversation }> {
  const workspace = await context.storage.coordinators.getCoordinatorWorkspaceById(
    caller.coordinatorId,
  );
  const main = workspace && coordinatorMainConversation(workspace);
  if (
    !workspace ||
    workspace.projectId !== caller.projectId ||
    caller.projectId === ORKESTRATOR_WORKSPACE_ID ||
    !main ||
    main.id !== caller.conversationId ||
    main.startupError
  ) {
    throw new Error("Only this project's main coordinator has a standing instruction.");
  }
  return { workspace, main };
}

function boundedText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Not saved: ${field} is required.`);
  }
  if (value.trim().length > max) {
    throw new Error(`Not saved: ${field} can have at most ${max} characters.`);
  }
  return value.trim();
}

/**
 * The end time, read as `create_schedule` reads one: a time without an offset
 * is the user's own (the zone their device last sent), not this machine's.
 */
function endsAtOf(
  value: unknown,
  userTimeZone: unknown,
  now: number,
): { endsAt: string; timeZoneUsed?: string } | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const given = typeof value === "string" ? value.trim() : "";
  const known = isValidTimeZone(userTimeZone);
  const zone = known ? userTimeZone : hostTimeZone();
  let at: number;
  try {
    at = resolveOneShotTime(given, zone, now);
  } catch (error) {
    if (!(error instanceof ScheduleTimeError)) throw error;
    throw new Error(
      "Not saved: endsAt must be a time such as 2026-12-31T06:00 (the user's local time) or 2026-12-31T06:00:00Z.",
      { cause: error },
    );
  }
  if (at <= now) throw new Error("Not saved: endsAt is in the past.");
  if (at - now > MAX_END_AHEAD_MS) throw new Error("Not saved: endsAt is more than a year away.");
  const absolute = given.startsWith("+") || /(?:Z|[+-]\d{2}:?\d{2})$/i.test(given);
  return {
    endsAt: new Date(at).toISOString(),
    ...(absolute
      ? {}
      : {
          timeZoneUsed: known
            ? `${zone} (the user's local time zone)`
            : `${zone} (the user's local time zone is not known yet, so this machine's)`,
        }),
  };
}

type StandingChange = {
  next: CoordinatorStandingInstruction | undefined;
  wake?: CoordinatorStandingWake;
} | null;

/** Changes this conversation's instruction in one step of the store. */
async function changeInstruction(
  context: CommandContext,
  caller: { projectId: string; coordinatorId: string; conversationId: string },
  change: (conversation: CoordinatorConversation) => StandingChange,
): Promise<boolean> {
  let changed = false;
  await context.storage.coordinators.mutateCoordinatorWorkspace(caller.projectId, (workspace) => {
    if (workspace?.id !== caller.coordinatorId) return workspace;
    const conversation = workspace.conversations.find((item) => item.id === caller.conversationId);
    if (!conversation || conversation.closedAt) return workspace;
    const result = change(conversation);
    if (!result) return workspace;
    changed = true;
    return {
      ...workspace,
      conversations: workspace.conversations.map((item) =>
        item.id === conversation.id
          ? {
              ...item,
              standingInstruction: result.next,
              ...(result.wake ? { standingWake: result.wake } : {}),
            }
          : item,
      ),
    };
  });
  return changed;
}

export function registerCoordinatorStandingInstructionCommands(register: CommandRegistrar): void {
  register(setCoordinatorStandingInstructionCommand, async ({ scope, input }, context) => {
    const caller = callerOf(scope);
    const { workspace, main } = await mainOf(caller, context);
    const args = (input ?? {}) as Record<string, unknown>;
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    if (args.action === "finish") {
      // Any turn may end it: ending grants nothing.
      const current = activeStandingInstruction(main.standingInstruction, now);
      if (!current) return { outcome: "none" as const };
      const ended = await changeInstruction(context, caller, (conversation) => {
        const stored = activeStandingInstruction(conversation.standingInstruction, Date.now());
        return stored
          ? { next: { ...stored, endedAt: new Date().toISOString(), endedBy: "coordinator" } }
          : null;
      });
      if (ended) log.info("standing-instruction.finished", { ...caller });
      return ended
        ? { outcome: "finished" as const, summary: current.summary }
        : { outcome: "none" as const };
    }
    if (args.action === "needs_user") {
      // Any turn may say it: it only holds the backend's own wakes.
      if (!activeStandingInstruction(main.standingInstruction, now))
        return { outcome: "none" as const };
      const text = boundedText(args.text, "text", STANDING_NEEDS_USER_MAX_CHARS);
      const noted = await changeInstruction(context, caller, (conversation) => {
        const stored = activeStandingInstruction(conversation.standingInstruction, Date.now());
        const turn = standingWakeTurn(conversation);
        if (!stored || !turn) return null;
        const wake = parseStandingWake(conversation.standingWake, stored.id);
        return {
          next: stored,
          wake: {
            ...(wake ?? { instructionId: stored.id, attempts: 0 }),
            needsUser: { turn, at: new Date().toISOString(), text },
          },
        };
      });
      if (noted) log.info("standing-instruction.needs-user", { ...caller });
      return { outcome: noted ? ("waiting" as const) : ("none" as const) };
    }
    if (args.action !== "save") throw new Error('action must be "save", "finish" or "needs_user".');

    // The same gate as the notes' save: the user's own turn, still running.
    if (
      caller.scheduledTurnOrigin ||
      main.statusTurn ||
      main.lastTurnOrigin !== "user" ||
      !main.lastTurnStartedAt ||
      !userTurnActive(context, workspace, main)
    ) {
      throw new Error(STANDING_INSTRUCTION_USER_TURN_REFUSAL);
    }
    const text = boundedText(args.text, "text", STANDING_INSTRUCTION_LIMITS.textMaxChars);
    const summary = boundedText(
      args.summary,
      "summary",
      STANDING_INSTRUCTION_LIMITS.summaryMaxChars,
    );
    const end = endsAtOf(args.endsAt, workspace.userTimeZone, now);
    const endsAt = end?.endsAt;
    const endsWhen =
      args.endsWhen === undefined || args.endsWhen === null || args.endsWhen === ""
        ? undefined
        : boundedText(args.endsWhen, "endsWhen", STANDING_INSTRUCTION_LIMITS.endsWhenMaxChars);
    const sourceTurnStartedAt = main.lastTurnStartedAt;
    let clearedThisTurn = false;
    const saved = await changeInstruction(context, caller, (conversation) => {
      // Re-checked against the record as it is now, inside the write.
      if (conversation.lastTurnStartedAt !== sourceTurnStartedAt) return null;
      // The user's clear is newer than the message this turn acts on, so a
      // retried or later save in the same turn must not undo it.
      const stored = parseStandingInstruction(conversation.standingInstruction);
      clearedThisTurn =
        stored?.endedBy === "user" &&
        Date.parse(stored.endedAt!) >= Date.parse(sourceTurnStartedAt);
      if (clearedThisTurn) return null;
      const earlier = activeStandingInstruction(conversation.standingInstruction, Date.now());
      return {
        next: {
          id: randomUUID(),
          text,
          summary,
          ...(endsAt ? { endsAt } : {}),
          ...(endsWhen ? { endsWhen } : {}),
          // A replaced one keeps standing since it first did.
          savedAt: earlier?.savedAt ?? nowIso,
          sourceTurnStartedAt,
          ...(earlier ? { changedAt: nowIso } : {}),
        },
      };
    });
    if (!saved) {
      throw new Error(
        clearedThisTurn
          ? STANDING_INSTRUCTION_CLEARED_REFUSAL
          : STANDING_INSTRUCTION_USER_TURN_REFUSAL,
      );
    }
    log.info("standing-instruction.saved", {
      ...caller,
      chars: text.length,
      ends: Boolean(endsAt),
    });
    return {
      outcome: "saved" as const,
      summary,
      ...end,
      ...(endsWhen ? { endsWhen } : {}),
    };
  });

  register(listStoppedCoordinatorsCommand, async (_args, { storage }) => {
    const [workspaces, projects] = await Promise.all([
      storage.coordinators.listCoordinatorWorkspaces(),
      storage.loadProjects(),
    ]);
    const names = new Map(projects.map((project) => [project.id, project.name]));
    const now = Date.now();
    return workspaces.flatMap((workspace) => {
      const main = coordinatorMainConversation(workspace);
      const stopped = main && standingWakeNotice(main, now);
      const notice = stopped?.notice;
      const projectName = names.get(workspace.projectId);
      if (!main || projectName === undefined || notice?.kind !== "stopped") return [];
      return [
        {
          projectId: workspace.projectId,
          projectName,
          conversationId: main.id,
          stoppedAt: notice.at,
          reason: notice.reason,
          wakes: notice.wakes,
          ...(stopped?.instruction.endsAt ? { endsAt: stopped.instruction.endsAt } : {}),
        },
      ];
    });
  });

  register(
    clearCoordinatorStandingInstructionCommand,
    async ({ projectId, conversationId, instructionId }, context) => {
      if (!context.coordinators) throw new Error("Coordinator service is unavailable");
      const id = asNonBlankString(projectId, "projectId");
      const conversation = asNonBlankString(conversationId, "conversationId");
      const seen = asNonBlankString(instructionId, "instructionId");
      const current = await context.coordinators.get(id);
      if (!current) throw new Error("Coordinator workspace was not found");
      const caller = {
        projectId: id,
        coordinatorId: current.workspace.id,
        conversationId: conversation,
      };
      const cleared = await changeInstruction(context, caller, (item) => {
        const stored = parseStandingInstruction(item.standingInstruction);
        if (!stored) return item.standingInstruction === undefined ? null : { next: undefined };
        // The user acts on the one they see. Another saved since stays, and the
        // answer shows it.
        if (stored.id !== seen) return null;
        const at = new Date().toISOString();
        const state = standingInstructionState(stored, Date.parse(at));
        // An ended one the coordinator finished is only dismissed. One the user
        // cleared stays until the coordinator has been told.
        if (state === "finished") return { next: undefined };
        if (state === "cleared") return null;
        // One whose time passed ended then, not now: dismissing it only hides
        // it, and the coordinator still hears once that its time passed.
        if (state === "expired") {
          if (stored.endToldAt) return { next: undefined };
          return stored.dismissedAt ? null : { next: { ...stored, dismissedAt: at } };
        }
        return { next: { ...stored, endedAt: at, endedBy: "user" } };
      });
      if (cleared) log.info("standing-instruction.cleared", { ...caller });
      // Read again, so the answer shows the change.
      const snapshot = await context.coordinators.get(id);
      if (!snapshot) throw new Error("Coordinator workspace was not found");
      return snapshot;
    },
  );
}
