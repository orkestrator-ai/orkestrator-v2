import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  FAST_ROUND_TRIP_MS,
  LINK_CHANGE_DWELL_MS,
  LINK_CHANGE_HOLD_MS,
  LinkEstimator,
  SLOW_ROUND_TRIP_MS,
  isSlowLink,
  setDataSavingChosen,
  slowLinkReason,
  startLinkQuality,
  type LinkTiming,
} from "./link-quality";

const INVOKE = "http://127.0.0.1:1/__orkestrator/invoke";

/** A small request sent at `at` and answered after `roundTrip`. */
const small = (at: number, roundTrip: number, name = INVOKE): LinkTiming => ({
  name,
  requestStart: at,
  responseStart: at + roundTrip,
  responseEnd: at + roundTrip + 1,
  transferSize: 400,
});
/** A download of `bytes` between two times. */
const download = (start: number, end: number, bytes: number): LinkTiming => ({
  name: "http://127.0.0.1:1/assets/app.js",
  requestStart: start - 20,
  responseStart: start,
  responseEnd: end,
  transferSize: bytes,
});
/** `count` small requests a second apart, each reported as it is answered. */
function requests(estimator: LinkEstimator, from: number, count: number, roundTrip: number) {
  for (let index = 0; index < count; index++) {
    const at = from + index * 1_000;
    estimator.add([small(at, roundTrip)], at + roundTrip);
  }
  return from + count * 1_000;
}

describe("LinkEstimator", () => {
  test("says nothing until it has measured enough", () => {
    const estimator = new LinkEstimator();
    requests(estimator, 1, 3, 900);
    expect(estimator.current()).toBeNull();
    requests(estimator, 4_001, 1, 900);
    expect(estimator.current()).toEqual({ kind: "round-trip", roundTripMs: 900 });
  });

  test("one quick answer shows that a slow server, not the link, took the time", () => {
    const estimator = new LinkEstimator();
    estimator.add(
      [900, 40, 1_200, 800, 700].map((time, index) => small(1 + index * 2_000, time)),
      10_000,
    );
    expect(estimator.current()).toBeNull();
  });

  test("downloads that share the link are measured together", () => {
    const together = [1, 2, 3, 4, 5].map((index) => download(100, 400 + index, 60_000));
    const quick = new LinkEstimator();
    quick.add(together, 500);
    expect(quick.current()).toBeNull();

    const slow = new LinkEstimator();
    slow.add([download(100, 4_100, 200_000)], 4_200);
    expect(slow.current()).toEqual({ kind: "throughput", bitsPerSecond: 400_000 });
  });

  test("cached files, hidden timings and small downloads say nothing", () => {
    const estimator = new LinkEstimator();
    const cached = { ...small(1, 900), transferSize: 0 };
    const hidden = { ...small(1, 900), requestStart: 0, responseStart: 0 };
    estimator.add([cached, cached, cached, cached, hidden, hidden, hidden, hidden], 10);
    estimator.add([download(100, 2_100, 20_000)], 2_200);
    expect(estimator.current()).toBeNull();
  });

  test("a brief change around the threshold does not switch it, in either direction", () => {
    const estimator = new LinkEstimator();
    let at = requests(estimator, 1, 30, 60);
    expect(estimator.current()).toBeNull();
    // A few slow answers, then normal again, over and over.
    for (let round = 0; round < 5; round++) {
      at = requests(estimator, at, 4, SLOW_ROUND_TRIP_MS + 50);
      at = requests(estimator, at, 4, 60);
      expect(estimator.current()).toBeNull();
    }
    at = requests(estimator, at, 40, 500);
    expect(estimator.current()?.kind).toBe("round-trip");
    for (let round = 0; round < 5; round++) {
      at = requests(estimator, at, 4, FAST_ROUND_TRIP_MS - 50);
      at = requests(estimator, at, 5, 500);
      expect(estimator.current()?.kind).toBe("round-trip");
    }
    // Between the two thresholds it keeps what it was.
    at = requests(estimator, at, 60, (SLOW_ROUND_TRIP_MS + FAST_ROUND_TRIP_MS) / 2);
    expect(estimator.current()?.kind).toBe("round-trip");
    requests(estimator, at, 40, 60);
    expect(estimator.current()).toBeNull();
  });

  test("a burst alone does not switch it: the change has to last", () => {
    const estimator = new LinkEstimator();
    const at = requests(estimator, 1, 30, 60);
    const burst = Array.from({ length: 8 }, (_, index) => small(at + index, 800));
    estimator.add(burst, at + 1_000);
    estimator.add([small(at + 1_000, 800)], at + LINK_CHANGE_HOLD_MS);
    expect(estimator.current()).toBeNull();
    estimator.add([small(at + 5_300, 800)], at + 1_000 + LINK_CHANGE_HOLD_MS);
    expect(estimator.current()?.kind).toBe("round-trip");
    // And the next change is no sooner than the dwell.
    const changed = at + 1_000 + LINK_CHANGE_HOLD_MS;
    const fast = Array.from({ length: 8 }, (_, index) => small(changed + index, 20));
    estimator.add(fast, changed + 100);
    estimator.add([small(changed + 6_000, 20)], changed + 6_100);
    expect(estimator.current()?.kind).toBe("round-trip");
    estimator.add([small(changed + 14_980, 20)], changed + LINK_CHANGE_DWELL_MS);
    expect(estimator.current()).toBeNull();
  });

  test("a new network is judged by its own requests", () => {
    const estimator = new LinkEstimator();
    const at = requests(estimator, 1, 10, 600);
    estimator.reset();
    expect(estimator.current()?.kind).toBe("round-trip");
    // Fewer than it takes to judge: still what it was.
    requests(estimator, at, 3, 20);
    expect(estimator.current()?.kind).toBe("round-trip");
    requests(estimator, at + 3_000, 20, 20);
    expect(estimator.current()).toBeNull();
  });
});

describe("the window's link", () => {
  const Original = globalThis.PerformanceObserver;
  const originalEntries = performance.getEntriesByType;
  let report: (entries: LinkTiming[]) => void = () => undefined;
  let observing = 0;
  let stop: () => void = () => undefined;

  beforeEach(() => {
    observing = 0;
    class FakeObserver {
      constructor(private readonly callback: (list: { getEntries(): LinkTiming[] }) => void) {}
      observe() {
        observing += 1;
        report = (entries) => this.callback({ getEntries: () => entries });
      }
      disconnect() {
        observing -= 1;
      }
    }
    globalThis.PerformanceObserver = FakeObserver as unknown as typeof PerformanceObserver;
  });
  afterEach(() => {
    stop();
    setDataSavingChosen(false);
    delete window.__orkestratorReducedDataUse;
    performance.getEntriesByType = originalEntries;
    globalThis.PerformanceObserver = Original;
  });
  const startWith = (entries: LinkTiming[]) => {
    performance.getEntriesByType = (() => entries) as unknown as typeof originalEntries;
    stop = startLinkQuality();
  };
  const slowRequests = (name = INVOKE) =>
    Array.from({ length: 8 }, (_, index) => small(1 + index, 700, name));

  test("is judged from the page's own first files before anything is preloaded", () => {
    startWith([download(100, 9_100, 450_000)]);
    expect(slowLinkReason()).toEqual({ kind: "throughput", bitsPerSecond: 400_000 });
  });

  test("measures the app's requests, never the event stream or another site", () => {
    startWith([]);
    report(slowRequests("http://127.0.0.1:1/__orkestrator/events"));
    report(slowRequests("https://example.com/picture.png"));
    expect(isSlowLink()).toBe(false);
    report(slowRequests());
    expect(slowLinkReason()).toEqual({ kind: "round-trip", roundTripMs: 700 });
  });

  test("sends nothing to measure", () => {
    const realFetch = globalThis.fetch;
    let sent = 0;
    globalThis.fetch = (() => {
      sent += 1;
      return Promise.reject(new Error("no request expected"));
    }) as unknown as typeof fetch;
    try {
      startWith([]);
      report(slowRequests());
      expect(isSlowLink()).toBe(true);
      expect(sent).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("the user's setting wins, then the device's report, then the measurement", () => {
    startWith([]);
    report(slowRequests());
    window.__orkestratorReducedDataUse = true;
    expect(slowLinkReason()).toEqual({ kind: "device" });
    setDataSavingChosen(true);
    expect(slowLinkReason()).toEqual({ kind: "setting" });
    setDataSavingChosen(false);
    window.__orkestratorReducedDataUse = false;
    expect(slowLinkReason()?.kind).toBe("round-trip");
  });

  test("stopping ends the measurement and forgets it", () => {
    startWith([]);
    report(slowRequests());
    expect(observing).toBe(1);
    stop();
    expect(observing).toBe(0);
    expect(isSlowLink()).toBe(false);
  });
});
