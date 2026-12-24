import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import {
  checkCoordinatorUpstreamMergeCommand,
  dismissNoticesCommand,
  getCoordinatorPaneLayoutCommand,
  getSidebarViewSettingsCommand,
  listNoticeDismissalsCommand,
  reconcileNoticeDismissalsCommand,
  saveCoordinatorPaneLayoutCommand,
  updateSidebarViewSettingsCommand,
} from "@orkestrator/protocol/contract/domains/config";
import {
  getCoordinatorActionMarksCommand,
  setCoordinatorActionMarkCommand,
} from "@orkestrator/protocol/contract/domains/coordinator";
import { COORDINATOR_ACTION_MARK_LIMITS } from "@orkestrator/protocol/coordinator-action-marks";
import type { CoordinatorUpstreamMergeCheck } from "@orkestrator/protocol/coordinator-upstream-merge";
import {
  isNoticeOccurrenceId,
  isNoticeSessionIdentity,
  NOTICE_DISMISSAL_LIMITS,
  normalizeNoticeDismissalSessions,
} from "@orkestrator/protocol/notice-dismissals";
import { normalizeSidebarViewSettings } from "@orkestrator/protocol/sidebar-view-settings";
import type { CommandContext } from "./context.js";
import { asNonBlankString } from "./helpers.js";
import { checkUpstreamBeforeMessage } from "../coordinator/index.js";
import type { CommandRegistrar } from "./registry-types.js";

/**
 * Presentation state every client shares, which browsers used to keep in
 * their own localStorage (storage/client-state.ts), and the backend-side
 * decisions that went with it.
 *
 * - `get_coordinator_pane_layout {projectId}` → the stored record, or null.
 * - `save_coordinator_pane_layout {projectId, layout, expectedRevision}` →
 *   `saved` with the record, or `conflict` with the stored one.
 * - `check_coordinator_upstream_merge {projectId}` → whether to fast-forward
 *   the checkout before a message to the main coordinator. Refreshes the
 *   checkout status (subject to the fetch cooldown) unless a turn is running,
 *   and answers every mergeable checkout `automatic`: it is always merged.
 *   A slow or failed fetch is answered by fast-forwarding to the upstream
 *   commit already fetched (`coordinator/message-upstream.ts`).
 * - `list_notice_dismissals`, `dismiss_notices {sessions}`,
 *   `reconcile_notice_dismissals {sessionIdentity, activeOccurrenceIds}` →
 *   the dismissal snapshot.
 * - `get_sidebar_view_settings` and `update_sidebar_view_settings {settings,
 *   onlyUnset?}` → the sidebar's sort menu choices with their revision. An
 *   update names only the choices it changes.
 * - `get_coordinator_action_marks {projectId, conversationId}` and
 *   `set_coordinator_action_mark {projectId, conversationId, cardId, done}`
 *   (`coordinator` domain) → the conversation's manual action marks. The
 *   conversation must belong to the project's coordinator, open or closed.
 *
 * The config domain client answers which of these the backend owns from the
 * domain version (`CONFIG_CLIENT_STATE_CAPABILITIES`).
 */

async function coordinatorOwnerId(value: unknown, context: CommandContext): Promise<string> {
  return value === ORKESTRATOR_WORKSPACE_ID ? value : existingProjectId(value, context);
}

async function existingProjectId(value: unknown, context: CommandContext): Promise<string> {
  const projectId = asNonBlankString(value, "projectId");
  if (projectId.length > 200) throw new Error("projectId is too long");
  if (!(await context.storage.getProject(projectId))) throw new Error("Project not found");
  return projectId;
}

/** A conversation of the project's coordinator (closed ones included: their transcripts stay readable). */
async function existingConversationId(
  projectId: string,
  value: unknown,
  context: CommandContext,
): Promise<string> {
  const conversationId = asNonBlankString(value, "conversationId");
  if (conversationId.length > COORDINATOR_ACTION_MARK_LIMITS.idChars) {
    throw new Error("conversationId is too long");
  }
  const workspace = await context.storage.coordinators.getCoordinatorWorkspace(projectId);
  if (!workspace?.conversations.some((conversation) => conversation.id === conversationId)) {
    throw new Error("Coordinator conversation not found");
  }
  return conversationId;
}

export function registerClientStateCommands(register: CommandRegistrar): void {
  register(getCoordinatorPaneLayoutCommand, async ({ projectId }, context) =>
    context.storage.clientState.getCoordinatorPaneLayout(
      await coordinatorOwnerId(projectId, context),
    ),
  );
  register(
    saveCoordinatorPaneLayoutCommand,
    async ({ projectId, layout, expectedRevision }, context) => {
      if (
        typeof expectedRevision !== "number" ||
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 0
      ) {
        throw new Error("expectedRevision must be a non-negative integer");
      }
      return context.storage.clientState.saveCoordinatorPaneLayout(
        await coordinatorOwnerId(projectId, context),
        layout as never,
        expectedRevision,
      );
    },
  );

  register(
    checkCoordinatorUpstreamMergeCommand,
    async ({ projectId }, context): Promise<CoordinatorUpstreamMergeCheck> => {
      const projectGit = context.projectGit;
      if (!projectGit) throw new Error("Project Git service is unavailable");
      return checkUpstreamBeforeMessage(projectGit, await existingProjectId(projectId, context));
    },
  );
  register(getCoordinatorActionMarksCommand, async ({ projectId, conversationId }, context) => {
    const project = await coordinatorOwnerId(projectId, context);
    return context.storage.clientState.getCoordinatorActionMarks(
      project,
      await existingConversationId(project, conversationId, context),
    );
  });
  register(
    setCoordinatorActionMarkCommand,
    async ({ projectId, conversationId, cardId, done }, context) => {
      if (typeof done !== "boolean") throw new Error("done must be a boolean");
      const project = await coordinatorOwnerId(projectId, context);
      return context.storage.clientState.setCoordinatorActionMark(
        project,
        await existingConversationId(project, conversationId, context),
        asNonBlankString(cardId, "cardId"),
        done,
      );
    },
  );

  register(getSidebarViewSettingsCommand, (_args, context) =>
    context.storage.clientState.getSidebarViewSettings(),
  );
  register(updateSidebarViewSettingsCommand, ({ settings, onlyUnset }, context) => {
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw new Error("settings must be an object");
    }
    return context.storage.clientState.updateSidebarViewSettings(
      normalizeSidebarViewSettings(settings),
      onlyUnset,
    );
  });

  register(listNoticeDismissalsCommand, (_args, context) =>
    context.storage.clientState.listNoticeDismissals(),
  );
  register(dismissNoticesCommand, ({ sessions }, context) => {
    if (!Array.isArray(sessions) || sessions.length > NOTICE_DISMISSAL_LIMITS.sessionsPerRequest) {
      throw new Error("sessions must be a bounded array");
    }
    return context.storage.clientState.dismissNotices(normalizeNoticeDismissalSessions(sessions));
  });
  register(
    reconcileNoticeDismissalsCommand,
    ({ sessionIdentity, activeOccurrenceIds }, context) => {
      if (!isNoticeSessionIdentity(sessionIdentity)) throw new Error("Invalid sessionIdentity");
      if (!Array.isArray(activeOccurrenceIds) || activeOccurrenceIds.length > 256) {
        throw new Error("activeOccurrenceIds must be a bounded array");
      }
      return context.storage.clientState.reconcileNoticeDismissals(
        sessionIdentity,
        activeOccurrenceIds.filter(isNoticeOccurrenceId),
      );
    },
  );
}
