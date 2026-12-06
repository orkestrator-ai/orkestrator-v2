// Session Manager Service
// Handles session state and interacts with Claude Agent SDK

import type { SessionState } from "../types/index.js";
import { assertExecutionPolicyNotWidened } from "@orkestrator/protocol/execution-policy-narrowing";
import {
  readSessionPreferences,
  sessionPreferencesUnavailable,
  type SessionPreferences,
} from "./session-preferences.js";

import * as core from "./session-manager-core.js";
import { createSession, sessionIdForClientKey, sessions } from "./session-manager-core.js";
import { ensurePersistedSession } from "./session-manager-persistence.js";
/**
 * Idempotent create used by the HTTP route.
 *
 * A bridge restart empties the in-memory registry but leaves the SDK rollout
 * and its preferences on disk. Point-read that durable identity before
 * creating a blank state so the next prompt resumes the existing conversation.
 */
export async function createOrRecoverSession(
  title?: string,
  clientSessionKey?: string,
  policy?: import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy,
): Promise<SessionState> {
  const stableId = sessionIdForClientKey(clientSessionKey);
  let journal: Partial<SessionState> = {};
  if (stableId) {
    const existing = sessions.get(stableId) ?? (await ensurePersistedSession(stableId));
    if (existing) {
      // Narrow-only (H4): the same rule as `/config`. A session loaded from disk
      // has no policy yet and takes this one. No policy in the request leaves a
      // live one alone: clearing it would put the session on the host default.
      if (policy) {
        assertExecutionPolicyNotWidened(existing.executionPolicy, policy);
        existing.executionPolicy = policy;
      }
      return existing;
    }
    journal = await stableIdDispatchJournal(stableId);
  }
  const resident = stableId ? sessions.get(stableId) : undefined;
  const created = createSession(title, clientSessionKey);
  // Only a state this call created takes the journal read above; one a
  // concurrent request registered meanwhile already has its own.
  if (!resident) Object.assign(created, journal);
  created.executionPolicy = policy;
  return created;
}

/**
 * The prompt journal a client-key id may already have with no SDK rollout to
 * recover (a claim written before its turn reached the CLI). Its ids are
 * restored, so they are refused as lost rather than run again, and the
 * session is complete only with no file at all or one that says so.
 */
async function stableIdDispatchJournal(stableId: string): Promise<Partial<SessionState>> {
  const sdkSessionId = core.sdkSessionIdFromBridgeId(stableId);
  if (!sdkSessionId) return {};
  let preferences: SessionPreferences | undefined;
  try {
    preferences = await readSessionPreferences(sdkSessionId);
  } catch {
    return {};
  }
  if (!preferences) return { dispatchJournalComplete: true };
  if (sessionPreferencesUnavailable(preferences)) return { dispatchJournalUnavailable: true };
  return {
    ...(preferences.dispatchedRequestIds?.length
      ? {
          dispatchedRequestIds: new Set(preferences.dispatchedRequestIds),
          restoredDispatchedRequestIds: new Set(preferences.dispatchedRequestIds),
        }
      : {}),
    ...(preferences.dispatchJournalComplete === true ? { dispatchJournalComplete: true } : {}),
  };
}
