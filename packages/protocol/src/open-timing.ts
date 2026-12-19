// Only fixed command names cross the diagnostics boundary, even for refused requests.
const commands = new Set([
  "open_environment",
  "get_projects",
  "get_environments",
  "get_config",
  "list_multi_review_workflows",
  "get_multi_review_workflow",
  "get_build_pipeline",
  "list_build_pipelines",
  "get_build_pipeline_worker_transcript",
  "get_multi_review_reviewer_transcript",
  "get_native_agent_sync_capabilities",
  "get_pane_layout",
  "get_sessions_by_environment",
  "get_native_agent_session",
  "get_native_agent_projection",
  "ensure_native_agent_session",
  "adopt_native_agent_session",
  "get_native_agent_transcript_update",
  "get_native_agent_session_state_update",
  "get_native_agent_live_update",
  "get_native_agent_message_page",
  "get_native_agent_discovery_update",
]);
export function timingCommand(command: string) {
  return commands.has(command) ? command : undefined;
}
const COMMAND_NAME = /^[a-z][a-z0-9_]{1,79}$/;
/**
 * A label for a desktop or relay timing sample. The fixed read list always
 * names itself; any other command is named only once the backend's own
 * registry answered it (`answered`), so a fabricated name never becomes a
 * label. Callers outside that rule use `timingCommand`.
 */
export function answeredCommand(command: string, answered: boolean) {
  return timingCommand(command) ?? (answered && COMMAND_NAME.test(command) ? command : undefined);
}
/** True for a name `answeredCommand` could have produced. */
export function isTimingLabel(command: string) {
  return COMMAND_NAME.test(command);
}
export function timingId(value: unknown) {
  return typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
    ? value
    : undefined;
}
export const READ_THRESHOLD_MS = 150;

export interface TabTiming {
  platform: string;
  held: boolean;
  establishment?: "adopt" | "ensure" | "retained";
  establishedMs?: number;
  source?: "seed" | "provider" | "preview" | "retained";
  paintedMs?: number;
  unlockedMs?: number;
  historyMs?: number;
  answerMs?: number;
  status?: string;
  rows?: number;
  bytes?: number;
}
export interface OpenReport {
  openId: string;
  route?: "command" | "direct" | "relay";
  scopeMs?: number;
  layout?: "prefetch" | "read" | "retained" | "failed";
  layoutMs?: number;
  dependenciesMs?: number;
  mountedMs?: number;
  durationMs: number;
  tabs: TabTiming[];
}
export interface UpdateReport {
  openId: string;
  pane: number;
  push: number;
  backstop: number;
}
export type ClientReport = OpenReport | UpdateReport;

const numberField = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
function label(value: unknown, allowed: string[]) {
  return typeof value === "string" && allowed.includes(value) ? value : undefined;
}
// Reconstruct on both sides of IPC. Never forward renderer-supplied fields,
// including arbitrary nested fields in the per-pane payload.
export function reportFields(input: unknown) {
  if (!input || typeof input !== "object") return;
  const r = input as ClientReport;
  const openId = timingId(r.openId);
  if (!openId) return;
  if (!("tabs" in r))
    return {
      openId,
      pane: numberField(r.pane),
      push: numberField(r.push),
      backstop: numberField(r.backstop),
    };
  if (!Array.isArray(r.tabs)) return;
  const fields: Record<string, string | number | undefined> = {
    openId,
    selectionMs: 0,
    route: label(r.route, ["command", "direct", "relay"]),
    scopeMs: numberField(r.scopeMs),
    layout: label(r.layout, ["prefetch", "read", "retained", "failed"]),
    layoutMs: numberField(r.layoutMs),
    dependenciesMs: numberField(r.dependenciesMs),
    mountedMs: numberField(r.mountedMs),
    durationMs: numberField(r.durationMs),
    panes: r.tabs.length,
  };
  for (const [index, t] of r.tabs.slice(0, 22).entries()) {
    if (!t || typeof t !== "object") continue;
    fields["pane" + index] = JSON.stringify({
      platform: label(t.platform, [
        "claude",
        "codex",
        "opencode",
        "pi",
        "grok",
        "cursor",
        "antigravity",
      ]),
      held: t.held === true,
      establishment: label(t.establishment, ["adopt", "ensure", "retained"]),
      establishedMs: numberField(t.establishedMs),
      source: label(t.source, ["retained", "seed", "provider", "preview"]),
      paintedMs: numberField(t.paintedMs),
      unlockedMs: numberField(t.unlockedMs),
      historyMs: numberField(t.historyMs),
      answerMs: numberField(t.answerMs),
      status: label(t.status, ["snapshot", "delta", "unchanged", "missing", "unavailable"]),
      rows: numberField(t.rows),
      bytes: numberField(t.bytes),
    });
  }
  return fields;
}
