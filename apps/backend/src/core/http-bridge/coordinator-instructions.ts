/**
 * Which provider sessions hold the coordinator rules in their system prompt
 * (network-bytes 3007).
 *
 * The backend sends the fixed rules beside every coordinator prompt; a bridge
 * that appends them to the system prompt answers the accepted prompt with
 * `coordinatorInstructions: "system"`. Only that answer counts. A bridge that
 * predates the field, a duplicate answer or an unreadable body clears the
 * record, and so does a prompt without rules. In memory only: a new provider
 * (a restarted backend or bridge) holds nothing, so its first turn carries
 * the rules in the message again.
 *
 * A confirmation is tied to the context generation the bridge reported just
 * before that prompt left (`/activity`'s `contextGeneration`, network-bytes
 * 2032). A compaction, rewind or conversation reset moves the generation, so
 * the first turn after one carries the rules in its message again, as the
 * ticket's resend rule asks. A session whose bridge reports no generation is
 * never held: without a compaction signal the turn keeps the whole block.
 */
import { createHash } from "node:crypto";
import { asRecord } from "../agent-provider-runtime.js";
import { boundedJson } from "./transport.js";

/** Content-free identity of a coordinator rules text. */
export function coordinatorInstructionsDigest(instructions: string): string {
  return createHash("sha256").update(instructions).digest("hex");
}

/** Reads a session's current context generation; undefined when unknown. */
export type ContextGenerationReader = (sessionId: string) => Promise<string | undefined>;

export class CoordinatorInstructionsRecord {
  private readonly held = new Map<string, { digest: string; generation: string }>();

  constructor(private readonly readGeneration: ContextGenerationReader) {}

  /**
   * Whether `sessionId`'s last accepted prompt put exactly `instructions` in
   * its system prompt, and the session's context has not been rewritten since.
   * Reads the generation only when the digest matches; a failed read is "no".
   */
  async holds(sessionId: string, instructions: string): Promise<boolean> {
    const held = this.held.get(sessionId);
    if (held?.digest !== coordinatorInstructionsDigest(instructions)) return false;
    const generation = await this.readGeneration(sessionId).catch(() => undefined);
    return generation !== undefined && generation === held.generation;
  }

  /**
   * The generation to tie a confirmation to, read before the prompt leaves so
   * a compaction during that turn moves past it. Only for prompts with rules.
   */
  async generationBeforeSend(
    sessionId: string,
    instructions: string | undefined,
  ): Promise<string | undefined> {
    if (!instructions) return undefined;
    return this.readGeneration(sessionId).catch(() => undefined);
  }

  /** Record what an accepted prompt's answer says about its rules. */
  async note(
    sessionId: string,
    instructions: string | undefined,
    response: Response,
    generation: string | undefined,
  ): Promise<void> {
    if (!instructions) {
      this.held.delete(sessionId);
      return;
    }
    const body = asRecord(await boundedJson(response, "prompt answer").catch(() => null));
    if (body?.coordinatorInstructions === "system" && generation !== undefined) {
      this.held.set(sessionId, { digest: coordinatorInstructionsDigest(instructions), generation });
    } else {
      this.held.delete(sessionId);
    }
  }

  forget(sessionId: string): void {
    this.held.delete(sessionId);
  }
}
