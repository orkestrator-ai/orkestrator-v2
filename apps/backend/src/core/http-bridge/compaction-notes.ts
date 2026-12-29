/**
 * The project notes a bridge holds for a session's next compaction, and what
 * it says it gave after the last one (`@orkestrator/protocol/compaction-notes`,
 * `/session/:id/project-notes`).
 *
 * A bridge without the route (Grok's, or one older than it) answers 404 or
 * 405, which this connection remembers: its agents get the notes with their
 * next prompt only.
 */
import {
  COMPACTION_NOTES_ACTION,
  parseCompactionNotesGiven,
  type CompactionNotes,
  type CompactionNotesGiven,
} from "@orkestrator/protocol/compaction-notes";
import type { BridgeConnection } from "../agent-provider-contract.js";
import { asRecord } from "../agent-provider-runtime.js";
import { assertOk, boundedJson, bridgeFetch } from "./transport.js";

export class BridgeCompactionNotes {
  private unsupported = false;

  constructor(
    private readonly connection: BridgeConnection,
    private readonly fetchImpl: typeof fetch,
  ) {}

  async hold(sessionId: string, notes: CompactionNotes | null): Promise<void> {
    const response = await this.request(sessionId, {
      method: "POST",
      body: JSON.stringify({ projectNotes: notes }),
    });
    // Drained, so the connection can be used again.
    await response?.arrayBuffer().catch(() => undefined);
  }

  async given(sessionId: string): Promise<CompactionNotesGiven | undefined> {
    const response = await this.request(sessionId, {});
    if (!response) return undefined;
    return parseCompactionNotesGiven(
      asRecord(await boundedJson(response, `${this.connection.agent} project notes read`))?.given,
    );
  }

  private async request(sessionId: string, init: RequestInit): Promise<Response | undefined> {
    if (this.unsupported) return undefined;
    const response = await bridgeFetch(
      this.connection,
      `/session/${encodeURIComponent(sessionId)}/${COMPACTION_NOTES_ACTION}`,
      init,
      this.fetchImpl,
    );
    if (response.status === 404 || response.status === 405) {
      this.unsupported = true;
      await response.arrayBuffer().catch(() => undefined);
      return undefined;
    }
    assertOk(response, `${this.connection.agent} project notes`);
    return response;
  }
}
