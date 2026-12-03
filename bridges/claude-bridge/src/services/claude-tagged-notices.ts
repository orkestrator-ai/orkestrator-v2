/**
 * Runtime notices for the CLI's tagged `system/informational` lines.
 *
 * Claude Code 2.1.335 tags two configuration conditions on an
 * `SDKInformationalMessage` (`tag`): `settings_not_in_effect` (settings did
 * not load or were skipped, hooks, permission rules and sandbox settings
 * among them) and `managed_hooks_not_loaded` (the organization's managed
 * hooks are not running). Each is one standing condition, so it is one
 * runtime notice with a stable `id`, whatever its wording, rather than a new
 * entry per message: `RuntimeHealthRecorder` keys notices by message and
 * carries no `id`, so these live in `session.taggedNotices` and
 * `sessionRuntimeHealthBody` serves both.
 *
 * The transcript row the line also produces is unchanged: the rollout keeps
 * the line, so a reload shows the same row.
 */
import type { ClaudeTaggedRuntimeNotice, SessionState } from "../types/index.js";

/** The informational tags that become runtime notices, and their fallback wording. */
export const CLAUDE_TAGGED_NOTICE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  settings_not_in_effect: "Some Claude settings did not load, so they are not in effect",
  managed_hooks_not_loaded: "Your organization's Claude hooks did not load",
});

/** The stable notice id for a tag. */
export function claudeTaggedNoticeId(tag: string): string {
  return `claude/informational/${tag}`;
}

const MAX_TAGGED_NOTICE_MESSAGE_LENGTH = 1_000;
const MAX_TAGGED_NOTICE_OCCURRENCES = 5;

/**
 * Record one tagged line. Answers false for a tag that is not one of
 * `CLAUDE_TAGGED_NOTICE_MESSAGES`, which the caller handles as before.
 */
export function recordClaudeTaggedNotice(
  session: SessionState,
  tag: unknown,
  content: string | undefined,
  receivedAt = new Date().toISOString(),
): boolean {
  if (typeof tag !== "string" || !Object.hasOwn(CLAUDE_TAGGED_NOTICE_MESSAGES, tag)) return false;
  const id = claudeTaggedNoticeId(tag);
  const notices = (session.taggedNotices ??= new Map());
  const previous = notices.get(id);
  const message = (content ?? CLAUDE_TAGGED_NOTICE_MESSAGES[tag]!).slice(
    0,
    MAX_TAGGED_NOTICE_MESSAGE_LENGTH,
  );
  const notice: ClaudeTaggedRuntimeNotice = {
    id,
    message,
    method: "system/informational",
    subject: tag,
    code: "config-not-applied",
    count: (previous?.count ?? 0) + 1,
    severity: "warning",
    source: "provider",
    occurrences: [...(previous?.occurrences ?? []), { receivedAt }].slice(
      -MAX_TAGGED_NOTICE_OCCURRENCES,
    ),
  };
  notices.set(id, notice);
  return true;
}

/** The session's tagged notices, oldest first, as plain copies. */
export function claudeTaggedNotices(session: SessionState): ClaudeTaggedRuntimeNotice[] {
  return [...(session.taggedNotices?.values() ?? [])].map((notice) => ({
    ...notice,
    occurrences: notice.occurrences.map((occurrence) => ({ ...occurrence })),
  }));
}
