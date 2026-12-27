/**
 * Whether this window's own connection is slow, and how that is known
 * (ork-1175, docs/development/remote-bandwidth.md). It sends nothing: the
 * browser's timings of requests the app makes anyway are the measurement, the
 * iOS app reports a limited network path, and some browsers report a slow or
 * data-saving connection. The user's own data saving setting always wins.
 *
 * A slow link holds back only what the user has not asked for (code fetched
 * ahead of use, full-size pictures, discovery before the conversation). It
 * never delays an approval, a question, a completion, an error or streaming
 * text, and nothing about it is sent to a backend: another client's cadence
 * cannot change.
 */
import { useSyncExternalStore } from "react";

export type SlowLinkReason =
  | { kind: "setting" }
  | { kind: "device" }
  | { kind: "browser" }
  | { kind: "round-trip"; roundTripMs: number }
  | { kind: "throughput"; bitsPerSecond: number };

/** One request's timings, as `PerformanceResourceTiming` reports them. */
export type LinkTiming = Pick<
  PerformanceResourceTiming,
  "name" | "requestStart" | "responseStart" | "responseEnd" | "transferSize"
>;

/**
 * The link turns slow at the first pair and fast again only at the second, so
 * a link between the two keeps whatever it was judged to be.
 */
export const SLOW_ROUND_TRIP_MS = 300;
export const SLOW_BITS_PER_SECOND = 700_000;
export const FAST_ROUND_TRIP_MS = 150;
export const FAST_BITS_PER_SECOND = 1_500_000;
/** A changed judgement counts once every measurement has agreed for this long. */
export const LINK_CHANGE_HOLD_MS = 5_000;
/** The least time between two changes. */
export const LINK_CHANGE_DWELL_MS = 15_000;

const MIN_ROUND_TRIPS = 4;
const KEPT_ROUND_TRIPS = 8;
/** Smaller transfers finish within the first round trips and say nothing about speed. */
const MIN_TRANSFER_BYTES = 48 * 1024;
const KEPT_TRANSFERS = 4;
/** A speed measured longer ago than this no longer holds a judgement. */
const TRANSFER_MAX_AGE_MS = 5 * 60_000;

/** Overlapping downloads share the link, so they are measured as one transfer. */
interface Transfer {
  start: number;
  end: number;
  bytes: number;
}

const speedOf = (transfer: Transfer) =>
  (transfer.bytes * 8_000) / Math.max(1, transfer.end - transfer.start);
const middle = (values: readonly number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** Judges one link from request timings; times are on the timings' own clock. */
export class LinkEstimator {
  private roundTrips: number[] = [];
  private transfers: Transfer[] = [];
  private slow: SlowLinkReason | null = null;
  private judged = false;
  private changedAt = 0;
  private disagreesSince: number | null = null;

  /** The measured reason the link counts as slow, or null. */
  current(): SlowLinkReason | null {
    return this.slow;
  }

  /** The device moved to another network: judge it by its own requests. */
  reset(): void {
    this.roundTrips = [];
    this.transfers = [];
    this.disagreesSince = null;
  }

  add(timings: readonly LinkTiming[], now: number): void {
    for (const timing of timings) this.record(timing);
    this.transfers = this.transfers.filter((entry) => now - entry.end <= TRANSFER_MAX_AGE_MS);
    this.judge(now);
  }

  private record({ requestStart, responseStart, responseEnd, transferSize }: LinkTiming): void {
    // Zeros mean a cached file, or another origin that hides its timings.
    if (!(requestStart > 0 && responseStart > requestStart) || !(transferSize > 0)) return;
    this.roundTrips = [...this.roundTrips, responseStart - requestStart].slice(-KEPT_ROUND_TRIPS);
    const last = this.transfers.at(-1);
    if (last && responseStart <= last.end) {
      last.start = Math.min(last.start, responseStart);
      last.end = Math.max(last.end, responseEnd);
      last.bytes += transferSize;
      return;
    }
    // A finished transfer too small to say anything makes room for the next.
    if (last && last.bytes < MIN_TRANSFER_BYTES) this.transfers.pop();
    this.transfers.push({ start: responseStart, end: responseEnd, bytes: transferSize });
    this.transfers = this.transfers.slice(-KEPT_TRANSFERS);
  }

  private judge(now: number): void {
    const speeds = this.transfers
      .filter((transfer) => transfer.bytes >= MIN_TRANSFER_BYTES)
      .map(speedOf);
    const measured = this.roundTrips.length >= MIN_ROUND_TRIPS;
    if (!measured && speeds.length === 0) return;
    // A busy server only ever adds time, so the best measurement is the link's.
    const bestRoundTrip = measured ? Math.min(...this.roundTrips) : null;
    const bestSpeed = speeds.length > 0 ? Math.max(...speeds) : null;
    let slowNow: SlowLinkReason | null = null;
    if (bestRoundTrip !== null && bestRoundTrip >= SLOW_ROUND_TRIP_MS) {
      slowNow = { kind: "round-trip", roundTripMs: bestRoundTrip };
    } else if (bestSpeed !== null && bestSpeed <= SLOW_BITS_PER_SECOND) {
      slowNow = { kind: "throughput", bitsPerSecond: bestSpeed };
    }
    const fastNow =
      measured &&
      middle(this.roundTrips) <= FAST_ROUND_TRIP_MS &&
      (speeds.length === 0 || middle(speeds) >= FAST_BITS_PER_SECOND);

    if (!this.judged) {
      // The first judgement is made at once: idle preloads are about to start.
      this.judged = true;
      this.slow = slowNow;
      this.changedAt = now;
      return;
    }
    if (this.slow ? !fastNow : !slowNow) {
      this.disagreesSince = null;
      // Still slow: keep the figure shown to the user current.
      if (this.slow && slowNow) this.slow = slowNow;
      return;
    }
    this.disagreesSince ??= now;
    if (now - this.disagreesSince < LINK_CHANGE_HOLD_MS) return;
    if (now - this.changedAt < LINK_CHANGE_DWELL_MS) return;
    this.slow = slowNow;
    this.changedAt = now;
    this.disagreesSince = null;
  }
}

interface NetworkInformationLike extends Partial<EventTarget> {
  saveData?: boolean;
  effectiveType?: string;
  /** The kind of network (Wi-Fi, cellular), where the browser says. */
  type?: string;
}

function browserConnection(): NetworkInformationLike | undefined {
  if (typeof navigator === "undefined") return undefined;
  return (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
}

let estimator = new LinkEstimator();
let dataSavingChosen = false;
let shown: SlowLinkReason | null = null;
const listeners = new Set<() => void>();

const sameReason = (a: SlowLinkReason | null, b: SlowLinkReason | null) =>
  a === b || JSON.stringify(a) === JSON.stringify(b);

/** Why this window treats its connection as slow, or null when it does not. */
export function slowLinkReason(): SlowLinkReason | null {
  const connection = browserConnection();
  let reason: SlowLinkReason | null;
  if (dataSavingChosen) reason = { kind: "setting" };
  // WebKit has no `navigator.connection`: the iOS app reports a cellular,
  // hotspot or Low Data Mode connection itself.
  else if (typeof window !== "undefined" && window.__orkestratorReducedDataUse === true)
    reason = { kind: "device" };
  else if (
    connection?.saveData === true ||
    connection?.effectiveType === "slow-2g" ||
    connection?.effectiveType === "2g"
  )
    reason = { kind: "browser" };
  else reason = estimator.current();
  // One object per answer, so React sees a change only when there is one.
  if (!sameReason(shown, reason)) shown = reason;
  return shown;
}

export function isSlowLink(): boolean {
  return slowLinkReason() !== null;
}

/**
 * Lets each subscribed component compare what it shows with the reason now.
 * `shown` cannot tell: any `isSlowLink()` call since may have moved it.
 */
function announce(): void {
  for (const listener of listeners) listener();
}

/**
 * Hears the iOS app set `window.__orkestratorReducedDataUse`. It assigns the
 * flag and sends no event, so the flag becomes a property that announces a new
 * value. The returned stop makes it a plain one again.
 */
function watchDeviceReport(): () => void {
  let reported = window.__orkestratorReducedDataUse;
  Object.defineProperty(window, "__orkestratorReducedDataUse", {
    configurable: true,
    enumerable: true,
    get: () => reported,
    set: (value: boolean | undefined) => {
      reported = value;
      announce();
    },
  });
  return () => {
    Object.defineProperty(window, "__orkestratorReducedDataUse", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: reported,
    });
  };
}

/** The user's own data saving setting (`startDataSavingReadPolicy`). */
export function setDataSavingChosen(chosen: boolean): void {
  dataSavingChosen = chosen;
  announce();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** {@link slowLinkReason} for a component that shows it. */
export function useSlowLinkReason(): SlowLinkReason | null {
  return useSyncExternalStore(subscribe, slowLinkReason, () => null);
}

/** The app's own small requests and its static files; never the event stream. */
function isMeasured({ name }: LinkTiming): boolean {
  return name.includes("/__orkestrator/invoke") || name.includes("/assets/");
}

/** Judges the window's connection from its requests until the returned stop is called. */
export function startLinkQuality(): () => void {
  estimator = new LinkEstimator();
  const measure = (entries: PerformanceEntryList) => {
    const timings = (entries as PerformanceResourceTiming[]).filter(isMeasured);
    if (timings.length > 0) estimator.add(timings, performance.now());
    announce();
  };
  const networkChanged = () => {
    estimator.reset();
    announce();
  };
  const connection = browserConnection();
  let networkType = connection?.type;
  // Chromium fires this for each new estimate of the same network too, most
  // often while the link is changing: only another network starts over.
  const connectionChanged = () => {
    if (connection?.type === networkType) return announce();
    networkType = connection?.type;
    networkChanged();
  };
  const stopWatchingDevice = watchDeviceReport();
  connection?.addEventListener?.("change", connectionChanged);
  window.addEventListener("online", networkChanged);
  let observer: PerformanceObserver | null = null;
  if (typeof PerformanceObserver === "function") {
    observer = new PerformanceObserver((list) => measure(list.getEntries()));
    observer.observe({ type: "resource" });
    // The files this page started with, before any idle preload is considered.
    measure(performance.getEntriesByType("resource"));
  }
  return () => {
    observer?.disconnect();
    connection?.removeEventListener?.("change", connectionChanged);
    stopWatchingDevice();
    window.removeEventListener("online", networkChanged);
    estimator = new LinkEstimator();
    announce();
  };
}
