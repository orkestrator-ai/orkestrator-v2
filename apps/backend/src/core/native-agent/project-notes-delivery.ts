import {
  COORDINATOR_CONTEXT_CLOSE_TAG,
  ORKESTRATOR_WORKSPACE_ID,
} from "@orkestrator/protocol/coordinator";
import {
  hasProjectNotes,
  projectNotesPromptSection,
  type ProjectNotesDelivery,
} from "@orkestrator/protocol/project-notes";
import { wrapSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
import type { NativeAgentRuntimeProvider } from "../agent-provider-contract.js";
import type { Environment, StorageService } from "../storage/index.js";
import type {
  DispatchNativeAgentPromptInput,
  PersistedNativeAgentSession,
} from "./service-shared.js";

/**
 * When an agent's prompt carries the project's notes
 * (docs/architecture/backend-operations.md, "Project notes").
 *
 * - A project's coordinator and side agents get them inside the coordinator
 *   context block of the first turn, and again on the next turn after the
 *   notes changed, the provider session was replaced or its context was
 *   rewritten. Turns in between carry nothing.
 * - An agent tab in an environment gets them once per conversation, beside
 *   its first prompt.
 *
 * What an agent was given is journaled with the session in the write that
 * makes its turn dispatched, so a turn that never left does not count.
 */

/**
 * A provider that cannot say whether its context was compacted (Grok) is
 * given the notes again after this many turns.
 */
export const NOTES_REFRESH_TURNS = 20;

export interface ProjectNotesPlan {
  /** The prompt with the notes in it; absent when this turn carries none. */
  prompt?: string;
  /** What to journal once the turn is dispatched. */
  delivery?: ProjectNotesDelivery;
}

type NotesStorage = { kanban: Pick<StorageService["kanban"], "getProjectNotes"> };

async function contextGeneration(
  provider: Pick<NativeAgentRuntimeProvider, "contextGeneration">,
  sessionId: string,
): Promise<string | undefined> {
  return provider.contextGeneration?.(sessionId).catch(() => undefined);
}

async function planForCoordinator(
  storage: NotesStorage,
  projectId: string,
  provider: Pick<NativeAgentRuntimeProvider, "contextGeneration">,
  session: Pick<PersistedNativeAgentSession, "providerSessionId" | "projectNotes">,
  prompt: string,
): Promise<ProjectNotesPlan> {
  const end = prompt.indexOf(COORDINATOR_CONTEXT_CLOSE_TAG);
  if (end < 0) return {};
  const notes = await storage.kanban.getProjectNotes(projectId);
  const revision = notes.revision ?? 0;
  const { providerSessionId } = session;
  const held =
    session.projectNotes?.providerSessionId === providerSessionId
      ? session.projectNotes
      : undefined;
  const insert = (section: string) =>
    `${prompt.slice(0, end).trimEnd()}\n\n${section}\n${prompt.slice(end)}`;

  if (!hasProjectNotes(notes.content)) {
    if (!held || held.revision === revision) return {};
    return {
      prompt: insert(
        `The user removed the project notes (revision ${revision}). The ones you were given no longer apply.`,
      ),
      delivery: { providerSessionId, revision },
    };
  }

  // Read before the send, so a compaction during this turn moves past it.
  const generation = await contextGeneration(provider, providerSessionId);
  if (held?.revision === revision && held.contextGeneration === generation) {
    if (generation !== undefined) return {};
    const turns = (held.turns ?? 0) + 1;
    if (turns < NOTES_REFRESH_TURNS) return { delivery: { ...held, turns } };
  }
  return {
    prompt: insert(projectNotesPromptSection({ content: notes.content, revision })),
    delivery: {
      providerSessionId,
      revision,
      ...(generation === undefined ? {} : { contextGeneration: generation }),
    },
  };
}

/** Whether nothing was ever sent in this session, a turn of unknown outcome included. */
function neverPrompted(session: PersistedNativeAgentSession): boolean {
  return (
    !session.dispatchedRequestIds?.length &&
    !session.lastDispatchedTurn &&
    !session.turnOutcomes?.length
  );
}

async function planForWorker(
  storage: NotesStorage,
  projectId: string,
  session: PersistedNativeAgentSession,
  prompt: string,
  options: { command: boolean; goalCarrier: boolean },
): Promise<ProjectNotesPlan> {
  const { projectNotes: held, providerSessionId } = session;
  const due = held
    ? held.owed || held.providerSessionId !== providerSessionId
    : neverPrompted(session);
  if (!due) return {};
  const notes = await storage.kanban.getProjectNotes(projectId);
  const revision = notes.revision ?? 0;
  if (!hasProjectNotes(notes.content)) return {};
  // A provider command parses its whole prompt; the next ordinary one has room.
  if (options.command) return { delivery: { providerSessionId, revision, owed: true } };
  const frame = wrapSystemInstructions(
    projectNotesPromptSection({ content: notes.content, revision }),
  );
  return {
    // A goal's carrier must stay the end of its prompt.
    prompt: options.goalCarrier ? `${frame}\n\n${prompt}` : `${prompt}\n\n${frame}`.trimStart(),
    delivery: { providerSessionId, revision },
  };
}

/** Decides, just before a turn is journaled and sent, whether it carries the notes. */
export async function planProjectNotes(
  storage: NotesStorage,
  turn: {
    input: DispatchNativeAgentPromptInput;
    session: PersistedNativeAgentSession;
    provider: Pick<NativeAgentRuntimeProvider, "contextGeneration">;
    environment: Pick<Environment, "projectId"> | null | undefined;
    /** The turn runs a provider command rather than a prompt. */
    command: boolean;
    goalCarrier: boolean;
  },
): Promise<ProjectNotesPlan> {
  const { input, session, environment } = turn;
  // A prompt sent again after a sign-in still carries what it carried.
  if (input.signInResendOf) return {};
  if (input.owner?.kind === "coordinator") {
    if (input.owner.projectId === ORKESTRATOR_WORKSPACE_ID || turn.command) return {};
    return planForCoordinator(storage, input.owner.projectId, turn.provider, session, input.prompt);
  }
  // Agent tabs only: a pipeline's workers and reviewers quote the notes in
  // their own prompts, and a subork answers one question for its parent.
  if (
    !environment ||
    session.origin !== "interactive-native" ||
    !session.logicalSessionKey.startsWith(`env-${session.environmentId}:`)
  ) {
    return {};
  }
  return planForWorker(storage, environment.projectId, session, input.prompt, turn);
}
