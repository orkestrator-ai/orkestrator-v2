/**
 * Notices for conditions that hold or do not: the run is reconnecting, the
 * team's policy refused an MCP server, the SDK closed an orphaned run.
 *
 * `RuntimeHealthRecorder` is a deduplicated log: it cannot retire an entry
 * once the condition behind it clears. These are keyed by the notice's stable
 * `id` instead, so setting one replaces it and clearing one removes it, and
 * both are published beside the recorder's notices on `/status` and
 * `/runtime-health`.
 */
import {
  MAX_RUNTIME_NOTICES,
  MAX_RUNTIME_NOTICE_DETAIL_LENGTH,
  MAX_RUNTIME_NOTICE_MESSAGE_LENGTH,
} from "@orkestrator/protocol/runtime-health";
import type {
  NativeAgentNoticeCode,
  NativeAgentRuntimeNotice,
} from "@orkestrator/protocol/native-agent";
import { stateChanged } from "./state-revision.js";
import type { SessionState } from "./state.js";

/** Notice ids this bridge sets. Stable: the backend keys a notice on them. */
export const CURSOR_RECONNECTING_NOTICE_ID = "cursor-reconnecting";
export const CURSOR_INLINE_MCP_BLOCKED_NOTICE_ID = "cursor-inline-mcp-blocked";
export const CURSOR_ORPHANED_RUN_NOTICE_ID = "cursor-orphaned-run-closed";

/** Keeps the published list inside the shared bound with the recorder's. */
const MAX_CONDITION_NOTICES = 8;

export interface ConditionNoticeInput {
  id: string;
  message: string;
  /** The shared projection code (`noticeCodeTitle` labels it). */
  code?: NativeAgentNoticeCode;
  subject?: string;
  method?: string;
  severity: NonNullable<NativeAgentRuntimeNotice["severity"]>;
  source: NonNullable<NativeAgentRuntimeNotice["source"]>;
  /** Short redacted diagnostic. Never a payload, prompt or file body. */
  detail?: string;
  /** Count the occurrence rather than restating the condition. */
  countOccurrence?: boolean;
}

/** Set (or replace) the notice for one condition. Synchronous; never throws. */
export function setConditionNotice(state: SessionState, input: ConditionNoticeInput): void {
  const notices = (state.conditionNotices ??= new Map());
  const previous = notices.get(input.id);
  const receivedAt = new Date().toISOString();
  const detail = input.detail?.slice(0, MAX_RUNTIME_NOTICE_DETAIL_LENGTH);
  const count = input.countOccurrence ? (previous?.count ?? 0) + 1 : undefined;
  notices.delete(input.id);
  notices.set(input.id, {
    id: input.id,
    message: input.message.slice(0, MAX_RUNTIME_NOTICE_MESSAGE_LENGTH),
    ...(input.code ? { code: input.code } : {}),
    ...(input.subject ? { subject: input.subject.slice(0, 256) } : {}),
    ...(input.method ? { method: input.method } : {}),
    severity: input.severity,
    source: input.source,
    ...(count !== undefined ? { count } : {}),
    occurrences: [
      ...(input.countOccurrence ? (previous?.occurrences ?? []) : []),
      { ...(detail ? { detail } : {}), receivedAt },
    ].slice(-5),
  });
  while (notices.size > MAX_CONDITION_NOTICES) {
    const oldest = notices.keys().next().value;
    if (oldest === undefined) break;
    notices.delete(oldest);
  }
  stateChanged(state);
}

/** The condition no longer holds. A no-op (and no revision move) when it was not set. */
export function clearConditionNotice(state: SessionState, id: string): void {
  if (!state.conditionNotices?.delete(id)) return;
  stateChanged(state);
}

export function conditionNotice(
  state: SessionState,
  id: string,
): NativeAgentRuntimeNotice | undefined {
  return state.conditionNotices?.get(id);
}

/** Everything `/status` and `/runtime-health` report, bounded like the recorder alone. */
export function listRuntimeNotices(state: SessionState): NativeAgentRuntimeNotice[] {
  const conditions = [...(state.conditionNotices?.values() ?? [])];
  const logged = state.health.listNotices();
  return [...logged.slice(-(MAX_RUNTIME_NOTICES - conditions.length)), ...conditions];
}

/** `RuntimeHealthRecorder.snapshot()` with the condition notices included. */
export function runtimeHealthSnapshot(
  state: SessionState,
): ReturnType<SessionState["health"]["snapshot"]> {
  return { ...state.health.snapshot(), notices: listRuntimeNotices(state) };
}
