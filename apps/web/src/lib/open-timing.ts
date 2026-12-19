import { createUuid } from "./uuid";
import {
  reportFields,
  timingCommand,
  type ClientReport,
  type OpenReport,
  type TabTiming,
  type UpdateReport,
} from "@orkestrator/protocol/open-timing";
import { createLogger } from "@/lib/logger";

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
export function measuredAnswerBytes(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  if (current && !current.done && value && typeof value === "object") sizes.set(value, bytes);
  return bytes;
}
export function inheritAnswerSize(part: object, response: object) {
  if (!current || current.done) return;
  const size = sizes.get(response);
  if (size !== undefined) sizes.set(part, size);
}
class Visit {
  readonly start = performance.now();
  readonly report: OpenReport = { openId: createUuid(), durationMs: 0, tabs: [] };
  readonly panes = new Map<string, TabTiming>();
  pendingHistory = 0;
  private deadline: ReturnType<typeof setTimeout>;
  private lastStage?: number;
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
  settle() {
    if (this.done || this.report.mountedMs === undefined) return;
    clearTimeout(this.quiet);
    this.lastStage = undefined;
    if (
      this.pendingHistory ||
      this.report.tabs.some(
        (t) =>
          t.unlockedMs === undefined ||
          t.establishedMs === undefined ||
          (t.paintedMs === undefined &&
            (t.source !== undefined || (!t.held && t.answerMs === undefined))),
      )
    )
      return;
    this.lastStage = this.elapsed();
    this.quiet = setTimeout(() => this.finish(), 1000);
    this.quiet.unref?.();
  }
  tab(id: string, platform: string, held: boolean) {
    let t = this.panes.get(id);
    if (!t && this.panes.size < 22) {
      t = { platform, held };
      this.panes.set(id, t);
      this.report.tabs.push(t);
    }
    return t;
  }
  answer(
    id: string,
    update: {
      status: string;
      delta?: { messageUpserts: readonly unknown[]; messagePatches?: readonly unknown[] };
      value?: { messages: readonly unknown[]; freshness?: string };
    },
    seed: boolean,
  ) {
    const t = this.panes.get(id);
    if (!t || this.done) return;
    if (t.answerMs !== undefined && t.source) return;
    if (t.answerMs === undefined) {
      t.status = update.status;
      t.answerMs = this.elapsed();
      t.rows =
        update.value?.messages.length ??
        (update.delta?.messageUpserts.length ?? 0) + (update.delta?.messagePatches?.length ?? 0);
      t.bytes = sizes.get(update);
    }
    if (!t.source && update.value?.messages.length)
      t.source = seed ? "seed" : update.value.freshness === "cached" ? "preview" : "provider";
    this.settle();
  }
}
export function selectVisit(
  owner: object,
  selection: { nodeId: string; environmentId: string | null } | null,
  command: boolean,
) {
  current?.finish();
  current = undefined;
  if (selection?.environmentId)
    current = new Visit(owner, selection.nodeId, selection.environmentId, command);
}
export function closeVisit(owner: object) {
  if (current?.owner === owner) {
    current.finish();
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
export function updateCounter(node: string, environment: string, tab: string) {
  const v = current?.node === node && current.environment === environment ? current : undefined;
  const pane = v ? [...v.panes.keys()].indexOf(tab) : -1;
  const report: UpdateReport = {
    openId: pane >= 0 ? v!.report.openId : createUuid(),
    pane: Math.max(0, pane),
    push: 0,
    backstop: 0,
  };
  let dirty = false;
  let last = -Infinity;
  let pending: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    clearTimeout(pending);
    pending = undefined;
    if (!dirty) return;
    dirty = false;
    last = performance.now();
    publish({ ...report });
  }
  return {
    flush,
    change(kind: "push" | "backstop") {
      report[kind]++;
      dirty = true;
      if (pending) return;
      const remaining = 60000 - (performance.now() - last);
      if (remaining <= 0) flush();
      else {
        pending = setTimeout(flush, remaining);
        pending.unref?.();
      }
    },
  };
}
