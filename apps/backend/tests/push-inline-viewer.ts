/**
 * The transcript side of an acceptance viewer that takes deltas in its push
 * frames (docs/architecture/push-events.md, design D4). It holds a real view,
 * applies read answers and frame deltas with the shared protocol code, and
 * decides between them with the renderer's own controller, loaded at run time
 * as `push-acceptance-fixture.ts` loads the read policy.
 */
import path from "node:path";
import {
  applyNativeAgentTranscriptDelta,
  type NativeAgentTranscriptUpdate,
  type NativeAgentTranscriptView,
} from "@orkestrator/protocol/native-agent";
import {
  expandNativeAgentLeanTranscriptPart,
  expandPushedTranscriptDelta,
  type NativeAgentLeanTranscriptPart,
} from "@orkestrator/protocol/native-agent-lean-update";
import type { PushKeyChange } from "@orkestrator/protocol/push-client";
import type { PushInlineLink } from "@orkestrator/protocol/push-events";
import type { ManualClock } from "@orkestrator/protocol/testing/manual-clock";

/** `NativeInlineTranscript` (apps/web/src/hooks/native-inline-transcript.ts). */
export interface InlineController {
  accept(change: PushKeyChange): boolean;
  readStarted(): void;
  readSettled(): void;
  reset(): void;
}
interface InlineHost {
  heldToken(): string | undefined;
  busy(): boolean;
  apply(baseToken: string, link: PushInlineLink): boolean;
  read(): void;
  applied(elapsedMs: number): void;
  discarded(): void;
}
type InlineControllerClass = new (
  host: InlineHost,
  timers: {
    now(): number;
    set(run: () => void, ms: number): unknown;
    clear(handle: unknown): void;
  },
) => InlineController;

let controllerClass: InlineControllerClass | null = null;
export async function loadInlineController(): Promise<InlineControllerClass> {
  if (controllerClass) return controllerClass;
  const modulePath = path.join(import.meta.dir, "../../web/src/hooks/native-inline-transcript.ts");
  const loaded = (await import(modulePath)) as { NativeInlineTranscript: InlineControllerClass };
  controllerClass = loaded.NativeInlineTranscript;
  return controllerClass;
}

interface Message {
  id: string;
  content?: string;
}

export interface InlineTranscriptEvents {
  busy(): boolean;
  read(): void;
  /** Frame text is on screen. */
  applied(): void;
  discarded(): void;
}

export class InlineTranscriptHolder {
  view: NativeAgentTranscriptView<Message> | null = null;
  token: string | undefined;
  /** Views in which a row's text was shorter than, or not an extension of, what was shown. */
  reverted = 0;
  readonly controller: InlineController;

  constructor(
    Controller: InlineControllerClass,
    clock: ManualClock,
    events: InlineTranscriptEvents,
  ) {
    this.controller = new Controller(
      {
        heldToken: () => (this.view ? this.token : undefined),
        busy: () => events.busy(),
        apply: (baseToken, link) => {
          const update = this.view && expandPushedTranscriptDelta(this.view, baseToken, link);
          return update !== null && this.applyDelta(update);
        },
        read: () => events.read(),
        applied: () => events.applied(),
        discarded: () => events.discarded(),
      },
      {
        now: () => clock.now(),
        set: (run, ms) => clock.setTimeout(run, ms),
        clear: (handle) => clock.clearTimeout(handle),
      },
    );
  }

  /** A read's transcript part, asked for with `requested` as the held token. */
  applyRead(part: NativeAgentLeanTranscriptPart<Message>, requested: string | undefined): void {
    const update = expandNativeAgentLeanTranscriptPart(part, {
      transcriptToken: requested ?? "",
      transcriptView: this.view,
      stateToken: "",
      stateIdentity: undefined,
    });
    if (!update || update.status === "pending") throw new Error("unexpected transcript answer");
    if (update.status === "snapshot") this.show(update.value, update.token);
    else if (update.status === "delta" && !this.applyDelta(update))
      throw new Error("a read's delta did not apply to the view it was asked for");
  }

  private applyDelta(
    update: Extract<NativeAgentTranscriptUpdate<Message>, { status: "delta" }>,
  ): boolean {
    if (!this.view || update.baseToken !== this.token) return false;
    const next = applyNativeAgentTranscriptDelta(this.view, update.delta);
    if (!next) return false;
    this.show(next, update.token);
    return true;
  }

  private show(view: NativeAgentTranscriptView<Message>, token: string): void {
    const shown = new Map(this.view?.messages.map((row) => [row.id, row.content ?? ""]));
    for (const row of view.messages)
      if (!(row.content ?? "").startsWith(shown.get(row.id) ?? "")) this.reverted += 1;
    this.view = view;
    this.token = token;
  }
}
