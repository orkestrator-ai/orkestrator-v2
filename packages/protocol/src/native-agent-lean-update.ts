/**
 * The lean live-update form (network-bytes 2006 and 2009).
 *
 * A streaming viewer reads `get_native_agent_live_update` several times a
 * second, and most of each whole-form answer repeats what the client already
 * holds: the identity and token on every `unchanged` part, and on every delta
 * the history epoch, cursor, title, window and provider revision of the view
 * it applies to, plus the whole list of live ids whenever one row joins.
 *
 * A client that holds the view for both tokens it sends asks for
 * `leanVersion: NATIVE_AGENT_LEAN_UPDATE_VERSION`. The backend then answers:
 *
 * - `unchanged` as `{ viewVersion, status, lean }`: the token is the one the
 *   request sent and the identity is the held view's, because the token
 *   already covers identity, epoch and revision.
 * - a delta as `{ viewVersion, status, lean, token, delta }`, applying to the
 *   view of the token the request sent. The lean delta leaves out every field
 *   equal to that base and every empty list; the two fields whose omission
 *   was authoritative in the whole form (`historyCursor` and
 *   `historyReconciliationToken`) say "cleared" with an explicit `null`. The
 *   live id list becomes a splice (ids dropped from the head, ids appended at
 *   the tail, checked against the base length) whenever it is one.
 * - a message whose `content` is exactly its text parts joined (an upsert, or
 *   a patch's result) carries `contentFromParts: 1` instead of the text a
 *   second time (network-bytes 2008). The check runs on the exact message at
 *   send time, so a bridge that builds `content` another way keeps sending it.
 * - a session-state snapshot whose base the backend still holds as
 *   `{ viewVersion, status: "delta", lean, token, set, unset }`: the top-level
 *   fields that changed and those that went away (network-bytes 2010). The
 *   client rebuilds the snapshot from the state view it holds; a remount holds
 *   none and so still reads state whole.
 *
 * Everything else (snapshots, `missing`, `unavailable`, `pending`) is answered
 * as before. A backend that does not know the version ignores the argument
 * and answers the whole form, which the client still reads. The client
 * expands a lean part against the view it holds before applying it, and an
 * expansion that does not line up (no held view, a base length that differs)
 * is refused like any delta whose base does not match: a snapshot is read.
 */

import {
  isNativeAgentLiveUpdate,
  isNativeAgentSessionStateUpdate,
  isNativeAgentTranscriptDelta,
  isNativeAgentTranscriptUpdate,
  NATIVE_AGENT_LIVE_UPDATE_VERSION,
  NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
  type NativeAgentLiveUpdate,
  type NativeAgentMessageWindow,
  type NativeAgentPendingUpdate,
  type NativeAgentSessionStateUpdate,
  type NativeAgentSessionStateView,
  type NativeAgentTranscriptDelta,
  type NativeAgentTranscriptFreshness,
  type NativeAgentTranscriptUpdate,
  type NativeAgentTranscriptView,
  type NativeAgentViewIdentity,
} from "./native-agent.js";
import {
  applyNativeAgentMessagePatch,
  type NativeAgentMessagePatch,
} from "./native-agent-transcript-patch.js";

export const NATIVE_AGENT_LEAN_UPDATE_VERSION = 1 as const;

/** The live ids after a delta: the base's, less `drop` from the head, plus `append`. */
export interface NativeAgentLiveIdSplice {
  baseLength: number;
  drop: number;
  append: string[];
}

/** A transcript delta with every field equal to its base left out. */
/**
 * A message patch in the lean form: `contentFromParts: 1` in place of a
 * `content` that is the result's joined text parts (2008), and no `fields`
 * when they equal the held message's own.
 */
export type NativeAgentLeanMessagePatch = Omit<NativeAgentMessagePatch, "content" | "fields"> & {
  fields?: NativeAgentMessagePatch["fields"];
} & (
    | { content: NativeAgentMessagePatch["content"]; contentFromParts?: undefined }
    | { content?: undefined; contentFromParts: 1 }
  );

/** A message's fields other than `id`, `parts` and `content`, as a patch carries them. */
function messageFields(message: unknown): Record<string, unknown> | undefined {
  if (!message || typeof message !== "object") return undefined;
  const {
    id: _id,
    parts: _parts,
    content: _content,
    ...fields
  } = message as Record<string, unknown>;
  return fields;
}

export interface NativeAgentLeanTranscriptDelta<TMessage = unknown> {
  /** A message may carry `contentFromParts: 1` in place of `content` (2008). */
  messageUpserts?: TMessage[];
  messagePatches?: NativeAgentLeanMessagePatch[];
  /** The whole list, when the change is not a splice. */
  liveMessageIds?: string[];
  liveMessageSplice?: NativeAgentLiveIdSplice;
  deletedMessageIds?: string[];
  freshness?: NativeAgentTranscriptFreshness;
  historyEpoch?: string;
  historyComplete?: boolean;
  /** Absent: the base's. `null`: cleared. */
  historyCursor?: string | null;
  title?: string;
  messageWindow?: NativeAgentMessageWindow;
  providerRevision?: number;
  /** As in the whole form: absent clears transient notes. */
  revisedMessages?: TMessage[];
  /** Absent: the base's. `null`: cleared. */
  historyReconciliationToken?: string | null;
}

export interface NativeAgentLeanUnchanged {
  viewVersion: typeof NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION;
  status: "unchanged";
  lean: typeof NATIVE_AGENT_LEAN_UPDATE_VERSION;
}

export interface NativeAgentLeanTranscriptDeltaUpdate<TMessage = unknown> {
  viewVersion: typeof NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION;
  status: "delta";
  lean: typeof NATIVE_AGENT_LEAN_UPDATE_VERSION;
  token: string;
  delta: NativeAgentLeanTranscriptDelta<TMessage>;
}

export type NativeAgentLeanTranscriptPart<TMessage = unknown> =
  | NativeAgentTranscriptUpdate<TMessage>
  | NativeAgentLeanUnchanged
  | NativeAgentLeanTranscriptDeltaUpdate<TMessage>
  | NativeAgentPendingUpdate;

/** A session-state change by top-level field, against the view of the sent token. */
export interface NativeAgentLeanStateDeltaUpdate {
  viewVersion: typeof NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION;
  status: "delta";
  lean: typeof NATIVE_AGENT_LEAN_UPDATE_VERSION;
  token: string;
  set: Partial<NativeAgentSessionStateView>;
  unset?: string[];
}

export type NativeAgentLeanStatePart =
  | NativeAgentSessionStateUpdate
  | NativeAgentLeanUnchanged
  | NativeAgentLeanStateDeltaUpdate
  | NativeAgentPendingUpdate;

/** Fields a state delta may name; the view has about twenty. */
const MAX_STATE_DELTA_FIELDS = 64;

/** A live update that may carry lean parts; the whole form is one of its cases. */
export interface NativeAgentLeanLiveUpdate<TMessage = unknown> {
  viewVersion: typeof NATIVE_AGENT_LIVE_UPDATE_VERSION;
  transcript: NativeAgentLeanTranscriptPart<TMessage>;
  state: NativeAgentLeanStatePart;
}

const LEAN_UNCHANGED: NativeAgentLeanUnchanged = {
  viewVersion: NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
  status: "unchanged",
  lean: NATIVE_AGENT_LEAN_UPDATE_VERSION,
};

function messageIds(messages: readonly unknown[]): string[] {
  return messages.map((message) => (message as { id: string }).id);
}

/**
 * The splice taking `base` to `next`, or `null` when `next` is not the base
 * less a head with ids appended (a reorder, or a removal in the middle).
 */
export function nativeAgentLiveIdSplice(
  base: readonly string[],
  next: readonly string[],
): NativeAgentLiveIdSplice | null {
  const start = next.length === 0 ? -1 : base.indexOf(next[0]!);
  const drop = start < 0 ? base.length : start;
  const kept = base.length - drop;
  if (kept > next.length) return null;
  for (let index = 0; index < kept; index += 1) {
    if (base[drop + index] !== next[index]) return null;
  }
  return { baseLength: base.length, drop, append: next.slice(kept) };
}

function applyLiveIdSplice(
  base: readonly string[],
  splice: NativeAgentLiveIdSplice,
): string[] | null {
  if (splice.baseLength !== base.length || splice.drop > base.length) return null;
  return [...base.slice(splice.drop), ...splice.append];
}

/** A message's text parts joined, or `undefined` when it has no part list. */
function joinedTextParts(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const parts = (message as { parts?: unknown }).parts;
  if (!Array.isArray(parts)) return undefined;
  let text = "";
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const { type, content } = part as { type?: unknown; content?: unknown };
    if (type === "text" && typeof content === "string") text += content;
  }
  return text;
}

/** Whether `content` can be left for the client to derive (2008). */
function contentDerivable(message: unknown): boolean {
  const content = (message as { content?: unknown } | null)?.content;
  return typeof content === "string" && content.length > 0 && joinedTextParts(message) === content;
}

function withoutContent<TMessage>(message: TMessage): TMessage {
  const { content: _content, ...rest } = message as Record<string, unknown>;
  return { ...rest, contentFromParts: 1 } as TMessage;
}

/** The message a lean upsert stands for, or `null` when it cannot be rebuilt. */
function withDerivedContent<TMessage>(message: TMessage): TMessage | null {
  const record = message as Record<string, unknown> | null;
  if (!record || typeof record !== "object" || record.contentFromParts === undefined) {
    return message;
  }
  if (record.contentFromParts !== 1 || record.content !== undefined) return null;
  const content = joinedTextParts(record);
  if (content === undefined) return null;
  const { contentFromParts: _marker, ...rest } = record;
  return { ...rest, content } as TMessage;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * The lean form of `delta`, whose base is `base` (the view the backend sent
 * under the token the request named).
 */
export function leanNativeAgentTranscriptDelta<TMessage>(
  base: NativeAgentTranscriptView<TMessage>,
  delta: NativeAgentTranscriptDelta<TMessage>,
): NativeAgentLeanTranscriptDelta<TMessage> {
  const lean: NativeAgentLeanTranscriptDelta<TMessage> = {};
  if (delta.messageUpserts.length > 0) {
    lean.messageUpserts = delta.messageUpserts.map((message) =>
      contentDerivable(message) ? withoutContent(message) : message,
    );
  }
  if (delta.messagePatches && delta.messagePatches.length > 0) {
    const baseById = new Map(
      base.messages.map((message) => [(message as { id?: unknown }).id, message] as const),
    );
    lean.messagePatches = delta.messagePatches.map((patch): NativeAgentLeanMessagePatch => {
      const previous = baseById.get(patch.id);
      if (previous === undefined) return patch;
      const next = applyNativeAgentMessagePatch(previous, patch);
      const { content, fields, ...rest } = patch;
      return {
        ...rest,
        ...(sameJson(fields, messageFields(previous)) ? {} : { fields }),
        ...(next && contentDerivable(next) ? { contentFromParts: 1 as const } : { content }),
      };
    });
  }
  if (delta.liveMessageIds) {
    const splice = nativeAgentLiveIdSplice(messageIds(base.messages), delta.liveMessageIds);
    if (splice) lean.liveMessageSplice = splice;
    else lean.liveMessageIds = delta.liveMessageIds;
  }
  if (delta.deletedMessageIds.length > 0) lean.deletedMessageIds = delta.deletedMessageIds;
  if (delta.freshness !== base.freshness) lean.freshness = delta.freshness;
  if (delta.historyEpoch !== base.historyEpoch) lean.historyEpoch = delta.historyEpoch;
  if (delta.historyComplete !== base.historyComplete) {
    lean.historyComplete = delta.historyComplete;
  }
  if (delta.historyCursor !== base.historyCursor) lean.historyCursor = delta.historyCursor ?? null;
  if (delta.title !== undefined && delta.title !== base.title) lean.title = delta.title;
  if (delta.messageWindow !== undefined && !sameJson(delta.messageWindow, base.messageWindow)) {
    lean.messageWindow = delta.messageWindow;
  }
  if (delta.providerRevision !== undefined && delta.providerRevision !== base.providerRevision) {
    lean.providerRevision = delta.providerRevision;
  }
  if (delta.revisedMessages !== undefined) lean.revisedMessages = delta.revisedMessages;
  if (delta.historyReconciliationToken !== base.historyReconciliationToken) {
    lean.historyReconciliationToken = delta.historyReconciliationToken ?? null;
  }
  return lean;
}

/**
 * The whole delta a lean one stands for, against the view the client holds,
 * or `null` when it does not line up with that view.
 */
export function expandNativeAgentLeanTranscriptDelta<TMessage>(
  base: NativeAgentTranscriptView<TMessage>,
  lean: NativeAgentLeanTranscriptDelta<TMessage>,
): NativeAgentTranscriptDelta<TMessage> | null {
  let liveMessageIds = lean.liveMessageIds;
  if (lean.liveMessageSplice) {
    if (liveMessageIds) return null;
    const spliced = applyLiveIdSplice(messageIds(base.messages), lean.liveMessageSplice);
    if (!spliced) return null;
    liveMessageIds = spliced;
  }
  const historyCursor =
    lean.historyCursor === undefined ? base.historyCursor : (lean.historyCursor ?? undefined);
  const historyReconciliationToken =
    lean.historyReconciliationToken === undefined
      ? base.historyReconciliationToken
      : (lean.historyReconciliationToken ?? undefined);
  const messageUpserts: TMessage[] = [];
  for (const message of lean.messageUpserts ?? []) {
    const rebuilt = withDerivedContent(message);
    if (rebuilt === null) return null;
    messageUpserts.push(rebuilt);
  }
  let messagePatches: NativeAgentMessagePatch[] | undefined;
  if (lean.messagePatches) {
    messagePatches = [];
    for (const patch of lean.messagePatches) {
      if (patch.contentFromParts === undefined && patch.fields !== undefined) {
        messagePatches.push(patch as NativeAgentMessagePatch);
        continue;
      }
      const previous = base.messages.find(
        (message) => (message as { id?: unknown }).id === patch.id,
      );
      const fields = patch.fields ?? messageFields(previous);
      if (previous === undefined || fields === undefined) return null;
      const { contentFromParts: _marker, ...rest } = patch;
      if (patch.contentFromParts === undefined) {
        messagePatches.push({ ...rest, fields } as NativeAgentMessagePatch);
        continue;
      }
      // Apply the parts to the held message, then derive the text from them.
      const placeholder = { ...rest, fields, content: { value: "" } } as NativeAgentMessagePatch;
      const next = applyNativeAgentMessagePatch(previous, placeholder);
      const content = next === null ? undefined : joinedTextParts(next);
      if (content === undefined) return null;
      messagePatches.push({ ...placeholder, content: { value: content } });
    }
  }
  return {
    messageUpserts,
    ...(messagePatches ? { messagePatches } : {}),
    ...(liveMessageIds ? { liveMessageIds } : {}),
    deletedMessageIds: lean.deletedMessageIds ?? [],
    freshness: lean.freshness ?? base.freshness,
    historyEpoch: lean.historyEpoch ?? base.historyEpoch,
    historyComplete: lean.historyComplete ?? base.historyComplete,
    ...(historyCursor === undefined ? {} : { historyCursor }),
    ...(lean.title === undefined ? {} : { title: lean.title }),
    ...(lean.messageWindow === undefined ? {} : { messageWindow: lean.messageWindow }),
    ...(lean.providerRevision === undefined ? {} : { providerRevision: lean.providerRevision }),
    ...(lean.revisedMessages === undefined ? {} : { revisedMessages: lean.revisedMessages }),
    ...(historyReconciliationToken === undefined ? {} : { historyReconciliationToken }),
  };
}

/**
 * The top-level fields taking `base` to `next`, or `null` when the identity
 * moved or the change would not be smaller than the snapshot.
 */
export function leanNativeAgentStateDelta(
  base: NativeAgentSessionStateView,
  next: NativeAgentSessionStateView,
): { set: Partial<NativeAgentSessionStateView>; unset?: string[] } | null {
  if (!sameJson(base.identity, next.identity)) return null;
  const set: Record<string, unknown> = {};
  const unset: string[] = [];
  const before = base as unknown as Record<string, unknown>;
  const after = next as unknown as Record<string, unknown>;
  for (const [field, value] of Object.entries(after)) {
    if (value !== undefined && !sameJson(value, before[field])) set[field] = value;
  }
  for (const [field, value] of Object.entries(before)) {
    if (value !== undefined && after[field] === undefined) unset.push(field);
  }
  const delta = unset.length > 0 ? { set, unset } : { set };
  return JSON.stringify(delta).length < JSON.stringify(next).length
    ? (delta as { set: Partial<NativeAgentSessionStateView>; unset?: string[] })
    : null;
}

/**
 * The lean form of a whole-form live update answering a request that sent
 * `transcriptToken` and `stateToken`. `transcriptBase` finds the view a delta
 * applies to; a delta whose base it cannot name stays in the whole form.
 */
export function leanNativeAgentLiveUpdate<TMessage>(
  update: NativeAgentLiveUpdate<TMessage>,
  sent: { transcriptToken?: string; stateToken?: string },
  transcriptBase: (
    delta: NativeAgentTranscriptDelta<TMessage>,
  ) => NativeAgentTranscriptView<TMessage> | undefined,
  /** The view a state snapshot replaced, when it was the request's own. */
  stateBase: (
    snapshot: NativeAgentSessionStateUpdate,
  ) => NativeAgentSessionStateView | undefined = () => undefined,
): NativeAgentLeanLiveUpdate<TMessage> {
  const transcript = update.transcript;
  let leanTranscript: NativeAgentLeanTranscriptPart<TMessage> = transcript;
  if (
    transcript.status === "unchanged" &&
    transcript.freshness === undefined &&
    sent.transcriptToken !== undefined &&
    transcript.token === sent.transcriptToken
  ) {
    leanTranscript = LEAN_UNCHANGED;
  } else if (
    transcript.status === "delta" &&
    sent.transcriptToken !== undefined &&
    transcript.baseToken === sent.transcriptToken
  ) {
    const base = transcriptBase(transcript.delta);
    if (base) {
      leanTranscript = {
        viewVersion: NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
        status: "delta",
        lean: NATIVE_AGENT_LEAN_UPDATE_VERSION,
        token: transcript.token,
        delta: leanNativeAgentTranscriptDelta(base, transcript.delta),
      };
    }
  }
  const state = update.state;
  let leanState: NativeAgentLeanStatePart = state;
  if (
    state.status === "unchanged" &&
    sent.stateToken !== undefined &&
    state.token === sent.stateToken
  ) {
    leanState = LEAN_UNCHANGED;
  } else if (state.status === "snapshot" && sent.stateToken !== undefined) {
    const base = stateBase(state);
    const delta = base ? leanNativeAgentStateDelta(base, state.value) : null;
    if (delta) {
      leanState = {
        viewVersion: NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
        status: "delta",
        lean: NATIVE_AGENT_LEAN_UPDATE_VERSION,
        token: state.token,
        ...delta,
      };
    }
  }
  return { viewVersion: update.viewVersion, transcript: leanTranscript, state: leanState };
}

/** What the client held when it sent a lean request. */
export interface NativeAgentLeanBase<TMessage = unknown> {
  transcriptToken: string;
  /** The held view for `transcriptToken`; `null` when the client holds none. */
  transcriptView: NativeAgentTranscriptView<TMessage> | null;
  stateToken: string;
  /** The identity of the held session state; `undefined` when unknown. */
  stateIdentity: NativeAgentViewIdentity | undefined;
  /** The held state view for `stateToken`, which a state delta applies to. */
  stateView?: NativeAgentSessionStateView | null;
}

/**
 * The transcript part in the whole form. A lean delta that does not line up
 * with the held view comes back with an empty base token, which no held token
 * matches, so the caller refuses it and reads a snapshot as for any delta
 * whose base moved. `null` means the part cannot be answered from what is
 * held (a lean `unchanged` without a held view): read it on its own.
 */
export function expandNativeAgentLeanTranscriptPart<TMessage>(
  part: NativeAgentLeanTranscriptPart<TMessage>,
  base: NativeAgentLeanBase<TMessage>,
): NativeAgentTranscriptUpdate<TMessage> | NativeAgentPendingUpdate | null {
  if (!("lean" in part)) return part;
  const view = base.transcriptView;
  if (part.status === "unchanged") {
    if (!view) return null;
    return {
      viewVersion: NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
      status: "unchanged",
      token: base.transcriptToken,
      identity: view.identity,
    };
  }
  const delta = view ? expandNativeAgentLeanTranscriptDelta(view, part.delta) : null;
  return {
    viewVersion: NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
    status: "delta",
    baseToken: delta ? base.transcriptToken : "",
    token: part.token,
    identity: view?.identity ?? NO_IDENTITY,
    delta: delta ?? EMPTY_DELTA,
  };
}

/** The state part in the whole form, or `null` when it must be read on its own. */
export function expandNativeAgentLeanStatePart(
  part: NativeAgentLeanStatePart,
  base: NativeAgentLeanBase,
): NativeAgentSessionStateUpdate | NativeAgentPendingUpdate | null {
  if (!("lean" in part)) return part;
  if (part.status === "delta") {
    if (!base.stateView) return null;
    const value = { ...base.stateView, ...part.set } as Record<string, unknown>;
    for (const field of part.unset ?? []) delete value[field];
    const snapshot = {
      viewVersion: NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
      status: "snapshot" as const,
      token: part.token,
      value: value as unknown as NativeAgentSessionStateView,
    };
    // A rebuilt view must be one the whole form could have carried.
    return isNativeAgentSessionStateUpdate(snapshot) ? snapshot : null;
  }
  if (!base.stateIdentity) return null;
  return {
    viewVersion: NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
    status: "unchanged",
    token: base.stateToken,
    identity: base.stateIdentity,
  };
}

const NO_IDENTITY: NativeAgentViewIdentity = {
  backendInstanceId: "",
  environmentId: "",
  platform: "claude",
  logicalSessionKey: "",
  providerSessionId: "",
  sourceGeneration: "",
};

const EMPTY_DELTA: NativeAgentTranscriptDelta<never> = {
  messageUpserts: [],
  deletedMessageIds: [],
  freshness: "cached",
  historyEpoch: "",
  historyComplete: false,
};

function isLeanUnchanged(value: Record<string, unknown>): boolean {
  return (
    value.viewVersion === NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION &&
    value.status === "unchanged" &&
    value.lean === NATIVE_AGENT_LEAN_UPDATE_VERSION &&
    value.token === undefined &&
    value.identity === undefined
  );
}

function isLeanStateDelta(value: Record<string, unknown>): boolean {
  const set = value.set;
  const unset = value.unset;
  return (
    value.viewVersion === NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION &&
    value.status === "delta" &&
    value.lean === NATIVE_AGENT_LEAN_UPDATE_VERSION &&
    typeof value.token === "string" &&
    value.token.length > 0 &&
    value.token.length <= 1_024 &&
    !!set &&
    typeof set === "object" &&
    !Array.isArray(set) &&
    Object.keys(set).length <= MAX_STATE_DELTA_FIELDS &&
    !("identity" in set) &&
    (unset === undefined ||
      (Array.isArray(unset) &&
        unset.length <= MAX_STATE_DELTA_FIELDS &&
        unset.every(
          (field) =>
            typeof field === "string" &&
            field.length > 0 &&
            field.length <= 128 &&
            field !== "identity",
        )))
  );
}

function isSplice(value: unknown): value is NativeAgentLiveIdSplice {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(candidate.baseLength) &&
    (candidate.baseLength as number) >= 0 &&
    (candidate.baseLength as number) <= 4_096 &&
    Number.isSafeInteger(candidate.drop) &&
    (candidate.drop as number) >= 0 &&
    (candidate.drop as number) <= (candidate.baseLength as number) &&
    Array.isArray(candidate.append) &&
    candidate.append.length <= 4_096 &&
    candidate.append.every((id) => typeof id === "string" && id.length > 0 && id.length <= 4_096)
  );
}

function isLeanDelta(value: unknown): value is NativeAgentLeanTranscriptDelta {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const lean = value as Record<string, unknown>;
  if (lean.liveMessageSplice !== undefined && !isSplice(lean.liveMessageSplice)) return false;
  if (lean.liveMessageSplice !== undefined && lean.liveMessageIds !== undefined) return false;
  // Placeholders for the fields a lean delta may leave out, so the whole-form
  // validator checks the rest with its own bounds.
  return isNativeAgentTranscriptDelta({
    ...lean,
    messageUpserts: lean.messageUpserts ?? [],
    ...(Array.isArray(lean.messagePatches)
      ? {
          messagePatches: lean.messagePatches.map((patch: unknown) => {
            if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch;
            const record = patch as Record<string, unknown>;
            const derived = record.contentFromParts === 1 && record.content === undefined;
            if (record.contentFromParts !== undefined && !derived) return { invalid: true };
            const { contentFromParts: _marker, ...rest } = record;
            return {
              ...rest,
              ...(record.fields === undefined ? { fields: {} } : {}),
              ...(derived ? { content: { value: "" } } : {}),
            };
          }),
        }
      : {}),
    deletedMessageIds: lean.deletedMessageIds ?? [],
    freshness: lean.freshness ?? "current",
    historyEpoch: lean.historyEpoch ?? "base",
    historyComplete: lean.historyComplete ?? false,
    historyCursor: lean.historyCursor ?? undefined,
    historyReconciliationToken: lean.historyReconciliationToken ?? undefined,
    liveMessageSplice: undefined,
  });
}

/**
 * The whole-form update a delta from a push frame stands for, against the view
 * the client holds under `baseToken`, or `null` when it is malformed or does
 * not line up with that view (the client then reads).
 */
export function expandPushedTranscriptDelta<TMessage>(
  view: NativeAgentTranscriptView<TMessage>,
  baseToken: string,
  link: { token: string; delta: unknown },
): Extract<NativeAgentTranscriptUpdate<TMessage>, { status: "delta" }> | null {
  if (!isLeanDelta(link.delta)) return null;
  const delta = expandNativeAgentLeanTranscriptDelta(
    view,
    link.delta as NativeAgentLeanTranscriptDelta<TMessage>,
  );
  if (!delta) return null;
  return {
    viewVersion: NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
    status: "delta",
    baseToken,
    token: link.token,
    identity: view.identity,
    delta,
  };
}

/**
 * The state view a delta from a push frame leads to from the held one, or
 * `null` when it is malformed or the result is not a view the whole form could
 * have carried (the client then reads).
 */
export function expandPushedStateDelta(
  view: NativeAgentSessionStateView,
  baseToken: string,
  link: { token: string; delta: unknown },
): NativeAgentSessionStateView | null {
  if (!link.delta || typeof link.delta !== "object") return null;
  const { set, unset } = link.delta as { set?: unknown; unset?: unknown };
  const part = {
    viewVersion: NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
    status: "delta",
    lean: NATIVE_AGENT_LEAN_UPDATE_VERSION,
    token: link.token,
    set,
    ...(unset === undefined ? {} : { unset }),
  };
  if (!isLeanStateDelta(part)) return null;
  const update = expandNativeAgentLeanStatePart(part as NativeAgentLeanStateDeltaUpdate, {
    transcriptToken: "",
    transcriptView: null,
    stateToken: baseToken,
    stateIdentity: view.identity,
    stateView: view,
  });
  return update?.status === "snapshot" ? (update.value as NativeAgentSessionStateView) : null;
}

function isLeanTranscriptPart(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.lean === undefined) return false;
  if (isLeanUnchanged(candidate)) return true;
  return (
    candidate.viewVersion === NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION &&
    candidate.status === "delta" &&
    candidate.lean === NATIVE_AGENT_LEAN_UPDATE_VERSION &&
    typeof candidate.token === "string" &&
    candidate.token.length > 0 &&
    candidate.token.length <= 1_024 &&
    isLeanDelta(candidate.delta)
  );
}

/** Whether `value` is a live update in the whole form or with lean parts. */
export function isNativeAgentLeanLiveUpdate(value: unknown): value is NativeAgentLeanLiveUpdate {
  if (isNativeAgentLiveUpdate(value)) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const transcript = candidate.transcript as Record<string, unknown> | undefined;
  const state = candidate.state as Record<string, unknown> | undefined;
  return (
    candidate.viewVersion === NATIVE_AGENT_LIVE_UPDATE_VERSION &&
    (isLeanTranscriptPart(transcript) ||
      isNativeAgentTranscriptUpdate(transcript) ||
      (transcript?.viewVersion === NATIVE_AGENT_LIVE_UPDATE_VERSION &&
        transcript.status === "pending")) &&
    (!!state && typeof state === "object" && !Array.isArray(state)
      ? isLeanUnchanged(state) ||
        isLeanStateDelta(state) ||
        isNativeAgentSessionStateUpdate(state) ||
        (state.viewVersion === NATIVE_AGENT_LIVE_UPDATE_VERSION && state.status === "pending")
      : false)
  );
}
