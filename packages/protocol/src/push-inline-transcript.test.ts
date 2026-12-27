import { describe, expect, test } from "bun:test";
import {
  InlineTranscriptQueue,
  PUSH_INLINE_ALIGN_MS,
  PUSH_INLINE_QUEUE_MAX_CHARS,
  PUSH_INLINE_QUEUE_MAX_LINKS,
} from "./push-inline-transcript";
import type { PushInlineTranscript } from "./push-events";

const link = (token: string, size = 1) => ({ token, delta: { title: "x".repeat(size) } });
/** `chain("a", "b", "c")`: base a, then the views b and c. */
const chain = (base: string, ...tokens: string[]): PushInlineTranscript => ({
  base,
  links: tokens.map((token) => link(token)),
});

function harness() {
  const clock = { now: 0 };
  return { clock, queue: new InlineTranscriptQueue(() => clock.now) };
}
const applied = (step: ReturnType<InlineTranscriptQueue["next"]>) =>
  step.kind === "apply" ? [step.base, ...step.links.map(({ token }) => token)] : step.kind;

describe("InlineTranscriptQueue", () => {
  test("applies a chain to its base, and then only what follows it", () => {
    const { queue } = harness();
    expect(queue.next("a")).toEqual({ kind: "idle" });
    queue.add(chain("a", "b", "c"));
    expect(applied(queue.next("a"))).toEqual(["a", "b", "c"]);
    expect(queue.size).toBe(0);
    queue.add(chain("c", "d"));
    expect(applied(queue.next("c"))).toEqual(["c", "d"]);
  });

  test("a held view in the middle of the chain starts there; the newest one needs nothing", () => {
    const { queue } = harness();
    queue.add(chain("a", "b", "c", "d"));
    expect(applied(queue.next("c"))).toEqual(["c", "d"]);
    queue.add(chain("d", "e"));
    expect(queue.next("e")).toEqual({ kind: "current" });
    // Repeated: the view already has it.
    queue.add(chain("d", "e"));
    expect(queue.next("e")).toEqual({ kind: "current" });
  });

  test("a view the chain does not name is discarded and read", () => {
    const { queue } = harness();
    queue.add(chain("a", "b"));
    expect(queue.next("other")).toEqual({ kind: "read" });
    expect(queue.size).toBe(0);
    queue.add(chain("a", "b"));
    expect(queue.next(undefined)).toEqual({ kind: "read" });
  });

  test("a gap in the chain replaces it, so no link is applied across the gap", () => {
    const { queue } = harness();
    queue.add(chain("a", "b"));
    queue.add(chain("c", "d"));
    expect(queue.next("a")).toEqual({ kind: "read" });
  });

  test("a view that recurs is applied from its newest occurrence", () => {
    const { queue } = harness();
    queue.add(chain("a", "b", "a", "c"));
    expect(applied(queue.next("a"))).toEqual(["a", "c"]);
  });

  test("links pushed during a read continue from the view it leaves", () => {
    const { queue } = harness();
    queue.add(chain("a", "b"));
    queue.readStarted();
    queue.add(chain("b", "c", "d"));
    queue.readSettled("c");
    expect(applied(queue.next("c"))).toEqual(["c", "d"]);
  });

  test("a read that covered every link leaves nothing to do", () => {
    const { queue } = harness();
    queue.add(chain("a", "b"));
    queue.readStarted();
    queue.readSettled("z");
    expect(queue.next("z")).toEqual({ kind: "idle" });
  });

  test("a read that got ahead waits for the frame that names its view, then reads", () => {
    const { clock, queue } = harness();
    queue.readStarted();
    queue.add(chain("a", "b"));
    queue.readSettled("c");
    expect(queue.next("c")).toEqual({ kind: "wait", ms: PUSH_INLINE_ALIGN_MS });
    clock.now = 400;
    queue.add(chain("b", "c", "d"));
    expect(applied(queue.next("c"))).toEqual(["c", "d"]);

    queue.readStarted();
    queue.add(chain("d", "e"));
    queue.readSettled("elsewhere");
    clock.now += PUSH_INLINE_ALIGN_MS;
    expect(queue.next("elsewhere")).toEqual({ kind: "read" });
    // The wait is spent: the next mismatch reads at once.
    queue.add(chain("e", "f"));
    expect(queue.next("elsewhere")).toEqual({ kind: "read" });
  });

  test("a failed read keeps what arrived before it was sent", () => {
    const { queue } = harness();
    queue.add(chain("a", "b"));
    queue.readStarted();
    queue.readSettled("a");
    expect(applied(queue.next("a"))).toEqual(["a", "b"]);
  });

  test("is bounded by links and by size, dropping the oldest", () => {
    const { queue } = harness();
    for (let index = 0; index < PUSH_INLINE_QUEUE_MAX_LINKS + 5; index += 1)
      queue.add({ base: `t${index}`, links: [link(`t${index + 1}`)] });
    expect(queue.size).toBe(PUSH_INLINE_QUEUE_MAX_LINKS);
    expect(queue.next("t0")).toEqual({ kind: "read" });

    const half = PUSH_INLINE_QUEUE_MAX_CHARS / 2;
    queue.add({ base: "a", links: [link("b", half), link("c", half)] });
    expect(queue.size).toBe(1);
    expect(applied(queue.next("b"))).toEqual(["b", "c"]);
  });

  test("an announced view is current for a client that holds it, and read by any other", () => {
    const { queue } = harness();
    queue.announce("b");
    expect(queue.pending).toBe(true);
    expect(queue.next("b")).toEqual({ kind: "current" });
    expect(queue.pending).toBe(false);
    queue.announce("c");
    expect(queue.next("b")).toEqual({ kind: "read" });
    // Deltas that continue from an announced view still apply to it.
    queue.announce("d");
    queue.add(chain("d", "e"));
    expect(applied(queue.next("d"))).toEqual(["d", "e"]);
  });

  test("a read covers what was announced before it, and never waits for a later one", () => {
    const { queue } = harness();
    queue.announce("b");
    queue.readStarted();
    queue.readSettled("c");
    expect(queue.next("c")).toEqual({ kind: "idle" });
    queue.readStarted();
    queue.announce("d");
    queue.readSettled("c");
    expect(queue.next("c")).toEqual({ kind: "read" });
  });

  test("a queue without an alignment time reads a mismatch at once", () => {
    const queue = new InlineTranscriptQueue(() => 0, 0);
    queue.readStarted();
    queue.add(chain("a", "b"));
    queue.readSettled("c");
    expect(queue.next("c")).toEqual({ kind: "read" });
  });
});
