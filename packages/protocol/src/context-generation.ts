/**
 * A content-free token that changes whenever a bridge sees the model's
 * context rewritten: a compaction, a rollback, or a new in-memory session
 * object (a restart, a re-attach, a re-hydration). Equal tokens mean the
 * bridge has seen nothing drop the context in between; anything else,
 * including an absent token, means it may have (network-bytes 2032).
 *
 * The goal loop reads it from the activity answer
 * (`SessionActivityObservation.contextGeneration`) and sends a short goal
 * carrier only while the token is the one it held when it last sent the full
 * carrier. A bridge whose provider gives no reliable compaction signal never
 * reports one, so its goals keep the full carrier on every turn.
 *
 * The nonce is random per session object, so a counter that restarts from
 * zero can never repeat a token an earlier object reported.
 */

/** Characters in a token carried by an activity answer. */
export const MAX_CONTEXT_GENERATION_LENGTH = 128;

export interface ContextGeneration {
  readonly nonce: string;
  rewrites: number;
}

export function newContextGeneration(): ContextGeneration {
  return { nonce: globalThis.crypto.randomUUID(), rewrites: 0 };
}

/** Record that the model's context was rewritten (compacted, rolled back). */
export function noteContextRewritten(generation: ContextGeneration): void {
  generation.rewrites += 1;
}

export function contextGenerationToken(generation: ContextGeneration): string {
  return `${generation.nonce}.${generation.rewrites}`;
}

/**
 * Whether a bridge's token says that its session object saw the context
 * rewritten since it was made. For a reader that sent something before there
 * was a token to compare with (Codex has none until its first turn made the
 * thread). False for a token of any other form.
 */
export function contextRewrittenSinceStart(token: string): boolean {
  return /\.[1-9]\d*$/.test(token);
}

/** Leniently read a reported token: anything malformed is `undefined`. */
export function parseContextGeneration(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_CONTEXT_GENERATION_LENGTH
    ? value
    : undefined;
}
