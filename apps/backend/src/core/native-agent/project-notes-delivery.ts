import {
  COORDINATOR_CONTEXT_CLOSE_TAG,
  ORKESTRATOR_WORKSPACE_ID,
} from "@orkestrator/protocol/coordinator";
import { contextRewrittenSinceStart } from "@orkestrator/protocol/context-generation";
import {
  hasProjectNotes,
  projectNotesPromptSection,
  projectNotesRemovedPrompt,
  type ProjectNotesDelivery,
} from "@orkestrator/protocol/project-notes";
import { wrapSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
import type { NativeAgentRuntimeProvider } from "../agent-provider-contract.js";
import { readPromptNotes, type ProjectNotesStorage } from "../prompt-project-notes.js";
import type { Environment } from "../storage/index.js";
import type {
  DispatchNativeAgentPromptInput,
  PersistedNativeAgentSession,
} from "./service-shared.js";

/**
 * When an agent's prompt carries the project's notes
 * (docs/architecture/backend-operations.md, "Project notes").
 *
 * A project's coordinator, its side agents and the agent tabs of its
 * environments follow one rule: a prompt carries them when the conversation
 * does not hold the current revision, or when its context was rewritten since
 * they went out. Prompts in between carry nothing. A coordinator gets them
 * inside its context block, an agent tab beside its prompt.
 *
 * After a compaction the provider may have added them already
 * (`compaction-notes.ts`), which counts as holding them.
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
  /**
   * The project whose notes this agent follows, whether or not this turn
   * carries them (`ProviderSendOptions.notesProjectId`).
   */
  projectId?: string;
  /**
   * Puts the notes into the turn's prompt; absent when this turn carries none.
   * A function, because an environment's startup prompt is replaced once its
   * files are staged, after this was decided.
   */
  place?: (prompt: string) => string;
  /** What to journal once the turn is dispatched. */
  delivery?: ProjectNotesDelivery;
}

type NotesProvider = Pick<NativeAgentRuntimeProvider, "contextGeneration" | "compactionNotesGiven">;

/** `undefined`: the provider reports none. `null`: it could not be asked just now. */
async function contextGeneration(
  provider: NotesProvider,
  sessionId: string,
): Promise<string | undefined | null> {
  return provider.contextGeneration?.(sessionId).catch(() => null);
}

/**
 * What to journal for an agent that already holds this revision, or
 * `undefined` when its context was rewritten and it needs the notes again.
 */
function stillHeld(
  held: ProjectNotesDelivery,
  generation: string | undefined | null,
): ProjectNotesPlan | undefined {
  // A failed read says nothing about the context: the next turn asks again.
  if (generation === null) return {};
  if (generation === undefined) {
    // No compaction signal (Grok), or none while no thread is attached (Codex
    // after an idle detach). The generation it had stays: the next one shows
    // whether the context was replaced.
    const turns = (held.turns ?? 0) + 1;
    return turns < NOTES_REFRESH_TURNS ? { delivery: { ...held, turns } } : undefined;
  }
  if (held.contextGeneration !== undefined && held.contextGeneration !== generation) {
    return undefined;
  }
  // Codex has no generation before its first turn made the thread, and that turn
  // may have been compacted already: what the provider added then decides.
  if (held.contextGeneration === undefined && contextRewrittenSinceStart(generation)) {
    return undefined;
  }
  if (held.contextGeneration === generation && !held.turns) return {};
  // The first generation reported since the notes went out is what later ones
  // are compared with.
  const { turns: _turns, ...rest } = held;
  return { delivery: { ...rest, contextGeneration: generation } };
}

/** The one rule. `place` puts a section into the turn's prompt. */
async function planForSession(
  storage: ProjectNotesStorage,
  projectId: string,
  provider: NotesProvider,
  session: Pick<PersistedNativeAgentSession, "providerSessionId" | "projectNotes">,
  place: (section: string) => (prompt: string) => string,
): Promise<ProjectNotesPlan> {
  const notes = await readPromptNotes(storage, projectId);
  // Nothing is said or journaled, so the next prompt decides afresh.
  if (!notes) return {};
  const revision = notes.revision ?? 0;
  const { providerSessionId } = session;
  const journaled = session.projectNotes;
  const held =
    journaled?.providerSessionId === providerSessionId && !journaled.owed ? journaled : undefined;
  // What the provider added by itself after a compaction. Unknown is nothing.
  const readGiven = async () =>
    provider.compactionNotesGiven?.(providerSessionId).catch(() => undefined);

  if (!hasProjectNotes(notes.content)) {
    if (held?.revision === revision) return {};
    // Never had any, or was already told.
    if (!held && !(await readGiven())) return {};
    return {
      place: place(projectNotesRemovedPrompt(revision)),
      delivery: { providerSessionId, revision },
    };
  }

  // Read before the send, so a compaction during this turn moves past it.
  const generation = await contextGeneration(provider, providerSessionId);
  const plan = held?.revision === revision ? stillHeld(held, generation) : undefined;
  if (plan) return plan;
  const delivery: ProjectNotesDelivery = {
    providerSessionId,
    revision,
    ...(typeof generation === "string" ? { contextGeneration: generation } : {}),
  };
  if (typeof generation === "string") {
    const given = await readGiven();
    if (given?.revision === revision && given.contextGeneration === generation) {
      return { delivery };
    }
  }
  return {
    place: place(projectNotesPromptSection({ content: notes.content, revision })),
    delivery,
  };
}

/** Inside the coordinator context block. */
export function inCoordinatorContext(section: string): (prompt: string) => string {
  return (prompt) => {
    const at = prompt.indexOf(COORDINATOR_CONTEXT_CLOSE_TAG);
    return `${prompt.slice(0, at).trimEnd()}\n\n${section}\n${prompt.slice(at)}`;
  };
}

/** In a frame the transcript leaves out; a goal's carrier must stay the end of its prompt. */
function besidePrompt(goalCarrier: boolean): (section: string) => (prompt: string) => string {
  return (section) => {
    const frame = wrapSystemInstructions(section);
    return (prompt) =>
      goalCarrier ? `${frame}\n\n${prompt}` : `${prompt}\n\n${frame}`.trimStart();
  };
}

/** The project whose notes this turn's agent follows; undefined for an agent that gets none. */
function followedProject(
  input: DispatchNativeAgentPromptInput,
  session: PersistedNativeAgentSession,
  environment: Pick<Environment, "projectId"> | null | undefined,
): string | undefined {
  if (input.owner?.kind === "coordinator") {
    const { projectId } = input.owner;
    return projectId === ORKESTRATOR_WORKSPACE_ID ? undefined : projectId;
  }
  // Agent tabs only, the Fix tab of a Multi Review among them: a pipeline's
  // workers and reviewers are prompted elsewhere, and a subork answers one
  // question for its parent.
  return environment &&
    session.origin === "interactive-native" &&
    [`env-${session.environmentId}:`, "multi-review:"].some((prefix) =>
      session.logicalSessionKey.startsWith(prefix),
    )
    ? environment.projectId
    : undefined;
}

/** Decides, just before a turn is journaled and sent, whether it carries the notes. */
export async function planProjectNotes(
  storage: ProjectNotesStorage,
  turn: {
    input: DispatchNativeAgentPromptInput;
    session: PersistedNativeAgentSession;
    provider: NotesProvider;
    environment: Pick<Environment, "projectId"> | null | undefined;
    /** The turn runs a provider command rather than a prompt. */
    command: boolean;
    goalCarrier: boolean;
    /** The prompt only tells the agent to go on with a turn that was cut off. */
    recovery?: boolean;
  },
): Promise<ProjectNotesPlan> {
  const { input, session } = turn;
  const projectId = followedProject(input, session, turn.environment);
  if (!projectId) return {};
  // A prompt sent again after a sign-in still carries what it carried, one that
  // continues a cut-off turn is kept to that, and a provider command parses its
  // whole prompt: the next ordinary one has room.
  if (input.signInResendOf || turn.recovery || turn.command) return { projectId };
  const coordinator = input.owner?.kind === "coordinator";
  if (coordinator && !input.prompt.includes(COORDINATOR_CONTEXT_CLOSE_TAG)) return { projectId };
  const plan = await planForSession(
    storage,
    projectId,
    turn.provider,
    session,
    coordinator ? inCoordinatorContext : besidePrompt(turn.goalCarrier),
  );
  return { ...plan, projectId };
}
