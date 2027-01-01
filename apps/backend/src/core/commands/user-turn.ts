/**
 * Whether a turn the user started is running in a coordinator conversation.
 * Imports only types from the other domains, so `commands/index.ts` can
 * re-export it without closing an import cycle.
 */
import { coordinatorRuntimeId, type CoordinatorWorkspace } from "@orkestrator/protocol/coordinator";
import type { NodeActionRequest } from "../nodes/index.js";
import type { CommandContext } from "./context.js";

/**
 * Whether the home main is inside a turn right now. The Control MCP
 * credential lives as long as its bridge, so a call that arrives after the
 * user's turn ended (a background task, a late retry) carries no user
 * authority. Background work alone counts as idle, and so does a session the
 * backend has not observed: delegation fails closed.
 */
export function userTurnActive(
  context: CommandContext,
  home: CoordinatorWorkspace,
  main: CoordinatorWorkspace["conversations"][number],
): boolean {
  if (main.lastTurnOrigin !== "user" || !main.agent || !context.nativeAgents) return false;
  const state = context.nativeAgents.sessionTurnActivitySnapshot(
    coordinatorRuntimeId(home.id, main.id),
    main.agent,
    main.logicalSessionKey,
  );
  return state === "working" || state === "waiting";
}

/**
 * Whether the turn that asked for this request still runs. The user was not
 * told that a restart would interrupt it, so this machine waits for its end.
 * A turn the same conversation began later does not count.
 */
export async function requestingTurnRuns(
  context: CommandContext,
  request: Pick<NodeActionRequest, "requestedBy" | "createdAt">,
): Promise<boolean> {
  const { projectId, coordinatorEnvironmentId } = request.requestedBy;
  const workspace = await context.storage.coordinators.getCoordinatorWorkspace(projectId);
  const conversation = workspace?.conversations.find(
    ({ id }) => coordinatorRuntimeId(workspace.id, id) === coordinatorEnvironmentId,
  );
  if (!workspace || !conversation || !userTurnActive(context, workspace, conversation)) {
    return false;
  }
  const startedAt = Date.parse(conversation.lastTurnStartedAt ?? "");
  return !(startedAt > Date.parse(request.createdAt));
}
