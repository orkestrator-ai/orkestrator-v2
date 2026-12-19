import {
  reportFields,
  timingCommand,
  type ClientReport,
  type OpenReport,
  type TabTiming,
} from "@orkestrator/protocol/open-timing";
import { createLogger } from "@/lib/logger";
import { createUuid } from "./uuid";

const log = createLogger("web.environment");
function publish(report: ClientReport) {
  const fields = reportFields(report);
  if (!fields) return;
  log.info("tabs" in report ? "open.complete" : "transcript.changes", fields);
  try {
    void globalThis.window?.orkestrator?.window?.recordOpenTiming?.(report).catch(() => undefined);
  } catch {
    /* An older or closing host may have no receiver. */
  }
}

// One foreground selection per renderer. Keys stay in memory only.
let current: Visit | undefined;
const sizes = new WeakMap<object, number>();
// When each answer reached this renderer, so a read applied later (an early
// read waiting for adoption) still reports when it actually answered.
const arrivals = new WeakMap<object, number>();
export function measuredAnswerBytes(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  if (current && !current.done && value && typeof value === "object") {
    sizes.set(value, bytes);
    arrivals.set(value, performance.now());
  }
  return bytes;
}
export function inheritAnswerSize(part: object, response: object) {
  if (!current || current.done) return;
  const size = sizes.get(response);
  if (size !== undefined) sizes.set(part, size);
  const at = arrivals.get(response);
  if (at !== undefined) arrivals.set(part, at);
}
const length = (value: unknown) => (Array.isArray(value) ? value.length : 0);
interface Counter {
  push: number;
  backstop: number;
  dirty: boolean;
  last: number;
  pending?: ReturnType<typeof setTimeout>;
}
class Visit {
  readonly start = performance.now();
  readonly report: OpenReport = { openId: createUuid(), durationMs: 0, tabs: [] };
  readonly panes = new Map<string, TabTiming>();
  // Visible agent tabs whose code is still loading; the open waits for them.
  private readonly expected = new Set<string>();
  // Cumulative per pane for the whole visit, across tab reactivations.
  readonly counters = new Map<number, Counter>();
  pendingHistory = 0;
  private deadline: ReturnType<typeof setTimeout>;
  private lastStage?: number;
  private settledAt?: string;
  private quiet?: ReturnType<typeof setTimeout>;
  done = false;
  constructor(
    readonly owner: object,
    public node: string,
    readonly environment: string,
    command: boolean,
  ) {
    if (command) {
      this.report.route = "command";
      this.report.scopeMs = 0;
    }
    globalThis.window?.addEventListener?.("pagehide", this.onHide);
    this.deadline = setTimeout(() => this.finish(), 60000);
    this.deadline.unref?.();
  }
  elapsed() {
    return Math.round(performance.now() - this.start);
  }
  offset(at: number | undefined) {
    return at === undefined ? this.elapsed() : Math.max(0, Math.round(at - this.start));
  }
  private onHide = () => this.finish();
  finish() {
    if (this.done) return;
    this.done = true;
    globalThis.window?.removeEventListener?.("pagehide", this.onHide);
    clearTimeout(this.deadline);
    clearTimeout(this.quiet);
    this.report.durationMs = this.lastStage ?? this.elapsed();
    publish(this.report);
  }
  /** The latest recorded stage offset: the open's duration once it settles. */
  private latestStage() {
    const r = this.report;
    let latest = Math.max(r.scopeMs ?? 0, r.layoutMs ?? 0, r.dependenciesMs ?? 0, r.mountedMs ?? 0);
    for (const t of r.tabs)
      latest = Math.max(
        latest,
        t.establishedMs ?? 0,
        t.answerMs ?? 0,
        t.paintedMs ?? 0,
        t.unlockedMs ?? 0,
        t.historyMs ?? 0,
      );
    return latest;
  }
  settle() {
    if (this.done || this.report.mountedMs === undefined) return;
    if (
      this.pendingHistory ||
      Array.from(this.expected).some((id) => !this.panes.has(id)) ||
      this.report.tabs.some(
        (t) =>
          t.unlockedMs === undefined ||
          t.establishedMs === undefined ||
          (t.paintedMs === undefined &&
            (t.source !== undefined || (!t.held && t.answerMs === undefined))),
      )
    ) {
      clearTimeout(this.quiet);
      this.quiet = undefined;
      this.lastStage = undefined;
      this.settledAt = undefined;
      return;
    }
    // A render that advanced no stage must not move the quiet timer or the
    // duration: only a new stage restarts it.
    const stage = this.latestStage();
    const key = stage + ":" + this.report.tabs.length;
    if (this.quiet && key === this.settledAt) return;
    clearTimeout(this.quiet);
    this.settledAt = key;
    this.lastStage = stage;
    this.quiet = setTimeout(() => this.finish(), 1000);
    this.quiet.unref?.();
  }
  /** Visible agent tabs whose code is still loading. */
  get waitingFor() {
    return this.expected.size;
  }
  /** A visible agent tab is mounting; the open waits for it (up to the deadline). */
  expect(id: string) {
    if (this.done || this.expected.size >= 22) return () => undefined;
    this.expected.add(id);
    this.settle();
    return () => {
      if (!this.expected.delete(id)) return;
      this.settle();
    };
  }
  tab(id: string, platform: string, held: boolean, visibleRows = 0) {
    let t = this.panes.get(id);
    if (!t && this.panes.size < 22) {
      t = { platform, held };
      // Rows already on screen when the tab joined the open are retained.
      // Rows that arrive later carry the source of the answer that brought them.
      if (visibleRows > 0) t.source = "retained";
      this.panes.set(id, t);
      this.report.tabs.push(t);
    }
    return t;
  }
  answer(id: string, update: unknown, seed: boolean) {
    // Timing must never break transcript application: read only the members
    // the status promises, and swallow anything unexpected.
    try {
      const t = this.panes.get(id);
      if (!t || this.done || !update || typeof update !== "object") return;
      if (t.answerMs !== undefined && t.source) return;
      const u = update as { status?: unknown; value?: unknown; delta?: unknown };
      const status = typeof u.status === "string" ? u.status : undefined;
      const value =
        status === "snapshot" && u.value && typeof u.value === "object"
          ? (u.value as { messages?: unknown; freshness?: unknown })
          : undefined;
      const delta =
        status === "delta" && u.delta && typeof u.delta === "object"
          ? (u.delta as { messageUpserts?: unknown; messagePatches?: unknown })
          : undefined;
      const rows = value
        ? length(value.messages)
        : length(delta?.messageUpserts) + length(delta?.messagePatches);
      if (t.answerMs === undefined) {
        t.status = status;
        t.answerMs = this.offset(arrivals.get(update));
        t.rows = rows;
        t.bytes = sizes.get(update);
      }
      if (!t.source && value && length(value.messages))
        t.source = seed ? "seed" : value.freshness === "cached" ? "preview" : "provider";
      else if (!t.source && delta && length(delta.messageUpserts)) t.source = "provider";
      this.settle();
    } catch {
      /* A malformed answer is the transcript path's to report, not timing's. */
    }
  }
  counter(pane: number) {
    let c = this.counters.get(pane);
    if (!c) {
      c = { push: 0, backstop: 0, dirty: false, last: -Infinity };
      this.counters.set(pane, c);
    }
    return c;
  }
  flushCounter(pane: number) {
    const c = this.counters.get(pane);
    if (!c) return;
    clearTimeout(c.pending);
    c.pending = undefined;
    if (!c.dirty) return;
    c.dirty = false;
    c.last = performance.now();
    publish({ openId: this.report.openId, pane, push: c.push, backstop: c.backstop });
  }
  flushCounters() {
    for (const pane of Array.from(this.counters.keys())) this.flushCounter(pane);
  }
}
function sameVisit(selection: { nodeId: string; environmentId: string | null } | null) {
  return (
    !!current &&
    !current.done &&
    !!selection?.environmentId &&
    current.node === selection.nodeId &&
    current.environment === selection.environmentId
  );
}
export function selectVisit(
  owner: object,
  selection: { nodeId: string; environmentId: string | null } | null,
  command: boolean,
) {
  // Metadata on the same selection (a project home, say) is not a new open.
  if (sameVisit(selection)) return;
  current?.finish();
  current?.flushCounters();
  current = undefined;
  if (selection?.environmentId)
    current = new Visit(owner, selection.nodeId, selection.environmentId, command);
}
export function closeVisit(owner: object) {
  if (current?.owner === owner) {
    current.finish();
    current.flushCounters();
    current = undefined;
  }
}
export function visit(node: string, environment: unknown) {
  return current && !current.done && current.node === node && current.environment === environment
    ? current
    : undefined;
}
export function renameVisit(owner: object, former: string, node: string) {
  if (current?.owner === owner && current.node === former) current.node = node;
}
export function scopeVisitId(node: string) {
  return current && !current.done && current.node === node ? current.report.openId : undefined;
}
const routes = new WeakMap<object, () => unknown>();
export function rememberRoute(client: object, read: () => unknown) {
  routes.set(client, read);
}
export function retainedRoute(client: object) {
  try {
    return routes.get(client)?.();
  } catch {
    return undefined;
  }
}
export function scopeReady(node: string, route?: unknown) {
  if (!current || current.done || current.node !== node) return;
  current.report.scopeMs ??= current.elapsed();
  if (route === "relay" || route === "direct") current.report.route = route;
}
export function visitId(node: string, command: string, args?: Readonly<Record<string, unknown>>) {
  if (!current || current.done || !timingCommand(command)) return;
  return visit(node, args?.environmentId)?.report.openId;
}
/**
 * Counts how a visible tab learned of transcript changes. The open and pane
 * are resolved when a change is counted, so a tab that registers its pane
 * late (hidden by layout at first) still joins its open; a change from a
 * tab with no registered pane is not published under an invented identity.
 * Counts accumulate per open and pane, so each sample is a running total.
 */
export function updateCounter(node: string, environment: string, tab: string) {
  const resolve = () => {
    const v = current?.node === node && current.environment === environment ? current : undefined;
    const pane = v ? Array.from(v.panes.keys()).indexOf(tab) : -1;
    return v && pane >= 0 ? { v, pane } : undefined;
  };
  return {
    flush() {
      const at = resolve();
      at?.v.flushCounter(at.pane);
    },
    change(kind: "push" | "backstop") {
      const at = resolve();
      if (!at) return;
      const c = at.v.counter(at.pane);
      c[kind]++;
      c.dirty = true;
      if (c.pending) return;
      const remaining = 60000 - (performance.now() - c.last);
      if (remaining <= 0) at.v.flushCounter(at.pane);
      else {
        c.pending = setTimeout(() => at.v.flushCounter(at.pane), remaining);
        c.pending.unref?.();
      }
    },
  };
}
/** Expect a visible agent tab whose code is loading; returns its release. */
export function expectTab(node: string, environment: unknown, tab: string) {
  return visit(node, environment)?.expect(tab) ?? (() => undefined);
}
