import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { installVirtualTimeout, type VirtualTimeout } from "@/test/virtual-timeout";
import type { NativeEvent, UnlistenFn } from "@/lib/native/events";
import type { ResourceChange } from "@orkestrator/protocol/resource-events";
import {
  RESOURCE_MANIFEST_KINDS,
  type ResourceRevisionMap,
  type ScopedResourceRevisionManifest,
} from "@orkestrator/protocol/resource-events";

/**
 * The global setup mocks `@/lib/native/events` for every suite. `startResourceSync`
 * needs to drive that listener, so this file overrides the mock with a
 * controllable one and restores the shared shape afterwards — the
 * snapshot-and-restore pattern from docs/development/testing-guide.md — so
 * later files still see the no-op listener they expect.
 */
import * as realEvents from "@/lib/native/events";

const realEventsSnapshot = { ...realEvents };

type Handler = (event: NativeEvent<unknown>) => void;
type ListenMode = "immediate" | "deferred" | "reject";

let listenCalls: Array<{ event: string; handler: Handler }> = [];
let unlistenCount = 0;
let listenMode: ListenMode = "immediate";
let listenModesByEvent = new Map<string, ListenMode>();
let deferredListens: Array<{ event: string; resolve: () => void }> = [];

const listenMock = mock((event: string, handler: Handler): Promise<UnlistenFn> => {
  listenCalls.push({ event, handler });
  const stop: UnlistenFn = () => {
    unlistenCount += 1;
  };
  const mode = listenModesByEvent.get(event) ?? listenMode;
  if (mode === "reject") return Promise.reject(new Error("no transport"));
  if (mode === "deferred") {
    return new Promise<UnlistenFn>((resolve) => {
      deferredListens.push({ event, resolve: () => resolve(stop) });
    });
  }
  return Promise.resolve(stop);
});

mock.module("@/lib/native/events", () => ({
  listen: listenMock,
  emit: mock(() => Promise.resolve()),
  NATIVE_EVENT_STREAM_CONNECTED_EVENT: "native-event-stream-connected",
}));

afterAll(() => {
  mock.module("@/lib/native/events", () => realEventsSnapshot);
});

const { getWindowScope } = await import("@/lib/node-scope/app-window-scope");
const readPrefetchedCommandResponse = (command: string, args: Record<string, unknown>) =>
  getWindowScope().commandScope().prefetched.read(command, args);
const { createReadCoordinator, getReadCoordinator, resetReadCoordinatorForTests } =
  await import("./read-coordinator");
const {
  RESOURCE_COALESCE_MS,
  dispatchResourceChange,
  onResourceChanged,
  onResourceResync,
  onViewSafetyCheck,
  requestResourceResync,
  requestViewSafetyChecks,
  resetResourceSync,
  startResourceSync,
} = await import("./resource-sync");

const realSetTimeout = globalThis.setTimeout;
const realSleep = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));

/**
 * Lets the work already started finish: the mocked transport and manifest
 * loads resolve in microtasks, and the attach-time resync runs in a real
 * zero-delay task, which a zero-delay turn scheduled after it always follows.
 */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) {
    for (let microtask = 0; microtask < 20; microtask++) await Promise.resolve();
    await realSleep(0);
  }
}

/**
 * The module holds each change for its coalescing window before delivering
 * it. That window runs on a virtual clock (installed per test), so `tick(ms)`
 * lets the started work settle, then lets `ms` of virtual time pass, which
 * delivers exactly what falls due in it without waiting for it.
 */
let coalesceClock: VirtualTimeout | null = null;
async function tick(ms: number): Promise<void> {
  if (!coalesceClock) throw new Error("tick() needs the coalescing clock installed by beforeEach");
  await settle();
  await coalesceClock.elapse(ms, settle);
}
/** Past the module's 50 ms coalescing window. */
const COALESCED = 80;
const originalSetInterval = globalThis.setInterval;
const originalClearInterval = globalThis.clearInterval;

/**
 * Starts the sync and waits for its attach-time resync, which runs in a
 * zero-delay task once both listeners have attached. A fixed `tick(10)` raced
 * that task: when the worker was descheduled between arming the 10 ms timer and
 * running the listen microtasks, the zero-delay task fell due after the tick,
 * so the attach-time resync landed after the test had cleared or begun
 * counting resyncs (case 0781).
 */
async function startAfterAttachResync(): Promise<() => void> {
  let attachResyncRan = false;
  const stopObserving = onResourceResync(() => {
    attachResyncRan = true;
  });
  const stop = startResourceSync();
  try {
    // A zero-delay task: it has run once the started work has settled.
    await settle();
    if (!attachResyncRan) throw new Error("the attach-time resync never ran");
  } finally {
    stopObserving();
  }
  return stop;
}

function change(overrides: Partial<ResourceChange> = {}): ResourceChange {
  return { resource: "environment", id: "env-1", revision: 1, ...overrides };
}

function scopedManifest(
  overrides: Partial<ScopedResourceRevisionManifest> = {},
): ScopedResourceRevisionManifest {
  return {
    generation: "a".repeat(32),
    cursor: 1,
    highWater: 1,
    reset: false,
    resetResources: [],
    changes: [],
    revisions: {},
    hasMore: false,
    ...overrides,
  };
}

/** A generation reset naming every manifest resource, as the backend answers one. */
function fullScopedManifest(revision = "b".repeat(32)): ScopedResourceRevisionManifest {
  return scopedManifest({
    reset: true,
    resetResources: [...RESOURCE_MANIFEST_KINDS],
    revisions: Object.fromEntries(
      RESOURCE_MANIFEST_KINDS.map((kind) => [kind, revision]),
    ) as ResourceRevisionMap,
  });
}

beforeEach(() => {
  coalesceClock = installVirtualTimeout(RESOURCE_COALESCE_MS, {
    label: "resource-sync coalescing",
  });
  globalThis.setInterval = originalSetInterval;
  globalThis.clearInterval = originalClearInterval;
  resetResourceSync();
  listenCalls = [];
  unlistenCount = 0;
  listenMode = "immediate";
  listenModesByEvent = new Map();
  deferredListens = [];
  listenMock.mockClear();
});

afterEach(() => {
  resetResourceSync();
  coalesceClock?.restore();
  coalesceClock = null;
  globalThis.setInterval = originalSetInterval;
  globalThis.clearInterval = originalClearInterval;
});

describe("onResourceChanged", () => {
  test("delivers a change to a subscriber of that kind", async () => {
    const seen: ResourceChange[] = [];
    onResourceChanged("environment", (received) => seen.push(received));

    dispatchResourceChange(change());
    await tick(COALESCED);

    expect(seen).toEqual([change()]);
  });

  test("does not deliver a change of a different kind", async () => {
    const seen: ResourceChange[] = [];
    onResourceChanged("environment", (received) => seen.push(received));

    dispatchResourceChange(change({ resource: "kanban", id: "project-1" }));
    await tick(COALESCED);

    expect(seen).toEqual([]);
  });

  test("delivers to every subscriber of the same kind", async () => {
    let first = 0;
    let second = 0;
    onResourceChanged("environment", () => {
      first += 1;
    });
    onResourceChanged("environment", () => {
      second += 1;
    });

    dispatchResourceChange(change());
    await tick(COALESCED);

    expect(first).toBe(1);
    expect(second).toBe(1);
  });

  test("stops delivering after unsubscribe", async () => {
    let calls = 0;
    const unsubscribe = onResourceChanged("environment", () => {
      calls += 1;
    });
    unsubscribe();

    dispatchResourceChange(change());
    await tick(COALESCED);

    expect(calls).toBe(0);
  });

  test("unsubscribing one handler leaves its siblings attached", async () => {
    let kept = 0;
    const drop = onResourceChanged("environment", () => {
      throw new Error("unreachable");
    });
    onResourceChanged("environment", () => {
      kept += 1;
    });
    drop();

    dispatchResourceChange(change());
    await tick(COALESCED);

    expect(kept).toBe(1);
  });

  test("a handler that unsubscribes itself mid-delivery does not disturb the others", async () => {
    // deliver() iterates a copy for exactly this reason.
    let sibling = 0;
    const unsubscribe = onResourceChanged("environment", () => {
      unsubscribe();
    });
    onResourceChanged("environment", () => {
      sibling += 1;
    });

    dispatchResourceChange(change());
    await tick(COALESCED);

    expect(sibling).toBe(1);
  });

  test("a throwing handler does not stop the remaining handlers", async () => {
    let reached = 0;
    onResourceChanged("environment", () => {
      throw new Error("handler exploded");
    });
    onResourceChanged("environment", () => {
      reached += 1;
    });

    dispatchResourceChange(change());
    await tick(COALESCED);

    expect(reached).toBe(1);
  });
});

describe("dispatchResourceChange coalescing", () => {
  test("pane layouts deliver immediately and trail only repeated revisions", async () => {
    const seen: number[] = [];
    onResourceChanged("pane-layout", (received) => seen.push(received.revision));
    dispatchResourceChange(change({ resource: "pane-layout", revision: 5 }));
    expect(seen).toEqual([5]);
    await tick(COALESCED);
    expect(seen).toEqual([5]);
    dispatchResourceChange(change({ resource: "pane-layout", revision: 6 }));
    expect(seen).toEqual([5, 6]);
    dispatchResourceChange(change({ resource: "pane-layout", revision: 2 }));
    await tick(COALESCED);
    expect(seen).toEqual([5, 6, 6]);
    dispatchResourceChange(change({ resource: "pane-layout", revision: 8 }));
    dispatchResourceChange(change({ resource: "pane-layout", revision: 9 }));
    dispatchResourceChange(change({ resource: "pane-layout", revision: 7 }));
    await tick(COALESCED);
    expect(seen).toEqual([5, 6, 6, 8, 9]);
  });

  test("a record revision survives coalescing only when every change carried one", async () => {
    const seen: Array<number | undefined> = [];
    onResourceChanged("environment", (received) => seen.push(received.recordRevision));

    dispatchResourceChange(change({ revision: 1, recordRevision: 4 }));
    dispatchResourceChange(change({ revision: 2, recordRevision: 5 }));
    await tick(COALESCED);
    // A deletion in between can restart the row's revisions (network-bytes 2013).
    dispatchResourceChange(change({ revision: 3 }));
    dispatchResourceChange(change({ revision: 4, recordRevision: 1 }));
    await tick(COALESCED);
    dispatchResourceChange(change({ revision: 5, recordRevision: 2 }));
    dispatchResourceChange(change({ revision: 6 }));
    await tick(COALESCED);

    expect(seen).toEqual([5, undefined, undefined]);
  });

  test("collapses a burst for one id into a single delivery", async () => {
    const seen: ResourceChange[] = [];
    onResourceChanged("environment", (received) => seen.push(received));

    dispatchResourceChange(change({ revision: 1 }));
    dispatchResourceChange(change({ revision: 2 }));
    dispatchResourceChange(change({ revision: 3 }));
    await tick(COALESCED);

    expect(seen).toHaveLength(1);
  });

  test("keeps the highest revision seen in a burst", async () => {
    const seen: ResourceChange[] = [];
    onResourceChanged("environment", (received) => seen.push(received));

    dispatchResourceChange(change({ revision: 5 }));
    // An out-of-order frame must not drag the delivered ordering backwards.
    dispatchResourceChange(change({ revision: 2 }));
    await tick(COALESCED);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.revision).toBe(5);
  });

  test("a later session change in the window does not hide that discovery moved", async () => {
    const seen: Array<string | undefined> = [];
    onResourceChanged("native-agent-session", (change) => {
      seen.push(change.cause);
    });
    const change = {
      resource: "native-agent-session" as const,
      id: "env-1",
      agent: "claude",
      logicalSessionKey: "env-env-1:tab-1",
    };
    dispatchResourceChange({ ...change, revision: 1, cause: "discovery-renewal" });
    dispatchResourceChange({ ...change, revision: 2, cause: "projection-read" });
    await tick(COALESCED);
    expect(seen).toEqual(["discovery-renewal"]);

    seen.length = 0;
    dispatchResourceChange({ ...change, revision: 3, cause: "projection-read" });
    dispatchResourceChange({ ...change, revision: 4, cause: "record-controls" });
    await tick(COALESCED);
    expect(seen).toEqual(["record-controls"]);
  });

  test("does not coalesce across different ids of the same kind", async () => {
    const seen: string[] = [];
    onResourceChanged("environment", (received) => seen.push(received.id));

    dispatchResourceChange(change({ id: "env-1" }));
    dispatchResourceChange(change({ id: "env-2" }));
    await tick(COALESCED);

    expect(seen.sort()).toEqual(["env-1", "env-2"]);
  });

  test("does not coalesce the same id across different kinds", async () => {
    const seen: string[] = [];
    onResourceChanged("environment", () => seen.push("environment"));
    onResourceChanged("session", () => seen.push("session"));

    dispatchResourceChange({ resource: "environment", id: "shared", revision: 1 });
    dispatchResourceChange({ resource: "session", id: "shared", revision: 1 });
    await tick(COALESCED);

    expect(seen.sort()).toEqual(["environment", "session"]);
  });

  test("delivers again for a change arriving after the window closed", async () => {
    let calls = 0;
    onResourceChanged("environment", () => {
      calls += 1;
    });

    dispatchResourceChange(change({ revision: 1 }));
    await tick(COALESCED);
    dispatchResourceChange(change({ revision: 2 }));
    await tick(COALESCED);

    expect(calls).toBe(2);
  });

  test("dispatching with no subscriber attached is harmless", async () => {
    expect(() => dispatchResourceChange(change())).not.toThrow();
    await tick(COALESCED);
  });
});

describe("resetResourceSync", () => {
  test("drops a queued dispatch before it is delivered", async () => {
    let calls = 0;
    onResourceChanged("environment", () => {
      calls += 1;
    });

    dispatchResourceChange(change());
    resetResourceSync();
    await tick(COALESCED);

    expect(calls).toBe(0);
  });

  test("stops every active transport and remains idempotent", async () => {
    startResourceSync();
    startResourceSync();
    await tick(0);

    resetResourceSync();
    expect(unlistenCount).toBe(4);

    resetResourceSync();
    expect(unlistenCount).toBe(4);
  });
});

describe("onResourceResync", () => {
  test("unsubscribes independently and isolates throwing handlers", () => {
    const removed = mock(() => undefined);
    const reached = mock(() => undefined);
    const unsubscribe = onResourceResync(removed);
    unsubscribe();
    onResourceResync(() => {
      throw new Error("resync exploded");
    });
    onResourceResync(reached);

    expect(() => requestResourceResync()).not.toThrow();
    expect(removed).not.toHaveBeenCalled();
    expect(reached).toHaveBeenCalledTimes(1);
  });
});

describe("startResourceSync", () => {
  test("subscribes to the resource-changed event", async () => {
    startResourceSync();
    await tick(0);

    expect(listenCalls.map((call) => call.event)).toEqual([
      "resource-changed",
      "native-event-stream-connected",
    ]);
  });

  test("routes a valid payload to subscribers", async () => {
    const seen: ResourceChange[] = [];
    onResourceChanged("environment", (received) => seen.push(received));
    startResourceSync();
    await tick(0);

    listenCalls[0]!.handler({ payload: change({ revision: 9 }) });
    await tick(COALESCED);

    expect(seen).toEqual([change({ revision: 9 })]);
  });

  test("batch events preserve discovery causes when coalesced", async () => {
    const seen: ResourceChange[] = [];
    onResourceChanged("native-agent-session", (received) => seen.push(received));
    startResourceSync();
    await tick(0);
    const base = {
      resource: "native-agent-session" as const,
      id: "env-1",
      agent: "claude",
      logicalSessionKey: "key",
    };
    const handler = listenCalls.find((call) => call.event === "resource-changed")!.handler;
    handler({ payload: { ...base, revision: 1, cause: "discovery-renewal" } });
    handler({ payload: { ...base, revision: 2, cause: "projection-read" } });
    await tick(COALESCED);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ revision: 2, cause: "discovery-renewal" });
  });

  test("drops a malformed payload rather than triggering a refetch", async () => {
    let calls = 0;
    onResourceChanged("environment", () => {
      calls += 1;
    });
    startResourceSync();
    await tick(0);

    const logs = captureLogs();
    try {
      for (const payload of [
        null,
        "environment",
        { resource: "nope", id: "x", revision: 1 },
        { resource: "environment", id: "", revision: 1 },
        { resource: "environment", id: "env-1", revision: Number.NaN },
      ]) {
        listenCalls[0]!.handler({ payload });
      }
      await tick(COALESCED);

      expect(calls).toBe(0);
      // What the event's definition refuses (plan item 7011) is dropped by the
      // typed listen, logged by name; what it accepts but this reader does not
      // (an unknown kind, an empty id) is this reader's shape-facts line.
      const refused = expect.objectContaining({
        level: "warn",
        area: "contract",
        event: "listen.payload-invalid",
        fields: { event: "resource-changed" },
      });
      expect(logs.records()).toEqual([
        refused,
        refused,
        expect.objectContaining({
          level: "warn",
          area: "web.resource-sync",
          event: "change.malformed",
          fields: { payloadType: "object", hasResource: true },
        }),
        expect.objectContaining({
          event: "change.malformed",
          fields: { payloadType: "object", hasResource: true },
        }),
        refused,
      ]);
      // Shape facts only: no value from a payload reaches the line.
      const text = logs.lines.join("\n");
      expect(text).not.toContain("nope");
      expect(text).not.toContain("env-1");
    } finally {
      logs.restore();
    }
  });

  test("detaches the listener when the returned disposer runs", async () => {
    const stop = startResourceSync();
    await tick(0);

    stop();

    expect(unlistenCount).toBe(2);
  });

  test("detaches both subscriptions when they resolve after disposal in either order", async () => {
    // Each listen has its own promise. A single stored resolver would leave one
    // subscription untested and could conceal a late-listener leak.
    listenMode = "deferred";
    const stop = startResourceSync();
    stop();

    expect(deferredListens.map(({ event }) => event)).toEqual([
      "resource-changed",
      "native-event-stream-connected",
    ]);
    deferredListens[1]!.resolve();
    deferredListens[0]!.resolve();
    await tick(0);

    expect(unlistenCount).toBe(2);
  });

  test("survives a transport that never attaches", async () => {
    listenMode = "reject";
    const stop = startResourceSync();
    await tick(0);

    expect(() => stop()).not.toThrow();
  });

  test("requests an authoritative resync after initial attachment", async () => {
    const resync = mock(() => undefined);
    onResourceResync(resync);

    await startAfterAttachResync();

    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("does not duplicate the fallback resync when connection arrives before the second listener attaches", async () => {
    const resync = mock(() => undefined);
    onResourceResync(resync);
    listenModesByEvent.set("resource-changed", "deferred");

    startResourceSync();
    await tick(0);
    expect(deferredListens).toHaveLength(1);

    const connected = listenCalls.find(({ event }) => event === "native-event-stream-connected");
    connected?.handler({ payload: undefined });
    expect(resync).toHaveBeenCalledTimes(1);

    deferredListens[0]!.resolve();
    await tick(10);

    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("does not run the zero-delay fallback after the transport is stopped", async () => {
    const resync = mock(() => undefined);
    onResourceResync(resync);
    const stop = startResourceSync();
    // Let both listen promises attach and schedule the zero-delay fallback,
    // then dispose before that task gets a chance to run.
    await Promise.resolve();
    await Promise.resolve();

    stop();
    await tick(10);

    expect(resync).not.toHaveBeenCalled();
  });

  test("deduplicates the initial connection signal and resyncs on reconnect", async () => {
    const resync = mock(() => undefined);
    onResourceResync(resync);
    await startAfterAttachResync();
    resync.mockClear();

    const connected = listenCalls.find(({ event }) => event === "native-event-stream-connected");
    connected?.handler({ payload: undefined });
    connected?.handler({ payload: undefined });

    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("forwards confirmed reconnects, not the boot announcement, to the read coordinator", async () => {
    const coordinator = createReadCoordinator({ document: null, window: null });
    const notifyReconnected = mock(() => undefined);
    resetReadCoordinatorForTests(() => ({ ...coordinator, notifyReconnected }));
    try {
      getReadCoordinator();
      await startAfterAttachResync();
      const connected = listenCalls.find(({ event }) => event === "native-event-stream-connected");
      // Inside the attach-time window: covered by the boot resync.
      connected?.handler({ payload: undefined });
      expect(notifyReconnected).not.toHaveBeenCalled();
      connected?.handler({ payload: undefined });
      expect(notifyReconnected).toHaveBeenCalledTimes(1);
    } finally {
      resetReadCoordinatorForTests();
    }
  });

  test("requests a resync when a global revision gap is observed", async () => {
    const resync = mock(() => undefined);
    onResourceResync(resync);
    await startAfterAttachResync();
    resync.mockClear();

    const resource = listenCalls.find(({ event }) => event === "resource-changed");
    resource?.handler({ payload: change({ revision: 10 }) });
    resource?.handler({ payload: change({ revision: 12 }) });

    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("accepts a contiguous retained replay without a broad resync", async () => {
    const resync = mock(() => undefined);
    onResourceResync(resync);
    await startAfterAttachResync();
    resync.mockClear();

    const resource = listenCalls.find(({ event }) => event === "resource-changed");
    resource?.handler({ payload: change({ revision: 10 }) });
    resource?.handler({ payload: change({ revision: 11 }) });

    expect(resync).not.toHaveBeenCalled();
  });

  test("broadly resyncs on a fresh or unrecoverable transport signal after replayed changes", async () => {
    const resync = mock(() => undefined);
    onResourceResync(resync);
    await startAfterAttachResync();
    resync.mockClear();

    const resource = listenCalls.find(({ event }) => event === "resource-changed");
    const connected = listenCalls.find(({ event }) => event === "native-event-stream-connected");
    connected?.handler({ payload: undefined });
    resync.mockClear();

    // Caught-up and replayed gateway handshakes are intentionally absent from
    // this transport-level signal, so their contiguous events do not refetch.
    resource?.handler({ payload: change({ revision: 20 }) });
    resource?.handler({ payload: change({ revision: 21 }) });
    expect(resync).not.toHaveBeenCalled();

    // The web gateway emits this signal for a fresh stream or explicit replay
    // miss. Either case must invalidate all resource snapshots.
    connected?.handler({ payload: undefined });
    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("resyncs on a late first announcement this closure never saw at boot", async () => {
    const resync = mock(() => undefined);
    onResourceResync(resync);
    await startAfterAttachResync();
    resync.mockClear();

    // The desktop supervisor raises the connection signal while the backend
    // starts, long before this module subscribes, so a closure that has never
    // observed one is not necessarily at boot. Treating this first
    // announcement as the boot connect would suppress a confirmed replay miss
    // and leave every resource cache stale until the 60s sweep.
    const realNow = Date.now;
    Date.now = () => realNow() + 30_000;
    try {
      const connected = listenCalls.find(({ event }) => event === "native-event-stream-connected");
      connected?.handler({ payload: undefined });
      expect(resync).toHaveBeenCalledTimes(1);
    } finally {
      Date.now = realNow;
    }
  });

  test("still dedupes an announcement that lands inside the attach window", async () => {
    const resync = mock(() => undefined);
    onResourceResync(resync);
    await startAfterAttachResync();
    // The attach-time resync has already run; a boot announcement arriving
    // beside it must not refetch everything a second time.
    expect(resync).toHaveBeenCalledTimes(1);

    const connected = listenCalls.find(({ event }) => event === "native-event-stream-connected");
    connected?.handler({ payload: undefined });
    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("keeps detecting revision gaps across a replayed reconnect", async () => {
    const resync = mock(() => undefined);
    onResourceResync(resync);
    await startAfterAttachResync();
    resync.mockClear();

    const resource = listenCalls.find(({ event }) => event === "resource-changed");
    resource?.handler({ payload: change({ revision: 30 }) });
    expect(resync).not.toHaveBeenCalled();

    // A retained replay delivers its gap without any transport announcement, so
    // `lastRevision` is never reset and a genuine hole still has to be caught.
    resource?.handler({ payload: change({ revision: 34 }) });
    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("accepts any revision on the first change after an announced reconnect", async () => {
    const resync = mock(() => undefined);
    onResourceResync(resync);
    await startAfterAttachResync();

    const resource = listenCalls.find(({ event }) => event === "resource-changed");
    const connected = listenCalls.find(({ event }) => event === "native-event-stream-connected");
    resource?.handler({ payload: change({ revision: 40 }) });
    connected?.handler({ payload: undefined });
    resync.mockClear();

    // The announcement already forced a full refetch, so the next revision is a
    // new baseline rather than a gap. Re-resyncing here would double every
    // reconnect's cost for no additional correctness.
    resource?.handler({ payload: change({ revision: 900 }) });
    expect(resync).not.toHaveBeenCalled();
    resource?.handler({ payload: change({ revision: 902 }) });
    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("survives a resync handler that unsubscribes while the set is iterating", () => {
    const later = mock(() => undefined);
    const stopLater = onResourceResync(later);
    const first = mock(() => {
      stopLater();
    });
    onResourceResync(first);

    expect(() => requestResourceResync()).not.toThrow();
    expect(first).toHaveBeenCalledTimes(1);
    // Snapshotted before iterating, so the handler removed mid-pass still runs
    // for this round and is gone by the next.
    expect(later).toHaveBeenCalledTimes(1);
    requestResourceResync();
    expect(first).toHaveBeenCalledTimes(2);
    expect(later).toHaveBeenCalledTimes(1);
  });

  test("requests a resync when the backend sequence resets", async () => {
    const resync = mock(() => undefined);
    onResourceResync(resync);
    await startAfterAttachResync();
    resync.mockClear();

    const resource = listenCalls.find(({ event }) => event === "resource-changed");
    resource?.handler({ payload: change({ revision: 10 }) });
    resource?.handler({ payload: change({ revision: 1 }) });

    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("periodically resyncs as a safety net and clears the timer on stop", async () => {
    let intervalCallback: (() => void) | undefined;
    const clearIntervalMock = mock(() => undefined);
    globalThis.setInterval = ((callback: TimerHandler, timeout?: number) => {
      expect(timeout).toBe(300_000);
      intervalCallback = callback as () => void;
      return 42 as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;
    globalThis.clearInterval = clearIntervalMock as typeof clearInterval;
    const resync = mock(() => undefined);
    onResourceResync(resync);

    const stop = await startAfterAttachResync();
    resync.mockClear();
    intervalCallback?.();

    expect(resync).toHaveBeenCalledTimes(1);
    stop();
    expect(clearIntervalMock).toHaveBeenCalledWith(42);
  });
});

describe("ephemeral view safety checks", () => {
  test("ride the existing manifest interval instead of a per-view timer", async () => {
    let intervalCallback: (() => void) | undefined;
    let intervals = 0;
    globalThis.setInterval = ((callback: TimerHandler) => {
      intervals += 1;
      intervalCallback = callback as () => void;
      return 7 as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;
    const checks: string[] = [];
    const unsubscribe = onViewSafetyCheck((reason) => checks.push(`pr:${reason}`));
    onViewSafetyCheck((reason) => checks.push(`diff:${reason}`));

    await startAfterAttachResync();
    // Attachment and connection are covered by each view's own reconnect path.
    expect(checks).toEqual([]);
    intervalCallback?.();
    expect(checks).toEqual(["pr:interval", "diff:interval"]);
    expect(intervals).toBe(1);

    unsubscribe();
    intervalCallback?.();
    expect(checks).toEqual(["pr:interval", "diff:interval", "diff:interval"]);
  });

  test("run when the resource stream shows a gap, and a throwing view is isolated", async () => {
    const checks: string[] = [];
    onViewSafetyCheck(() => {
      throw new Error("broken view");
    });
    onViewSafetyCheck((reason) => checks.push(reason));
    await startAfterAttachResync();

    const resource = listenCalls.find(({ event }) => event === "resource-changed");
    resource?.handler({ payload: change({ revision: 1 }) });
    resource?.handler({ payload: change({ revision: 2 }) });
    expect(checks).toEqual([]);
    resource?.handler({ payload: change({ revision: 5 }) });
    expect(checks).toEqual(["resource-gap"]);
  });

  test("resetResourceSync drops registered view checks", () => {
    const checks: string[] = [];
    onViewSafetyCheck((reason) => checks.push(reason));
    resetResourceSync();
    requestViewSafetyChecks("interval");
    expect(checks).toEqual([]);
  });
});

describe("manifest reconciliation", () => {
  test.each([
    [
      "a rejected manifest",
      async () => {
        throw new Error("manifest offline");
      },
    ],
    ["a malformed manifest", async () => ({ generation: "bad" }) as never],
    [
      "a backend that does not know the scoped manifest",
      async () => {
        throw new Error("Unknown backend command: get_scoped_resource_revision_manifest");
      },
    ],
  ])("falls back to a full reconciliation for %s", async (_label, loadScopedManifest) => {
    const requests: Array<{ resources: string[] | null; reason: string }> = [];
    onResourceResync((request) => {
      requests.push({
        resources: request.resources === null ? null : [...request.resources],
        reason: request.reason,
      });
    });

    startResourceSync({ loadScopedManifest });
    await tick(20);

    expect(requests).toEqual([{ resources: null, reason: "explicit" }]);
  });

  test("coalesces requests arriving during a manifest load into one follow-up", async () => {
    let resolveFirst!: (manifest: ScopedResourceRevisionManifest) => void;
    const first = new Promise<ScopedResourceRevisionManifest>((resolve) => {
      resolveFirst = resolve;
    });
    const stable = scopedManifest();
    const loadScopedManifest = mock()
      .mockImplementationOnce(() => first)
      .mockImplementation(async () => stable);

    startResourceSync({ loadScopedManifest });
    await tick(10);
    const resource = listenCalls.find(({ event }) => event === "resource-changed");
    resource?.handler({ payload: change({ revision: 10 }) });
    resource?.handler({ payload: change({ revision: 12 }) });
    resource?.handler({ payload: change({ revision: 20 }) });
    resource?.handler({ payload: change({ revision: 22 }) });
    expect(loadScopedManifest).toHaveBeenCalledTimes(1);

    resolveFirst(stable);
    await tick(20);

    expect(loadScopedManifest).toHaveBeenCalledTimes(2);
  });

  test("does not hydrate a manifest that resolves after disposal", async () => {
    let resolveManifest!: (manifest: ScopedResourceRevisionManifest) => void;
    const loadScopedManifest = mock(
      () =>
        new Promise<ScopedResourceRevisionManifest>((resolve) => {
          resolveManifest = resolve;
        }),
    );
    const resync = mock(() => undefined);
    onResourceResync(resync);

    const stop = startResourceSync({ loadScopedManifest });
    await tick(10);
    stop();
    resolveManifest(fullScopedManifest());
    await tick(20);

    expect(resync).not.toHaveBeenCalled();
  });

  test("hydrates a generation reset in project, environment, dependent order", async () => {
    const requests: Array<string[] | null> = [];
    onResourceResync((request) => {
      requests.push(request.resources === null ? null : [...request.resources]);
    });

    startResourceSync({ loadScopedManifest: async () => fullScopedManifest() });
    await tick(20);

    expect(requests[0]).toEqual(["project"]);
    expect(requests[1]).toEqual(["environment"]);
    expect(requests[2]).toEqual(
      RESOURCE_MANIFEST_KINDS.filter((kind) => kind !== "project" && kind !== "environment"),
    );
  });

  test("skips a live ticket's manifest replay and recovers missed changes and resets", async () => {
    let poll!: () => void;
    globalThis.setInterval = ((callback: () => void) => {
      poll = callback;
      return 42 as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    const live = change({ resource: "kanban", id: "project-1", recordId: "ticket-1", revision: 2 });
    const missed = { ...live, recordId: "ticket-2", revision: 3 };
    const reset = mock(async () => {});
    const ticketRead = mock(async () => {});
    const boardRead = mock(async () => {});
    onResourceResync(reset);
    onResourceChanged("kanban", async (received) => {
      if (!received.recordId) return boardRead();
      await ticketRead();
      return true;
    });
    const loadScopedSnapshots = mock(async (_changes: ResourceChange[]) => ({ entries: [] }));
    let manifest = scopedManifest();
    startResourceSync({ loadScopedManifest: async () => manifest, loadScopedSnapshots });
    await tick(20);
    listenCalls.find(({ event }) => event === "resource-changed")!.handler({ payload: live });
    await tick(COALESCED);

    manifest = scopedManifest({ cursor: 2, highWater: 2, changes: [live] });
    poll();
    await tick(20);
    expect(ticketRead).toHaveBeenCalledTimes(1);
    expect(boardRead).not.toHaveBeenCalled();
    expect(loadScopedSnapshots).not.toHaveBeenCalled();

    manifest = scopedManifest({ cursor: 3, highWater: 3, changes: [missed] });
    poll();
    await tick(20);
    expect(boardRead).toHaveBeenCalledTimes(1);
    // The board reads conditionally, so nothing is prefetched for it (2012).
    expect(loadScopedSnapshots).not.toHaveBeenCalled();

    const replayAfterReset = { ...live, revision: 4 };
    listenCalls
      .find(({ event }) => event === "resource-changed")!
      .handler({ payload: replayAfterReset });
    // The missing revision requests a manifest check. Settle it before the live read.
    manifest = scopedManifest({ cursor: 3, highWater: 3 });
    await tick(COALESCED);
    expect(ticketRead).toHaveBeenCalledTimes(2);
    reset.mockClear();
    manifest = scopedManifest({
      cursor: 4,
      highWater: 4,
      reset: true,
      resetResources: ["kanban"],
      changes: [replayAfterReset],
    });
    poll();
    await tick(20);
    expect(reset).toHaveBeenCalledWith({ resources: new Set(["kanban"]), reason: "manifest" });
  });

  describe("confirmed live reads and conditional handlers (network-bytes 2012)", () => {
    function capturePoll(): () => void {
      let poll!: () => void;
      globalThis.setInterval = ((callback: () => void) => {
        poll = callback;
        return 42 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval;
      return () => poll();
    }

    test("a client that read every live change gets no snapshot and no replay", async () => {
      const poll = capturePoll();
      const pipelineRead = mock(async (_change: ResourceChange) => true);
      onResourceChanged("build-pipeline", pipelineRead);
      const loadScopedSnapshots = mock(async (_changes: ResourceChange[]) => ({ entries: [] }));
      let manifest = scopedManifest();
      startResourceSync({ loadScopedManifest: async () => manifest, loadScopedSnapshots });
      await tick(20);
      const emit = listenCalls.find(({ event }) => event === "resource-changed")!.handler;
      const first = change({ resource: "build-pipeline", id: "pipeline-1", revision: 1 });
      const second = { ...first, revision: 2 };
      emit({ payload: first });
      emit({ payload: second });
      await tick(COALESCED);
      // Two checkpoints coalesce into one read.
      expect(pipelineRead).toHaveBeenCalledTimes(1);

      manifest = scopedManifest({ cursor: 2, highWater: 2, changes: [first, second] });
      poll();
      await tick(20);
      expect(pipelineRead).toHaveBeenCalledTimes(1);
      expect(loadScopedSnapshots).not.toHaveBeenCalled();
    });

    test("a missed change is read by its handler, and only another kind is prefetched", async () => {
      const poll = capturePoll();
      const pipelineRead = mock(async (_change: ResourceChange) => true);
      const sessionRead = mock(async (_change: ResourceChange) => undefined);
      onResourceChanged("build-pipeline", pipelineRead);
      onResourceChanged("session", sessionRead);
      const loadScopedSnapshots = mock(async (_changes: ResourceChange[]) => ({ entries: [] }));
      let manifest = scopedManifest();
      startResourceSync({ loadScopedManifest: async () => manifest, loadScopedSnapshots });
      await tick(20);
      const emit = listenCalls.find(({ event }) => event === "resource-changed")!.handler;
      const applied = change({ resource: "build-pipeline", id: "pipeline-1", revision: 2 });
      emit({ payload: applied });
      await tick(COALESCED);

      // Revision 3 (another pipeline) and 4 (a session) never arrived live.
      const missedPipeline = change({ resource: "build-pipeline", id: "pipeline-2", revision: 3 });
      const missedSession = change({ resource: "session", id: "env-1", revision: 4 });
      manifest = scopedManifest({
        cursor: 4,
        highWater: 4,
        changes: [applied, missedPipeline, missedSession],
      });
      poll();
      await tick(20);
      expect(pipelineRead.mock.calls.map(([received]) => received.id)).toEqual([
        "pipeline-1",
        "pipeline-2",
      ]);
      expect(sessionRead).toHaveBeenCalledTimes(1);
      // The pipeline reads conditionally; only the session is prefetched.
      expect(loadScopedSnapshots).toHaveBeenCalledTimes(1);
      expect(loadScopedSnapshots.mock.calls[0]?.[0]?.map((entry) => entry.resource)).toEqual([
        "session",
      ]);
    });

    test("a handler that did not read (deferred, or no answer) leaves the change to the manifest", async () => {
      const poll = capturePoll();
      let reads = 0;
      onResourceChanged("multi-review", async () => {
        reads += 1;
        // The first delivery is deferred (a hidden window); later ones read.
        return reads === 1 ? undefined : true;
      });
      let manifest = scopedManifest();
      startResourceSync({ loadScopedManifest: async () => manifest });
      await tick(20);
      const live = change({ resource: "multi-review", id: "workflow-1", revision: 2 });
      listenCalls.find(({ event }) => event === "resource-changed")!.handler({ payload: live });
      await tick(COALESCED);
      manifest = scopedManifest({ cursor: 2, highWater: 2, changes: [live] });
      poll();
      await tick(20);
      expect(reads).toBe(2);
    });

    test("a reconnect after a long gap reconciles everything despite confirmed reads", async () => {
      const poll = capturePoll();
      onResourceChanged("build-pipeline", async () => true);
      const requests: Array<string[] | null> = [];
      onResourceResync((request) => {
        requests.push(request.resources === null ? null : [...request.resources]);
      });
      let manifest = scopedManifest();
      startResourceSync({ loadScopedManifest: async () => manifest });
      await tick(20);
      listenCalls
        .find(({ event }) => event === "resource-changed")!
        .handler({
          payload: change({ resource: "build-pipeline", id: "pipeline-1", revision: 1 }),
        });
      await tick(COALESCED);
      requests.length = 0;
      manifest = fullScopedManifest();
      poll();
      await tick(20);
      expect(requests[0]).toEqual(["project"]);
      expect(requests[1]).toEqual(["environment"]);
      expect(requests[2]).toContain("build-pipeline");
    });
  });

  test("a stable periodic check transfers no snapshots", async () => {
    let intervalCallback: (() => void) | undefined;
    globalThis.setInterval = ((callback: TimerHandler) => {
      intervalCallback = callback as () => void;
      return 42 as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;
    const first = fullScopedManifest();
    const loadScopedManifest = mock(
      async (knownGeneration: string | undefined): Promise<ScopedResourceRevisionManifest> =>
        knownGeneration === first.generation
          ? scopedManifest({ generation: first.generation })
          : first,
    );
    const resync = mock(() => undefined);
    onResourceResync(resync);
    startResourceSync({ loadScopedManifest });
    await tick(20);
    resync.mockClear();

    intervalCallback?.();
    await tick(20);

    expect(loadScopedManifest).toHaveBeenCalledTimes(2);
    expect(resync).not.toHaveBeenCalled();
  });

  test("hydrates only the resource revision that differs", async () => {
    const initial = fullScopedManifest();
    let calls = 0;
    const loadScopedManifest = async (): Promise<ScopedResourceRevisionManifest> => {
      calls += 1;
      return calls === 1
        ? initial
        : scopedManifest({
            generation: initial.generation,
            resetResources: ["config"],
            revisions: { config: "c".repeat(32) },
          });
    };
    const requests: Array<string[] | null> = [];
    onResourceResync((request) => {
      requests.push(request.resources === null ? null : [...request.resources]);
    });
    startResourceSync({ loadScopedManifest });
    await tick(20);
    requests.length = 0;

    const resource = listenCalls.find(({ event }) => event === "resource-changed");
    resource?.handler({ payload: change({ revision: 10 }) });
    resource?.handler({ payload: change({ revision: 12 }) });
    await tick(20);

    expect(requests).toEqual([["config"]]);
  });

  test("does not advance known revisions after a failed hydration", async () => {
    const argumentsSeen: Array<{
      generation?: string;
      revisions?: Partial<ResourceRevisionMap>;
    }> = [];
    const loadScopedManifest = async (
      generation: string | undefined,
      _cursor: number,
      revisions: Partial<ResourceRevisionMap>,
    ): Promise<ScopedResourceRevisionManifest> => {
      argumentsSeen.push({ generation, revisions: { ...revisions } });
      return fullScopedManifest();
    };
    let fail = true;
    const requests: Array<string[] | null> = [];
    onResourceResync((request) => {
      requests.push(request.resources === null ? null : [...request.resources]);
      if (fail) {
        fail = false;
        throw new Error("offline");
      }
    });
    startResourceSync({ loadScopedManifest });
    await tick(20);
    expect(requests).toEqual([["project"]]);

    const resource = listenCalls.find(({ event }) => event === "resource-changed");
    resource?.handler({ payload: change({ revision: 10 }) });
    resource?.handler({ payload: change({ revision: 12 }) });
    await tick(20);

    expect(argumentsSeen).toHaveLength(2);
    expect(argumentsSeen[1]?.generation).toBeUndefined();
    expect(argumentsSeen[1]?.revisions).toEqual({});
  });

  test("does not advance known revisions after an asynchronous handler rejection", async () => {
    const argumentsSeen: Array<{
      generation?: string;
      revisions?: Partial<ResourceRevisionMap>;
    }> = [];
    const loadScopedManifest = async (
      generation: string | undefined,
      _cursor: number,
      revisions: Partial<ResourceRevisionMap>,
    ): Promise<ScopedResourceRevisionManifest> => {
      argumentsSeen.push({ generation, revisions: { ...revisions } });
      return scopedManifest({
        resetResources: ["config"],
        revisions: { config: "b".repeat(32) },
      });
    };
    let reject = true;
    onResourceResync(async () => {
      await Promise.resolve();
      if (reject) {
        reject = false;
        throw new Error("async hydration failed");
      }
    });
    startResourceSync({ loadScopedManifest });
    await tick(20);

    const resource = listenCalls.find(({ event }) => event === "resource-changed");
    resource?.handler({ payload: change({ revision: 10 }) });
    resource?.handler({ payload: change({ revision: 12 }) });
    await tick(20);

    expect(argumentsSeen).toHaveLength(2);
    expect(argumentsSeen[1]).toEqual({ generation: undefined, revisions: {} });
  });
});

describe("scoped resource reconciliation", () => {
  test("delivers scoped changes and waits for asynchronous handlers", async () => {
    const completed: string[] = [];
    let finish!: () => void;
    const delivered = new Promise<void>((resolve) => {
      finish = resolve;
    });
    onResourceChanged("project-notes", async (received) => {
      // A handler that finishes in a later task, not within the delivery's turn.
      await realSleep(0);
      completed.push(received.id);
      finish();
    });
    const manifest: ScopedResourceRevisionManifest = {
      generation: "a".repeat(32),
      cursor: 1,
      highWater: 1,
      reset: false,
      resetResources: [],
      changes: [{ resource: "project-notes", id: "project-1", revision: 1 }],
      revisions: {},
      hasMore: false,
    };
    const loadScopedManifest = mock(async () => manifest);

    startResourceSync({ loadScopedManifest });
    await delivered;

    expect(loadScopedManifest).toHaveBeenCalledTimes(1);
    expect(completed).toEqual(["project-1"]);
  });

  test("requests a bounded snapshot batch before delivering scoped handlers", async () => {
    const delivered: string[] = [];
    onResourceChanged("project-notes", async ({ id }) => {
      delivered.push(id);
    });
    const changes = [{ resource: "project-notes" as const, id: "project-1", revision: 1 }];
    const loadScopedSnapshots = mock(async (requested: ResourceChange[]) => ({
      entries: requested.map(({ resource, id }) => ({ resource, id, status: "deferred" as const })),
    }));
    startResourceSync({
      loadScopedManifest: async () => ({
        generation: "a".repeat(32),
        cursor: 1,
        highWater: 1,
        reset: false,
        resetResources: [],
        changes,
        revisions: {},
        hasMore: false,
      }),
      loadScopedSnapshots,
    });
    await tick(30);

    expect(loadScopedSnapshots).toHaveBeenCalledWith(changes);
    expect(delivered).toEqual(["project-1"]);
  });

  test("loads every scoped snapshot through bounded batch chunks", async () => {
    const delivered: string[] = [];
    onResourceChanged("project-notes", ({ id }) => {
      delivered.push(id);
    });
    const changes = Array.from({ length: 65 }, (_, index) => ({
      resource: "project-notes" as const,
      id: `project-${index}`,
      revision: index + 1,
    }));
    const batchSizes: number[] = [];
    startResourceSync({
      loadScopedManifest: async () => ({
        generation: "a".repeat(32),
        cursor: 65,
        highWater: 65,
        reset: false,
        resetResources: [],
        changes,
        revisions: {},
        hasMore: false,
      }),
      loadScopedSnapshots: async (requested) => {
        batchSizes.push(requested.length);
        return {
          entries: requested.map(({ resource, id }) => ({
            resource,
            id,
            status: "deferred" as const,
          })),
        };
      },
    });
    await tick(30);

    expect(batchSizes).toEqual([32, 32, 1]);
    expect(delivered).toHaveLength(65);
  });
});

describe("scoped reconciliation across pages", () => {
  function page(
    overrides: Partial<ScopedResourceRevisionManifest>,
  ): ScopedResourceRevisionManifest {
    return {
      generation: "a".repeat(32),
      cursor: 1,
      highWater: 1,
      reset: false,
      resetResources: [],
      changes: [],
      revisions: {},
      hasMore: false,
      ...overrides,
    };
  }

  test("scoped batch retains discovery cause beside newer projection changes", async () => {
    const seen: ResourceChange[] = [];
    onResourceChanged("native-agent-session", (received) => seen.push(received));
    const base = {
      resource: "native-agent-session" as const,
      id: "env-1",
      agent: "claude",
      logicalSessionKey: "key",
    };
    startResourceSync({
      loadScopedManifest: async () =>
        page({
          cursor: 2,
          highWater: 2,
          changes: [
            { ...base, revision: 1, cause: "discovery-renewal" },
            { ...base, revision: 2, cause: "projection-read" },
          ],
        }),
    });
    await tick(COALESCED);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ revision: 2, cause: "discovery-renewal" });
  });

  test("applies an owner change on an intermediate page through the store resync", async () => {
    const applied: Array<ReadonlySet<string> | null> = [];
    // The store bindings are always mounted and consume resync requests; the
    // sidebar hook that subscribes to `project` changes may not be mounted at
    // all, which is exactly the case an intermediate page has to survive.
    onResourceResync(({ resources }) => {
      applied.push(resources);
    });
    const requests: Array<{ cursor: number; knownRevisions: Partial<ResourceRevisionMap> }> = [];
    const loadScopedManifest = mock(
      async (
        _generation: string | undefined,
        cursor: number,
        knownRevisions: Partial<ResourceRevisionMap>,
      ) => {
        requests.push({ cursor, knownRevisions: { ...knownRevisions } });
        return cursor === 0
          ? page({
              cursor: 1,
              highWater: 2,
              changes: [{ resource: "project", id: "project-1", revision: 1 }],
              revisions: { project: "c".repeat(32) },
              hasMore: true,
            })
          : page({
              cursor: 2,
              highWater: 2,
              changes: [{ resource: "project-notes", id: "project-1", revision: 2 }],
            });
      },
    );

    startResourceSync({ loadScopedManifest });
    await tick(30);

    expect(applied.some((resources) => resources?.has("project") === true)).toBe(true);
    // The owner revision is only acknowledged after that application.
    expect(requests[1]?.knownRevisions.project).toBe("c".repeat(32));
  });

  test("does not acknowledge an intermediate page whose owner application failed", async () => {
    onResourceResync(({ resources }) => {
      if (resources?.has("project")) throw new Error("store refused the project snapshot");
    });
    const requests: Array<{ cursor: number; knownRevisions: Partial<ResourceRevisionMap> }> = [];
    const loadScopedManifest = mock(
      async (
        _generation: string | undefined,
        cursor: number,
        knownRevisions: Partial<ResourceRevisionMap>,
      ) => {
        requests.push({ cursor, knownRevisions: { ...knownRevisions } });
        return cursor === 0
          ? page({
              cursor: 1,
              highWater: 2,
              changes: [{ resource: "project", id: "project-1", revision: 1 }],
              revisions: { project: "c".repeat(32) },
              hasMore: true,
            })
          : page({ cursor: 2, highWater: 2 });
      },
    );

    startResourceSync({ loadScopedManifest });
    await tick(30);

    // The page is abandoned where it failed rather than acknowledged, so the
    // owner change is still pending the next time reconciliation runs.
    expect(requests).toEqual([{ cursor: 0, knownRevisions: {} }]);
  });

  test("delivers a dependent change on an intermediate page to its subscriber", async () => {
    const delivered: string[] = [];
    onResourceChanged("kanban", ({ id }) => {
      delivered.push(id);
    });
    let served = 0;
    startResourceSync({
      loadScopedManifest: async (_generation, cursor) => {
        served += 1;
        return cursor === 0
          ? page({
              cursor: 1,
              highWater: 2,
              changes: [{ resource: "kanban", id: "project-1", revision: 1 }],
              hasMore: true,
            })
          : page({
              cursor: 2,
              highWater: 2,
              changes: [{ resource: "kanban", id: "project-2", revision: 2 }],
            });
      },
    });
    await tick(30);

    expect(served).toBeGreaterThanOrEqual(2);
    expect(delivered).toEqual(["project-1", "project-2"]);
  });

  test("a primed snapshot reaches the handler that refetches the resource", async () => {
    const observed: unknown[] = [];
    onResourceChanged("project-notes", ({ id }) => {
      observed.push(
        readPrefetchedCommandResponse("get_project_notes", { projectId: id }).value ?? "not-primed",
      );
    });
    startResourceSync({
      loadScopedManifest: async () =>
        page({ changes: [{ resource: "project-notes", id: "project-1", revision: 1 }] }),
      loadScopedSnapshots: async (changes) => ({
        entries: changes.map(({ resource, id }) => ({
          resource,
          id,
          status: "ok" as const,
          command: "get_project_notes",
          args: { projectId: id },
          generation: "a".repeat(32),
          revision: "b".repeat(32),
          snapshot: { content: "notes" },
        })),
      }),
    });
    await tick(30);

    expect(observed).toEqual([{ content: "notes" }]);
    // The batch is released once delivery finishes, so nothing later reads it.
    expect(readPrefetchedCommandResponse("get_project_notes", { projectId: "project-1" })).toEqual({
      found: false,
    });
  });
});
