/**
 * The environment-switch mode of the interaction timing harness
 * (`mise run timing:interactions -- --environment-switch`, ui-performance
 * 3001; docs/development/interaction-timing.md#environment-switch-mode).
 *
 * Three local fixture environments share one shape: two terminal tabs, two
 * Claude tabs and a file tab, in three panes. Each run is a fresh page load
 * that visits them in the order A, B, A, C, A and records, per switch:
 *
 * - the time from the click to the frame that showed each of the sidebar
 *   highlight, the incoming tab bar, its terminal, its agent tab and its file
 *   tab, and the latest of those ("last paint");
 * - in B, the first row of a saved chat whose bridge was stopped before the click;
 * - the backend reads the page sent from the click until the switch settled,
 *   by command name;
 * - for a switch back to A, whether A's terminal kept the scroll position the
 *   run left it at;
 * - the renderer's heap and DOM size after collecting garbage, with one, two
 *   and three environments visited.
 *
 * With `--focused-tabs` (to-do 8373 task 1) two more fixture environments of
 * the same shape take part: D, whose saved focus is its first Claude tab, and
 * E, whose saved focus is its file tab. A, B and C focus their first
 * terminal. Each run then continues A, D, A, E, A, so a first visit with each
 * kind of focused tab is measured on the same page, link and attribution.
 *
 * It then follows the inactive-environment path once: start terminal and
 * agent output in A, switch away until both finish, return, reload. With D
 * present, two more page loads type, or type and send, before D has connected.
 *
 * Only fixture strings, command names and numbers are read or reported.
 */
import {
  expect,
  type BrowserContext,
  type CDPSession,
  type Page,
  type Route,
} from "@playwright/test";
import { timeInteraction, type ResultCondition } from "./interaction-timing-probe";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { isNodeReadCommand } from "@orkestrator/protocol/command-nodes";
import { median, type InteractionSample } from "./interaction-timing-reducer";
import {
  assistantRow,
  hasCompleteStream,
  provisionalUserRow,
  submittedUserRow,
} from "./interaction-timing-samples";
import {
  buildWaterfall,
  chainTo,
  requestSubject,
  sessionIdsIn,
  type WaterfallEntry,
} from "./request-waterfall";
import type { FocusedVisitEvent } from "../../apps/web/src/lib/focused-visit-trace";
import { invokeRequestBody } from "./invoke-request";

type TimedFocusedVisitEvent = FocusedVisitEvent & { at: number };

declare global {
  interface Window {
    __focusedVisitEvents?: TimedFocusedVisitEvent[];
  }
}

interface AgentPaintTrace {
  events: readonly TimedFocusedVisitEvent[];
  layout: Extract<TimedFocusedVisitEvent, { kind: "layout" }> | null;
  state: Extract<TimedFocusedVisitEvent, { kind: "state" }> | null;
  /**
   * What the tab's connection was in the composer's first frame. Saved rows
   * bring the composer up while the state read is still out, so `connecting`
   * is as valid as `connected`: a send is held until the state read lands.
   */
  composerFrame: "connected" | "connecting" | "failed" | null;
  /** The commit the composer painted with, or else the first one after it within the time limit. */
  connectedAt: number | null;
  /** The connection failed after the composer's frame and before `connectedAt`. */
  failedBeforeConnection: boolean;
  /** Saved rows or state of the established session were accepted before the composer's frame. */
  projectionBeforePaint: boolean;
  /** An ensure or adopt was answered before both the composer's frame and the connection. */
  establishedFirst: boolean;
  /** First projection supplying the matching identity for a refresh that ran beside adoption. */
  priorProjection: Extract<TimedFocusedVisitEvent, { kind: "projection" }> | null;
  /** Request waves up to `connectedAt`, whichever of it and the composer came first. */
  dependentRoundTrips: number | null;
  /** A successful establishment explicitly awaited by the state read's refresh. */
  awaitedEstablishment: Extract<TimedFocusedVisitEvent, { kind: "ensure" | "adopt" }> | null;
}

/** The layout can be prefetched before the first click, even during page startup. */
export async function installAgentPaintTrace(context: BrowserContext, environmentId: string) {
  await context.addInitScript(
    ({ environmentId, tabId }) => {
      const events: TimedFocusedVisitEvent[] = [];
      window.__focusedVisitTrace = {
        environmentId,
        tabId,
        layoutReads: new WeakMap(),
        record(event) {
          if (events.length < 128) events.push({ ...event, at: performance.now() });
        },
      };
      window.__focusedVisitEvents = events;
    },
    { environmentId, tabId: switchFocusedTab("d") },
  );
}

/**
 * Waits for the agent's connection for what is left of the switch's time
 * limit, which runs from the click. The parts can all paint before the state
 * read lands. A connection that never comes is a fault `agentPaintFaults`
 * names, not an error here.
 */
async function waitForAgentConnection(page: Page, inputEpochMs: number, timeoutMs: number) {
  const remainingMs = Math.ceil(inputEpochMs + timeoutMs - Date.now());
  // Playwright reads a timeout of 0 as no limit.
  if (remainingMs <= 0) return;
  await page
    .waitForFunction(
      () => {
        const last = window.__focusedVisitEvents?.findLast(({ kind }) => kind === "connection");
        return last?.kind === "connection" && last.connected;
      },
      undefined,
      { timeout: remainingMs },
    )
    .catch((error: unknown) => {
      if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
    });
}

async function readAgentPaintTrace(
  page: Page,
  inputEpochMs: number,
  paintMs: number | null,
  timeoutMs: number,
) {
  await waitForAgentConnection(page, inputEpochMs, timeoutMs);
  const events = await page.evaluate((input) => {
    const inputAt = input - performance.timeOrigin;
    const relative = (at: number) => at - inputAt;
    const events = window.__focusedVisitEvents ?? [];
    delete window.__focusedVisitEvents;
    delete window.__focusedVisitTrace;
    return events.map((event): TimedFocusedVisitEvent => ({
      ...event,
      at: relative(event.at),
      ...("startedAt" in event && { startedAt: relative(event.startedAt) }),
      ...("answeredAt" in event && { answeredAt: relative(event.answeredAt) }),
      ...("establishedAt" in event && event.establishedAt !== undefined
        ? { establishedAt: relative(event.establishedAt) }
        : {}),
      ...(event.kind === "projection" && { acceptedAt: relative(event.acceptedAt) }),
      ...(event.kind === "state" && event.projectionAt !== undefined
        ? { projectionAt: relative(event.projectionAt) }
        : {}),
    }));
  }, inputEpochMs);
  return agentPaintDependencies(events, paintMs, timeoutMs);
}

/** `limitMs`: the switch's time limit from the input. A later connection does not count. */
export function agentPaintDependencies(
  events: readonly TimedFocusedVisitEvent[],
  paintMs: number | null,
  limitMs: number,
) {
  const beforePaint = events.filter(({ at }) => paintMs !== null && at <= paintMs);
  const atPaint = beforePaint.findLast((event) => event.kind === "connection");
  const composerFrame =
    atPaint?.kind !== "connection"
      ? null
      : atPaint.connected
        ? "connected"
        : atPaint.failed
          ? "failed"
          : "connecting";
  const paintedAt = paintMs ?? -Infinity;
  const afterPaint = events.filter(({ at }) => at > paintedAt && at <= limitMs);
  const connection =
    composerFrame === "connected"
      ? atPaint
      : afterPaint.find((event) => event.kind === "connection" && event.connected);
  const connectedAt = connection?.at ?? null;
  const failedBeforeConnection =
    composerFrame !== "connected" &&
    afterPaint.some(
      (event) =>
        event.kind === "connection" && event.failed && event.at <= (connectedAt ?? limitMs),
    );
  const gating =
    connectedAt === null
      ? beforePaint
      : events.filter(({ at }) => at <= Math.max(paintedAt, connectedAt));
  const state = gating.findLast(
    (event) => event.kind === "state" && connectedAt !== null && event.at <= connectedAt,
  );
  const layout = beforePaint.find((event) => event.kind === "layout");
  const priorProjection =
    state?.kind === "state"
      ? gating.find(
          (event) =>
            event.kind === "projection" &&
            event.acceptedAt === state.projectionAt &&
            event.acceptedAt <= state.startedAt,
        )
      : undefined;
  const firstRead =
    priorProjection?.kind === "projection"
      ? priorProjection
      : state?.kind === "state"
        ? state
        : null;
  const awaitedEstablishment = firstRead
    ? gating.find(
        (event) =>
          (event.kind === "ensure" || event.kind === "adopt") &&
          event.answeredAt === firstRead.establishedAt &&
          (firstRead.command === "open_environment" || event.answeredAt <= firstRead.startedAt),
      )
    : undefined;
  // The fixture mounts from its saved layout. A layout answer already available
  // at input contributes no round-trip wait to the measured switch.
  const dependentRoundTrips =
    layout &&
    awaitedEstablishment &&
    "startedAt" in awaitedEstablishment &&
    layout.answeredAt <= awaitedEstablishment.startedAt
      ? Number(layout.answeredAt > 0) +
        (firstRead?.command === "open_environment" ? 1 : 2) +
        Number(priorProjection !== undefined)
      : null;
  return {
    events,
    composerFrame,
    connectedAt,
    failedBeforeConnection,
    projectionBeforePaint: beforePaint.some(({ kind }) => kind === "projection"),
    establishedFirst: beforePaint.some(
      ({ kind, at }) =>
        (kind === "ensure" || kind === "adopt") && connectedAt !== null && at <= connectedAt,
    ),
    dependentRoundTrips,
    state: state?.kind === "state" ? state : null,
    priorProjection: priorProjection?.kind === "projection" ? priorProjection : null,
    awaitedEstablishment:
      awaitedEstablishment?.kind === "ensure" || awaitedEstablishment?.kind === "adopt"
        ? awaitedEstablishment
        : null,
    layout: layout ?? null,
  } satisfies AgentPaintTrace;
}

/**
 * What is wrong with a first visit's agent tab; empty when nothing is. The
 * composer and the connection may come in either order, but the connection
 * must come within the switch's time limit and without failing first, and a
 * composer that leads it needs a saved conversation behind it
 * (docs/architecture/native-transcripts.md, "The composer before the
 * connection").
 */
export function agentPaintFaults(trace: AgentPaintTrace | undefined): string[] {
  if (!trace) return ["no trace was recorded"];
  const faults: string[] = [];
  if (!trace.layout) faults.push("no layout answer before the composer");
  if (trace.composerFrame === null) faults.push("no connection was recorded before the composer");
  if (trace.composerFrame === "failed") faults.push("the composer painted on a failed connection");
  if (trace.composerFrame === "connecting" && !trace.projectionBeforePaint)
    faults.push("the composer painted before the connection without a saved conversation");
  // A failed frame is already named, and its error can be recorded again.
  if (trace.failedBeforeConnection && trace.composerFrame !== "failed")
    faults.push("the connection failed after the composer painted");
  if (trace.connectedAt === null)
    faults.push("no connection followed the composer within the time limit");
  else {
    if (!trace.state) faults.push("no accepted state read before the connection");
    if (!trace.establishedFirst)
      faults.push("no ensure or adopt before the composer and connection");
  }
  return faults;
}

export const SWITCH_ENVIRONMENT_KEYS = ["a", "b", "c"] as const;
/** The fixtures `--focused-tabs` adds: an agent-focused D and a file-focused E. */
export const FOCUSED_TAB_ENVIRONMENT_KEYS = ["d", "e"] as const;
export type SwitchEnvironmentKey =
  (typeof SWITCH_ENVIRONMENT_KEYS)[number] | (typeof FOCUSED_TAB_ENVIRONMENT_KEYS)[number];

/** Every fixture environment a run uses, in setup order. */
export function switchEnvironmentKeys(focusedTabs: boolean): SwitchEnvironmentKey[] {
  return focusedTabs
    ? [...SWITCH_ENVIRONMENT_KEYS, ...FOCUSED_TAB_ENVIRONMENT_KEYS]
    : [...SWITCH_ENVIRONMENT_KEYS];
}

/** Which tab a fixture saves as focused: the pane its layout's `activePaneId` names. */
export type SwitchFocus = "terminal" | "agent" | "file";

export function switchFocus(key: SwitchEnvironmentKey): SwitchFocus {
  return key === "d" ? "agent" : key === "e" ? "file" : "terminal";
}

/**
 * The focus kinds `open_environment` answers with a seed. Its request is
 * attributed to the focused tab only for these. For other focus kinds it has
 * no tab attribution. Add a kind here in the change
 * that builds its seed (to-do 8373 tasks 2 and 3).
 */
export const SEEDED_FOCUS_KINDS: ReadonlySet<SwitchFocus> = new Set(["terminal", "agent"]);

/** The file every fixture's file tab shows, relative to its worktree. */
export const SWITCH_FILE_PATH = "server.ts";

export const switchEnvironmentName = (key: SwitchEnvironmentKey) => `switch-${key}`;

/** Lines printed into each first terminal, so it has scrollback to scroll. */
export const FILL_LINES = 120;
const LATE_LINES = 12;
export const LAST_LATE_LINE = `SWLATE-${LATE_LINES}`;
const AGENT_STREAM_DELTAS = 40;
/** A switch has settled once no request was sent for this long after its last result. */
const READ_QUIET_MS = 1_500;
const READ_WINDOW_MAX_MS = 10_000;

export interface SwitchIds {
  key: SwitchEnvironmentKey;
  terminalsPane: string;
  agentsPane: string;
  filesPane: string;
  firstTerminal: string;
  secondTerminal: string;
  firstAgent: string;
  secondAgent: string;
  file: string;
}

export function switchIds(key: SwitchEnvironmentKey): SwitchIds {
  return {
    key,
    terminalsPane: `switch-${key}-terminals`,
    agentsPane: `switch-${key}-agents`,
    filesPane: `switch-${key}-files`,
    firstTerminal: `switch-${key}-t1`,
    secondTerminal: `switch-${key}-t2`,
    firstAgent: `switch-${key}-a1`,
    secondAgent: `switch-${key}-a2`,
    file: `switch-${key}-file`,
  };
}

/** The saved focus of a fixture: its pane (the layout's `activePaneId`) and that pane's tab. */
export function switchFocusedPane(key: SwitchEnvironmentKey): string {
  const ids = switchIds(key);
  const focus = switchFocus(key);
  return focus === "agent" ? ids.agentsPane : focus === "file" ? ids.filesPane : ids.terminalsPane;
}

export function switchFocusedTab(key: SwitchEnvironmentKey): string {
  const ids = switchIds(key);
  const focus = switchFocus(key);
  return focus === "agent" ? ids.firstAgent : focus === "file" ? ids.file : ids.firstTerminal;
}

/** Two terminals | (two Claude tabs over a file tab). */
export function switchLayout(
  environmentId: string,
  key: SwitchEnvironmentKey,
  activeAgent: "first" | "second" = "first",
  savedFirstSession?: string,
) {
  const ids = switchIds(key);
  const agent = (id: string, title: string, sessionId?: string) => ({
    id,
    type: "agent-native",
    displayTitle: title,
    nativeAgentData: {
      environmentId,
      platform: "claude",
      isLocal: true,
      ...(sessionId ? { sessionId } : {}),
    },
    ...(sessionId ? {} : { initialAgentModel: "haiku" }),
  });
  return {
    kind: "split",
    id: `switch-${key}-root`,
    direction: "horizontal",
    sizes: [50, 50],
    depth: 0,
    children: [
      {
        kind: "leaf",
        id: ids.terminalsPane,
        activeTabId: ids.firstTerminal,
        tabs: [
          { id: ids.firstTerminal, type: "plain" },
          { id: ids.secondTerminal, type: "plain" },
        ],
      },
      {
        kind: "split",
        id: `switch-${key}-right`,
        direction: "vertical",
        sizes: [60, 40],
        depth: 1,
        children: [
          {
            kind: "leaf",
            id: ids.agentsPane,
            activeTabId: activeAgent === "first" ? ids.firstAgent : ids.secondAgent,
            tabs: [
              agent(ids.firstAgent, "Switch agent 1", savedFirstSession),
              agent(ids.secondAgent, "Switch agent 2"),
            ],
          },
          {
            kind: "leaf",
            id: ids.filesPane,
            activeTabId: ids.file,
            tabs: [{ id: ids.file, type: "file", fileData: { filePath: SWITCH_FILE_PATH } }],
          },
        ],
      },
    ],
  };
}

/** The shell command that seeds a first terminal: a marker, then numbered fill lines. */
export function fillCommand(tabId: string): string {
  const marker = `SW-READY-${tabId}`;
  // Split arguments, so the command's own echo cannot satisfy a probe.
  // A neutral prompt keeps the user and host names out of key frames.
  return `PS1='$ '; printf '%s%s\\n' '${marker.slice(0, 6)}' '${marker.slice(6)}'; printf 'SWFILL-%03d\\n' $(seq 1 ${FILL_LINES})\n`;
}

export function lateOutputCommand(): string {
  return `clear; sleep 2; printf 'SWLATE-%02d\\n' $(seq 1 ${LATE_LINES})\n`;
}

const paneTab = (environmentId: string, paneId: string, tabId: string) =>
  ["pane-tab", environmentId, paneId, tabId].map((part) => encodeURIComponent(part)).join(":");

export const WINDOW_MARKER = "TIMINGWINDOW";
export const COLD_CHAT_MARKER = "Summarize the latest changes";
/** The cold agent visit's samples, in the order their conditions are timed. */
export const COLD_VISIT_MILESTONES = ["first saved row", "editable composer", "provisional row"];
export const CHAT_OPEN_MARKER = "TIMINGCHATOPENX";

const switchAgentTab = (environmentId: string, key: SwitchEnvironmentKey, tab: string) =>
  `[id="${paneTab(environmentId, switchIds(key).agentsPane, tab)}"]`;

function agentPanel(environmentId: string, key: SwitchEnvironmentKey, tab: string) {
  return `[role="tabpanel"][aria-labelledby="${paneTab(environmentId, switchIds(key).agentsPane, tab)}"]`;
}

function terminalRows(tabId: string): string {
  return `[data-terminal-tab-id="${tabId}"]:not(.opacity-0) .xterm-rows > div`;
}

/** What "the incoming environment has painted" means, part by part, in report order. */
export const SWITCH_PARTS = ["sidebar highlight", "tab bar", "terminal", "agent", "file"] as const;

export function switchConditions(
  environmentId: string,
  key: SwitchEnvironmentKey,
  agentTabId = switchIds(key).firstAgent,
): ResultCondition[] {
  const ids = switchIds(key);
  const panel = (pane: string, tab: string) =>
    `[role="tabpanel"][aria-labelledby="${paneTab(environmentId, pane, tab)}"]`;
  return [
    { selector: '[role="button"][aria-current="true"]', text: switchEnvironmentName(key) },
    { selector: `[id="${paneTab(environmentId, ids.terminalsPane, ids.firstTerminal)}"]` },
    { selector: terminalRows(ids.firstTerminal), text: "SWFILL" },
    {
      selector: `${panel(ids.agentsPane, agentTabId)} [data-testid="shared-native-compose-bar"] [role="textbox"]`,
    },
    { selector: `${panel(ids.filesPane, ids.file)} .monaco-editor .view-lines .view-line` },
  ];
}

/** Readiness, outside a timed switch. */
export async function waitForSwitchEnvironment(
  page: Page,
  environmentId: string,
  key: SwitchEnvironmentKey,
  agentTabId?: string,
) {
  for (const [index, condition] of switchConditions(environmentId, key, agentTabId).entries()) {
    const locator = page.locator(condition.selector);
    try {
      await expect(
        condition.text ? locator.filter({ hasText: condition.text }).first() : locator.first(),
      ).toBeVisible({ timeout: 180_000 });
    } catch (cause) {
      const error = new Error("Switch fixture did not become ready.", { cause });
      error.name = `SwitchFixtureNotReady (${SWITCH_PARTS[index]})`;
      throw error;
    }
  }
}

/** The fill line numbers the first terminal shows now, first and last, or null. */
export async function visibleFillRange(page: Page, tabId: string) {
  return page.evaluate((selector) => {
    const numbers: number[] = [];
    for (const row of Array.from(document.querySelectorAll(selector))) {
      const match = /SWFILL-(\d{3})/.exec(row.textContent ?? "");
      if (match) numbers.push(Number(match[1]));
    }
    return numbers.length ? { first: numbers[0]!, last: numbers.at(-1)! } : null;
  }, terminalRows(tabId));
}

/**
 * Whether the first terminal shows the end of its fill lines exactly once, in
 * order: what a full state snapshot paints, so a seed followed by its delta
 * (PL-5) must paint the same. An empty buffer fails the check.
 */
export async function fillTailConsistent(page: Page, tabId: string): Promise<boolean> {
  const numbers = await page.evaluate((selector) => {
    const found: number[] = [];
    for (const row of Array.from(document.querySelectorAll(selector))) {
      for (const match of (row.textContent ?? "").matchAll(/SWFILL-(\d{3})/g))
        found.push(Number(match[1]));
    }
    return found;
  }, terminalRows(tabId));
  return (
    numbers.at(-1) === FILL_LINES &&
    numbers.every((value, index) => index === 0 || value === numbers[index - 1]! + 1)
  );
}

/** Scrolls the first terminal into the middle of its fill lines. */
export async function scrollIntoFill(page: Page, tabId: string) {
  const terminal = page.locator(`[data-terminal-tab-id="${tabId}"]:not(.opacity-0) .xterm-screen`);
  await terminal.hover();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const range = await visibleFillRange(page, tabId);
    if (range && range.first > 20 && range.last < FILL_LINES - 5) return range;
    await page.mouse.wheel(0, range && range.first <= 20 ? 120 : -120);
    await page.waitForTimeout(60);
  }
  throw new Error("could not scroll the terminal into its fill lines");
}

export interface SwitchHeapReading {
  run: number;
  visited: number;
  usedHeapMiB: number;
  domNodes: number | null;
  /** Main document tree only. Excludes shadow trees and iframe documents. */
  mainDocumentDomNodes: number | null;
  jsEventListeners: number | null;
}

const COUNT_MAIN_DOCUMENT_NODES = `(() => {
  const walker = document.createTreeWalker(document, NodeFilter.SHOW_ALL);
  let count = 1;
  while (walker.nextNode()) count += 1;
  return count;
})()`;

export async function readHeap(cdp: CDPSession, run: number, visited: number) {
  await cdp.send("HeapProfiler.collectGarbage");
  const usage = (await cdp.send("Runtime.getHeapUsage")) as { usedSize: number };
  const { metrics } = (await cdp.send("Performance.getMetrics")) as {
    metrics: Array<{ name: string; value: number }>;
  };
  const metric = (name: string) => metrics.find((entry) => entry.name === name)?.value ?? null;
  const mainDocument = (await cdp
    .send("Runtime.evaluate", { expression: COUNT_MAIN_DOCUMENT_NODES, returnByValue: true })
    .catch(() => null)) as { result?: { value?: unknown } } | null;
  return {
    run,
    visited,
    usedHeapMiB: Math.round((usage.usedSize / 1024 ** 2) * 10) / 10,
    domNodes: metric("Nodes"),
    mainDocumentDomNodes:
      typeof mainDocument?.result?.value === "number" ? mainDocument.result.value : null,
    jsEventListeners: metric("JSEventListeners"),
  } satisfies SwitchHeapReading;
}

/** One gateway request, timed in Chromium, with its encoded transfer size. */
export interface RecordedRequest {
  at: number;
  command: string;
  subject: string | null;
  endAt: number | null;
  encodedBytes: number | null;
}

/** Records gateway commands without including request or response bodies in the report. */
export async function recordRequests(
  cdp: CDPSession,
  environments: SwitchRunContext["environments"],
) {
  const requests: RecordedRequest[] = [];
  const pending = new Map<string, { entry: RecordedRequest; timestamp: number }>();
  const aliases = new Map<string, string>();
  const keys = presentSwitchKeys(environments);
  const seededTabs = new Map(
    keys
      .filter((key) => SEEDED_FOCUS_KINDS.has(switchFocus(key)))
      .map((key) => [environments[key]!.id, switchFocusedTab(key)]),
  );
  const fileTabs = fileTabSubjects(environments, keys);

  cdp.on("Network.requestWillBeSent", ({ requestId, request, wallTime, timestamp }) => {
    const pathname = new URL(request.url).pathname;
    const stream = pathname.startsWith("/__orkestrator/events");
    if (!stream && !pathname.startsWith("/__orkestrator/invoke")) return;
    let command = stream ? "(event stream)" : "invoke";
    let subject: string | null = null;
    try {
      if (request.postData) {
        const body = JSON.parse(request.postData) as {
          command?: string;
          args?: { environmentId?: string };
        } | null;
        if (typeof body?.command === "string") command = body.command;
        // `open_environment` is about the focused tab only when it seeds it.
        subject =
          command === "open_environment"
            ? (seededTabs.get(body?.args?.environmentId ?? "") ?? null)
            : (requestSubject(body?.args, aliases) ?? fileTabs(body?.args));
      }
    } catch {
      // An unparseable body still counts, under its route.
    }
    const entry = { at: wallTime * 1000, command, subject, endAt: null, encodedBytes: null };
    requests.push(entry);
    if (!stream) pending.set(requestId, { entry, timestamp });
  });
  cdp.on("Network.loadingFailed", ({ requestId }) => {
    pending.delete(requestId);
  });
  cdp.on("Network.loadingFinished", ({ requestId, timestamp, encodedDataLength }) => {
    const record = pending.get(requestId);
    if (!record) return;
    pending.delete(requestId);
    const { entry } = record;
    entry.endAt = entry.at + (timestamp - record.timestamp) * 1000;
    entry.encodedBytes = encodedDataLength;
    const subject = entry.subject;
    if (!subject || encodedDataLength > 16_384 || entry.command === "open_environment") return;
    void cdp
      .send("Network.getResponseBody", { requestId })
      .then(({ body, base64Encoded }) => {
        if (base64Encoded || body.length > 16_384) return;
        const parsed = JSON.parse(body) as { result?: unknown } | null;
        for (const id of sessionIdsIn(parsed?.result)) aliases.set(id, subject);
      })
      .catch(() => undefined);
  });
  await cdp.send("Network.enable", { maxPostDataSize: 16_384 });
  return requests;
}

/**
 * The file tab a file read is about. Its reads name no tab: the file read
 * names the fixture file and the environment's worktree, and the draft read a
 * key built from the environment id and the file path.
 */
export function fileTabSubjects(
  environments: SwitchEnvironments,
  keys: readonly SwitchEnvironmentKey[] = presentSwitchKeys(environments),
) {
  const byId = new Map(keys.map((key) => [environments[key]!.id, switchIds(key).file]));
  const byWorktree = new Map(
    keys.flatMap((key) => {
      const worktreePath = environments[key]!.worktreePath;
      return worktreePath ? [[worktreePath, switchIds(key).file] as const] : [];
    }),
  );
  const draftKey = new Map(
    Array.from(byId, ([id, tab]) => [`file:${id}:${encodeURIComponent(SWITCH_FILE_PATH)}`, tab]),
  );
  return (args: unknown): string | null => {
    if (args === null || typeof args !== "object") return null;
    const { draftKey: key, filePath, worktreePath } = args as Record<string, unknown>;
    if (typeof key === "string") return draftKey.get(key) ?? null;
    if (filePath === SWITCH_FILE_PATH && typeof worktreePath === "string")
      return byWorktree.get(worktreePath) ?? null;
    return null;
  };
}

/**
 * Waits for gateway traffic to settle, then counts requests in the switch
 * window: until it is quiet, and never past `READ_WINDOW_MAX_MS`.
 */
export async function requestsSince(
  page: Page,
  requests: ReadonlyArray<RecordedRequest>,
  start: number,
) {
  const deadline = start + READ_WINDOW_MAX_MS;
  for (;;) {
    const last = requests.at(-1)?.at ?? start;
    const quietFor = Date.now() - Math.max(last, start);
    if (quietFor >= READ_QUIET_MS || Date.now() >= deadline) break;
    await page.waitForTimeout(Math.min(250, READ_QUIET_MS - quietFor));
  }
  return summarizeRequests(requests.filter(({ at }) => at >= start && at <= deadline));
}

/**
 * What a switch sent and, for the agent-focused visit, its renderer trace. The
 * requests are read first: the connection can take longer than the request
 * window, and traffic during that wait is not the switch's.
 */
export async function readSwitchTraffic(
  page: Page,
  requests: ReadonlyArray<RecordedRequest>,
  start: number,
  agent: { paintMs: number | null; timeoutMs: number } | null,
) {
  const requestCounts = await requestsSince(page, requests, start);
  const entries = waterfallSince(requests, start);
  const agentPaintTrace = agent
    ? await readAgentPaintTrace(page, start, agent.paintMs, agent.timeoutMs)
    : undefined;
  return { requestCounts, entries, agentPaintTrace };
}

/** The requests sent since `start` as a waterfall, times relative to `start`. */
export function waterfallSince(requests: ReadonlyArray<RecordedRequest>, start: number) {
  return buildWaterfall(
    requests
      .filter((request) => request.at >= start)
      .map((request) => ({
        command: request.command,
        subject: request.subject,
        startMs: request.at - start,
        endMs: request.endAt === null ? null : request.endAt - start,
        encodedBytes: request.encodedBytes,
      })),
  );
}

export function summarizeRequests(requests: ReadonlyArray<{ command: string }>) {
  const byCommand: Record<string, number> = {};
  let reads = 0;
  let streamOpens = 0;
  let otherInvokes = 0;
  for (const { command } of requests) {
    if (command === "(event stream)") streamOpens += 1;
    else if (isNodeReadCommand(command)) reads += 1;
    else otherInvokes += 1;
    byCommand[command] = (byCommand[command] ?? 0) + 1;
  }
  return { total: requests.length, reads, streamOpens, otherInvokes, byCommand };
}

export interface SwitchMeasurement {
  run: number;
  switch: string;
  from: SwitchEnvironmentKey;
  to: SwitchEnvironmentKey;
  /** Click to each part's painted frame, in SWITCH_PARTS order. */
  partsMs: Array<number | null>;
  lastPaintMs: number | null;
  eventDurationMs: number | null;
  requests: ReturnType<typeof summarizeRequests>;
  /** Switches back to A only: whether its first terminal showed the lines it was left on. */
  scrollKept: boolean | null;
  /** Switches back to A only: whether its first terminal is the same xterm instance it left. */
  sameXterm: boolean | null;
  /** Switches to an unvisited environment only: the request waterfall (PL-5). */
  waterfall: SwitchWaterfall | null;
  /** Switches to an unvisited environment only: `fillTailConsistent` once settled. */
  terminalContentConsistent: boolean | null;
  /** First rendered message in the populated D visit, independent of the composer. */
  firstRowMs?: number | null;
  /** Renderer transitions for the first visit with an agent tab focused. */
  agentPaintTrace?: AgentPaintTrace;
}

/** Per pane: timing chains finished by its paint, overall and ending at the tab. */
export interface SwitchWaterfall {
  /** The incoming environment's saved focus and its focused tab. */
  focus: SwitchFocus;
  focusedTabId: string;
  requests: WaterfallEntry[];
  parts: Array<{
    part: (typeof SWITCH_PARTS)[number];
    paintMs: number | null;
    subject: string | null;
    chain: ReturnType<typeof chainTo> | null;
    tabChain: ReturnType<typeof chainTo> | null;
  }>;
}

/** The waterfall and, for each painted part, the chains that preceded its paint. */
export function describeWaterfall(
  requests: WaterfallEntry[],
  key: SwitchEnvironmentKey,
  partsMs: ReadonlyArray<number | null>,
): SwitchWaterfall {
  const ids = switchIds(key);
  const subjects: Record<(typeof SWITCH_PARTS)[number], string | null> = {
    "sidebar highlight": null,
    "tab bar": null,
    terminal: ids.firstTerminal,
    agent: ids.firstAgent,
    file: ids.file,
  };
  return {
    focus: switchFocus(key),
    focusedTabId: switchFocusedTab(key),
    requests,
    parts: SWITCH_PARTS.map((part, index) => {
      const paintMs = partsMs[index] ?? null;
      const subject = subjects[part];
      return {
        part,
        paintMs,
        subject,
        chain: paintMs === null ? null : chainTo(requests, paintMs),
        tabChain: paintMs === null || subject === null ? null : chainTo(requests, paintMs, subject),
      };
    }),
  };
}

/** Tags the first terminal's xterm element, so a return can tell whether it was replaced. */
async function tagXterm(page: Page, tabId: string, tag: string) {
  await page.evaluate(
    ({ selector, tag }) => {
      const element = document.querySelector(selector);
      if (element instanceof HTMLElement) element.dataset.switchProbe = tag;
    },
    { selector: `[data-terminal-tab-id="${tabId}"] .xterm`, tag },
  );
}

async function hasXtermTag(page: Page, tabId: string, tag: string) {
  return page.evaluate(
    ({ selector, tag }) =>
      (document.querySelector(selector) as HTMLElement | null)?.dataset.switchProbe === tag,
    { selector: `[data-terminal-tab-id="${tabId}"] .xterm`, tag },
  );
}

/**
 * A, B and C always; D and E only with `--focused-tabs`, and then both. The
 * worktree path lets a file read be attributed to its file tab.
 */
export type SwitchEnvironments<
  T extends { id: string; worktreePath?: string } = { id: string; worktreePath?: string },
> = Record<(typeof SWITCH_ENVIRONMENT_KEYS)[number], T> &
  Partial<Record<(typeof FOCUSED_TAB_ENVIRONMENT_KEYS)[number], T>>;

export function presentSwitchKeys(environments: SwitchEnvironments): SwitchEnvironmentKey[] {
  const focusedTabs = FOCUSED_TAB_ENVIRONMENT_KEYS.filter((key) => environments[key]);
  if (focusedTabs.length !== 0 && focusedTabs.length !== FOCUSED_TAB_ENVIRONMENT_KEYS.length)
    throw new Error("The focused-tab fixtures take part together or not at all");
  return switchEnvironmentKeys(focusedTabs.length > 0);
}

export function switchEnvironmentId(environments: SwitchEnvironments, key: SwitchEnvironmentKey) {
  const environment = environments[key];
  if (!environment) throw new Error(`No fixture environment switch-${key}`);
  return environment.id;
}

export interface SwitchRunContext {
  page: Page;
  context: BrowserContext;
  run: number;
  environments: SwitchEnvironments;
  settle: (page: Page) => Promise<void>;
  resultTimeoutMs: number;
  stopColdBridge: () => Promise<void>;
  /** Directory for key frames until a complete run has been captured. */
  framesDir: string | null;
}

export interface SwitchStep {
  name: string;
  from: SwitchEnvironmentKey;
  to: SwitchEnvironmentKey;
}

/** The visits of one run, after the page has signed in and shows the sidebar. */
export const SWITCH_SEQUENCE: SwitchStep[] = [
  { name: "Switch to an unvisited environment", from: "a", to: "b" },
  { name: "Switch back to a visited environment", from: "b", to: "a" },
  { name: "Switch to an unvisited environment", from: "a", to: "c" },
  { name: "Switch back to a visited environment", from: "c", to: "a" },
];

/** What `--focused-tabs` appends: a first visit with an agent tab, then a file tab, focused. */
export const FOCUSED_TAB_SEQUENCE: SwitchStep[] = [
  { name: "Switch to an unvisited environment, agent tab focused", from: "a", to: "d" },
  { name: "Switch back to a visited environment", from: "d", to: "a" },
  { name: "Switch to an unvisited environment, file tab focused", from: "a", to: "e" },
  { name: "Switch back to a visited environment", from: "e", to: "a" },
];

export function switchSequence(focusedTabs: boolean): SwitchStep[] {
  return focusedTabs ? [...SWITCH_SEQUENCE, ...FOCUSED_TAB_SEQUENCE] : [...SWITCH_SEQUENCE];
}

export async function performSwitchRun(context: SwitchRunContext) {
  const { page, run, environments, settle } = context;
  const cdp = await context.context.newCDPSession(page);
  const requests = await recordRequests(cdp, environments);
  await cdp.send("Performance.enable");
  const sidebar = (key: SwitchEnvironmentKey) =>
    page.getByText(switchEnvironmentName(key), { exact: true }).first();
  const measurements: SwitchMeasurement[] = [];
  const heap: SwitchHeapReading[] = [];
  const samples: InteractionSample[] = [];
  const occurrences = new Map<string, number>();
  const visited = new Set<SwitchEnvironmentKey>(["a"]);
  const first = switchIds("a").firstTerminal;

  const sequence = switchSequence(presentSwitchKeys(environments).length > 3);

  await sidebar("a").click();
  await waitForSwitchEnvironment(page, environments.a.id, "a");
  let leftAt = await scrollIntoFill(page, first);
  await settle(page);
  if (context.framesDir) {
    await page
      .locator(`[data-terminal-tab-id="${first}"]`)
      .screenshot({ path: `${context.framesDir}/run${run}-a-before-switching-away.png` });
  }
  await page.waitForTimeout(1_000);
  heap.push(await readHeap(cdp, run, 1));

  for (const [index, step] of sequence.entries()) {
    const tag = `run${run}-switch${index}`;
    if (step.from === "a") {
      // Every return is judged on its own: leave A scrolled back each time.
      leftAt = await scrollIntoFill(page, first);
      await tagXterm(page, first, tag);
    }
    await settle(page);
    const target = switchEnvironmentId(environments, step.to);
    const conditions = switchConditions(target, step.to);
    if (step.to === "d") {
      conditions.push({
        selector: `${agentPanel(target, "d", switchIds("d").firstAgent)} [data-testid="transcript-region"] [data-transcript-item="message"]`,
        text: WINDOW_MARKER,
      });
    }
    if (step.to === "b") {
      // Keep the existing five switch milestones comparable. Measure the saved
      // conversation separately, in the visible pane beside the focused terminal.
      const panel = agentPanel(environments.b.id, "b", switchIds("b").firstAgent);
      const row = submittedUserRow(COLD_CHAT_MARKER);
      const provisional = provisionalUserRow(COLD_CHAT_MARKER);
      conditions.push(
        { ...row, selector: `${panel} ${row.selector}` },
        {
          selector: `${panel} [data-testid="shared-native-compose-bar"] [role="textbox"][contenteditable="true"]`,
        },
        // The same row while it is still the read-only preview. B's bridge is
        // stopped, so adoption has to start it again: a row that only ever
        // appears after adoption never matches, and the run fails rather than
        // recording a preview that did not happen.
        { ...provisional, selector: `${panel} ${provisional.selector}` },
      );
      await context.stopColdBridge();
    }
    const timed = await timeInteraction(
      page,
      conditions,
      () => sidebar(step.to).click(),
      context.resultTimeoutMs,
    );
    const start = timed.inputEpochMs;
    const partsMs = timed.durationsMs.slice(0, SWITCH_PARTS.length);
    const firstRowMs = timed.durationsMs[SWITCH_PARTS.length];
    if (step.to === "b") {
      for (const [offset, name] of COLD_VISIT_MILESTONES.entries()) {
        samples.push({
          interaction: `Cold agent visit: ${name}`,
          run,
          occurrence: 1,
          durationMs: timed.durationsMs[SWITCH_PARTS.length + offset] ?? null,
        });
      }
    }
    if (step.to === "d" || step.to === "e") {
      const tabId = paneTab(
        switchEnvironmentId(environments, step.to),
        switchFocusedPane(step.to),
        switchFocusedTab(step.to),
      );
      // Every pane has a selected tab. The ring identifies the pane the renderer focused.
      const focusedTab = page.locator(`[data-pane-leaf].ring-1 [role="tab"][id="${tabId}"]`);
      await expect(focusedTab, `${step.to}: restored active pane and tab`).toHaveAttribute(
        "aria-selected",
        "true",
      );
    }
    const lastPaintMs = partsMs.some((value) => value === null)
      ? null
      : Math.max(...(partsMs as number[]));
    const { requestCounts, entries, agentPaintTrace } = await readSwitchTraffic(
      page,
      requests,
      start,
      step.to === "d"
        ? {
            paintMs: partsMs[SWITCH_PARTS.indexOf("agent")] ?? null,
            timeoutMs: context.resultTimeoutMs,
          }
        : null,
    );
    if (step.to === "b") {
      // After the provider takes over, the saved prompt must still appear
      // exactly once and no preview controls may remain locked.
      const panel = page.locator(agentPanel(environments.b.id, "b", switchIds("b").firstAgent));
      const row = submittedUserRow(COLD_CHAT_MARKER);
      await expect(panel.locator(row.selector).filter({ hasText: COLD_CHAT_MARKER })).toHaveCount(
        1,
      );
      await expect(panel.locator("[data-chat-message-key] [inert]")).toHaveCount(0);
    }
    const waterfall = visited.has(step.to) ? null : describeWaterfall(entries, step.to, partsMs);
    const terminalContentConsistent = visited.has(step.to)
      ? null
      : await fillTailConsistent(page, switchIds(step.to).firstTerminal);
    if (context.framesDir && !visited.has(step.to)) {
      await page
        .locator(`[data-terminal-tab-id="${switchIds(step.to).firstTerminal}"]`)
        .screenshot({
          path: `${context.framesDir}/run${run}-${step.to}-first-visit.png`,
        });
    }
    let scrollKept: boolean | null = null;
    let sameXterm: boolean | null = null;
    if (step.to === "a") {
      await settle(page);
      const range = await visibleFillRange(page, first);
      scrollKept = range?.first === leftAt.first;
      sameXterm = await hasXtermTag(page, first, `run${run}-switch${index - 1}`);
      if (context.framesDir) {
        await page.locator(`[data-terminal-tab-id="${first}"]`).screenshot({
          path: `${context.framesDir}/run${run}-a-after-switch-back-${index}.png`,
        });
      }
    }
    measurements.push({
      run,
      switch: step.name,
      from: step.from,
      to: step.to,
      partsMs,
      lastPaintMs,
      eventDurationMs: timed.eventDurationMs,
      requests: requestCounts,
      scrollKept,
      sameXterm,
      waterfall,
      terminalContentConsistent,
      ...(step.to === "d" && { firstRowMs: firstRowMs ?? null }),
      ...(agentPaintTrace && { agentPaintTrace }),
    });
    const occurrence = (occurrences.get(step.name) ?? 0) + 1;
    occurrences.set(step.name, occurrence);
    for (const [part, durationMs] of SWITCH_PARTS.map((name, at) => [name, partsMs[at]] as const)) {
      samples.push({
        interaction: `${step.name}: ${part}`,
        run,
        occurrence,
        durationMs: durationMs ?? null,
      });
    }
    samples.push({
      interaction: `${step.name}: last paint`,
      run,
      occurrence,
      durationMs: lastPaintMs,
    });
    if (!visited.has(step.to)) {
      visited.add(step.to);
      await page.waitForTimeout(1_000);
      heap.push(await readHeap(cdp, run, visited.size));
    }
  }
  // A is already loaded and the second chat has never been selected in this
  // browser context. Keep this click outside the environment-switch samples.
  await settle(page);
  const secondAgent = switchIds("a").secondAgent;
  const secondPanel = agentPanel(environments.a.id, "a", secondAgent);
  const seed = submittedUserRow(CHAT_OPEN_MARKER);
  const chatOpen = await timeInteraction(
    page,
    [
      {
        selector: `${secondPanel} [data-testid="shared-native-compose-bar"] [role="textbox"][contenteditable="true"]`,
      },
      { ...seed, selector: `${secondPanel} ${seed.selector}` },
    ],
    () => page.locator(switchAgentTab(environments.a.id, "a", secondAgent)).click(),
    context.resultTimeoutMs,
  );
  samples.push(
    {
      interaction: "Open unvisited chat tab: editable composer",
      run,
      occurrence: 1,
      durationMs: chatOpen.durationsMs[0] ?? null,
    },
    {
      interaction: "Open unvisited chat tab: first seeded transcript row",
      run,
      occurrence: 1,
      durationMs: chatOpen.durationsMs[1] ?? null,
    },
  );
  await cdp.detach().catch(() => undefined);
  return { measurements, heap, samples };
}

export interface InactivePathResult {
  /** The late terminal lines were all present, in order, once each. */
  terminalComplete: boolean;
  agentComplete: boolean;
  terminalCompleteAfterReload: boolean;
  agentCompleteAfterReload: boolean;
}

async function lateLinesInOrder(page: Page, tabId: string) {
  const numbers = await page.evaluate((selector) => {
    const found: number[] = [];
    for (const row of Array.from(document.querySelectorAll(selector))) {
      for (const match of (row.textContent ?? "").matchAll(/SWLATE-(\d{2})/g))
        found.push(Number(match[1]));
    }
    return found;
  }, terminalRows(tabId));
  return numbers.length === LATE_LINES && numbers.every((value, index) => value === index + 1);
}

/**
 * The inactive-environment path (AGENTS.md): start terminal and agent output
 * in A, switch to B while both run, let them finish, return, then reload.
 */
export async function followInactivePath(options: {
  page: Page;
  environments: SwitchEnvironments;
  writeFirstTerminal: (data: string) => Promise<void>;
  agentFinished: (marker: string) => boolean;
  terminalFinished: () => Promise<boolean>;
  settle: (page: Page) => Promise<void>;
  /** Clears the startup dialogs a reload shows again (the profile has no agent login). */
  afterReload: (page: Page) => Promise<void>;
}): Promise<InactivePathResult> {
  const { page, environments, settle } = options;
  const ids = switchIds("a");
  const sidebar = (key: SwitchEnvironmentKey) =>
    page.getByText(switchEnvironmentName(key), { exact: true }).first();
  const marker = "SWINACTIVEX";
  const composer = page
    .locator(
      `[role="tabpanel"][aria-labelledby="${paneTab(environments.a.id, ids.agentsPane, ids.firstAgent)}"]`,
    )
    .getByTestId("shared-native-compose-bar")
    .getByRole("textbox");
  const assistant = page.locator(
    `[data-testid="transcript-region"] [data-transcript-item="message"].justify-start:has-text("${marker}")`,
  );
  const agentComplete = async () =>
    hasCompleteStream((await assistant.allTextContents()).join("\n"), AGENT_STREAM_DELTAS);
  const terminalDone = page
    .locator(terminalRows(ids.firstTerminal))
    .filter({ hasText: LAST_LATE_LINE });

  await sidebar("a").click();
  await waitForSwitchEnvironment(page, environments.a.id, "a");
  await expect(composer).toBeEditable({ timeout: 180_000 });
  await composer.fill(`${marker} [stream:${AGENT_STREAM_DELTAS}]`);
  await composer.press("Enter");
  await expect(assistant.first()).toBeVisible({ timeout: 120_000 });
  await options.writeFirstTerminal(lateOutputCommand());
  // Leave while both are still producing output.
  await sidebar("b").click();
  await waitForSwitchEnvironment(page, environments.b.id, "b");
  await Promise.all([
    expect.poll(() => options.agentFinished(marker), { timeout: 120_000 }).toBe(true),
    expect.poll(options.terminalFinished, { timeout: 30_000 }).toBe(true),
  ]);

  await sidebar("a").click();
  await expect(terminalDone).toBeVisible({ timeout: 60_000 });
  await expect(assistant.first()).toBeVisible({ timeout: 60_000 });
  await settle(page);
  await expect
    .poll(agentComplete, { timeout: 30_000 })
    .toBe(true)
    .catch(() => undefined);
  const result: InactivePathResult = {
    terminalComplete: await lateLinesInOrder(page, ids.firstTerminal),
    agentComplete: await agentComplete(),
    terminalCompleteAfterReload: false,
    agentCompleteAfterReload: false,
  };

  // A fresh window must attach and restore terminal output even if its node
  // supports layout hydration but does not implement the optional seed read.
  const invokeRoute = "**/__orkestrator/invoke";
  let refusedSeed = false;
  const refuseSeed = async (route: Route) => {
    const body = invokeRequestBody(route.request()) as { command?: string };
    if (body.command !== "open_environment") return route.fallback();
    refusedSeed = true;
    return route.fulfill({
      status: 400,
      json: { error: unknownBackendCommandMessage("open_environment") },
    });
  };
  await page.route(invokeRoute, refuseSeed);
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await options.afterReload(page);
    if (
      !(await sidebar("a")
        .isVisible()
        .catch(() => false))
    ) {
      await expect(sidebar("a")).toBeVisible({ timeout: 120_000 });
    }
    await sidebar("a").click();
    await expect(terminalDone).toBeVisible({ timeout: 60_000 });
    await expect(assistant.first()).toBeVisible({ timeout: 60_000 });
    await settle(page);
    expect(refusedSeed, "the reload exercises the older-node seed fallback").toBe(true);
    await expect
      .poll(agentComplete, { timeout: 30_000 })
      .toBe(true)
      .catch(() => undefined);
    result.terminalCompleteAfterReload = await lateLinesInOrder(page, ids.firstTerminal);
    result.agentCompleteAfterReload = await agentComplete();
  } finally {
    await page.unroute(invokeRoute, refuseSeed);
  }
  return result;
}

export interface EarlyComposerResult {
  /** The composer took text while every state read of the tab was still out. */
  editableWhileConnecting: boolean;
  /** Until the state read landed nothing reached the model and the text stayed in the composer. */
  keptWhileConnecting: boolean;
  /** One model call and one transcript row carried the message, and it left the composer. */
  sentOnce: boolean;
}

/** How long after its turn an early message may still be sent a second time. */
const DUPLICATE_SEND_GRACE_MS = 2_000;

/** A duplicate can reach the model without a second row, so both are counted. */
export function deliveredOnce(delivery: {
  marker: string;
  modelCalls: number;
  rows: number;
  composerText: string | null;
}) {
  const { marker, modelCalls, rows, composerText } = delivery;
  return modelCalls === 1 && rows === 1 && !(composerText ?? "").includes(marker);
}

/**
 * The composer before the connection (docs/architecture/native-transcripts.md):
 * open D with its session-state reads held at the browser, so its saved rows
 * bring the composer up first every time, and use it at once. `send` presses
 * Enter before the state read lands; `draft` only types, and sends afterwards.
 */
export async function followEarlyComposer(options: {
  page: Page;
  environmentId: string;
  act: "draft" | "send";
  /** How many model calls carried a prompt holding `marker`. */
  modelCalls: (marker: string) => number;
  timeoutMs: number;
}): Promise<EarlyComposerResult> {
  const { page, environmentId, act, modelCalls, timeoutMs: timeout } = options;
  const marker = act === "send" ? "SWEARLYSENDX" : "SWEARLYDRAFTX";
  const panel = page.locator(agentPanel(environmentId, "d", switchIds("d").firstAgent));
  const composeBar = panel.getByTestId("shared-native-compose-bar");
  const composer = composeBar.getByRole("textbox");
  const send = composeBar.getByRole("button", { name: "Send", exact: true });
  const heldNotice = panel
    .getByRole("status")
    .filter({ hasText: "your message sends as soon as the session is ready" });
  const row = panel.locator(submittedUserRow(marker).selector).filter({ hasText: marker });

  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let heldReads = 0;
  const invokeRoute = "**/__orkestrator/invoke";
  type Call = { command?: string; args?: { environmentId?: string } };
  const holdState = async (route: Route) => {
    const body = invokeRequestBody<Call & { batch?: Call[] }>(route.request());
    const calls = (body?.batch ?? [body]).filter(
      (call) => call?.args?.environmentId === environmentId,
    );
    // The seed carries session state too. Refuse it as an older node would.
    if (!body?.batch && calls.some((call) => call?.command === "open_environment"))
      return route.fulfill({
        status: 400,
        json: { error: unknownBackendCommandMessage("open_environment") },
      });
    if (calls.some((call) => call?.command === "get_native_agent_session_state_update")) {
      heldReads += 1;
      await released;
    }
    // The page can be gone by the time a held read is released.
    return route.fallback().catch(() => undefined);
  };
  await page.route(invokeRoute, holdState);
  try {
    await page.getByText(switchEnvironmentName("d"), { exact: true }).first().click();
    await expect(composer).toBeEditable({ timeout });
    await composer.fill(marker);
    const editableWhileConnecting = heldReads > 0 && (await send.count()) === 0;
    if (act === "send") {
      await composer.press("Enter");
      await expect(heldNotice).toBeVisible({ timeout });
    }
    const keptWhileConnecting =
      ((await composer.textContent()) ?? "").includes(marker) &&
      (await row.count()) === 0 &&
      modelCalls(marker) === 0;
    release();
    if (act === "draft") {
      await expect(send).toBeEnabled({ timeout });
      await expect(composer).toHaveText(marker);
      expect(modelCalls(marker), "a draft is not sent by the connection").toBe(0);
      await composer.press("Enter");
    }
    await expect(row).toHaveCount(1, { timeout });
    await expect(panel.locator(assistantRow(marker)).first()).toBeVisible({ timeout });
    await expect(composeBar.getByRole("button", { name: "Stop current query" })).toHaveCount(0, {
      timeout,
    });
    // A second send queued behind the first turn starts only once it ends.
    const graceEnd = Date.now() + DUPLICATE_SEND_GRACE_MS;
    while (modelCalls(marker) < 2 && Date.now() < graceEnd) await page.waitForTimeout(100);
    return {
      editableWhileConnecting,
      keptWhileConnecting,
      sentOnce: deliveredOnce({
        marker,
        modelCalls: modelCalls(marker),
        rows: await row.count(),
        composerText: await composer.textContent(),
      }),
    };
  } finally {
    release();
    await page.unroute(invokeRoute, holdState);
  }
}

/** Keep separate reads visible when a late seed times out or a full window follows. */
export function formatFocusedTranscripts(measurements: readonly SwitchMeasurement[]): string[] {
  return measurements
    .filter(({ to }) => to === "d")
    .map(({ run, firstRowMs, waterfall }) => {
      const reads = waterfall?.requests
        .filter(
          ({ subject, command }) =>
            subject === waterfall.focusedTabId &&
            (command === "open_environment" || command === "get_native_agent_transcript_update"),
        )
        .map(
          ({ command, encodedBytes, endMs }) =>
            `${command} ${encodedBytes ?? "-"} encoded bytes at ${endMs?.toFixed(0) ?? "-"} ms`,
        );
      return `Focused transcript run ${run} | first row ${firstRowMs?.toFixed(0) ?? "-"} ms | ${reads?.join(" | ") || "-"}`;
    });
}

/** One table row per switch kind: medians of last paint, highlight, reads; scroll kept. */
export function summarizeSwitches(measurements: readonly SwitchMeasurement[]) {
  const names = Array.from(new Set(measurements.map((entry) => entry.switch)));
  return names.map((name) => {
    const entries = measurements.filter((entry) => entry.switch === name);
    const numbers = (pick: (entry: SwitchMeasurement) => number | null) =>
      entries.map(pick).filter((value): value is number => value !== null);
    const reads = numbers((entry) => entry.requests.reads);
    const kept = entries.filter((entry) => entry.scrollKept !== null);
    return {
      switch: name,
      samples: entries.length,
      sidebarHighlightMedianMs: median(numbers((entry) => entry.partsMs[0] ?? null)),
      lastPaintMedianMs: median(numbers((entry) => entry.lastPaintMs)),
      lastPaintWorstMs: numbers((entry) => entry.lastPaintMs).reduce<number | null>(
        (worst, value) => (worst === null ? value : Math.max(worst, value)),
        null,
      ),
      readsMedian: median(reads),
      scrollKept: kept.length
        ? `${kept.filter((entry) => entry.scrollKept).length}/${kept.length}`
        : null,
    };
  });
}

/** Table lines for the first-visit waterfalls: per run and part, timing waves and the chain ending at the tab. */
export function formatWaterfalls(measurements: readonly SwitchMeasurement[]): string[] {
  const lines = [
    "First visit waterfall | focus | run | part | paint ms | timing waves before paint | timing chain ending in a request attributed to the tab",
  ];
  for (const entry of measurements) {
    if (!entry.waterfall) continue;
    for (const part of entry.waterfall.parts) {
      if (part.subject === null) continue;
      const tab = part.tabChain
        ? part.tabChain.requests
            .map((request) => `${request.command}@${Math.round(request.endMs)}`)
            .join(" > ")
        : "-";
      const focused = part.subject === entry.waterfall.focusedTabId ? " (focused)" : "";
      lines.push(
        `switch-${entry.to} | ${entry.waterfall.focus} | ${entry.run} | ${part.part}${focused} | ${part.paintMs?.toFixed(0) ?? "-"} | ${part.chain?.roundTrips ?? "-"} | ${tab}`,
      );
    }
  }
  return lines;
}

/**
 * Per saved focus, over every first visit: the focused tab's median paint and
 * the median timing depth before it, overall and for chains ending in a
 * request attributed to the tab. Earlier requests may have any subject.
 */
export function summarizeFocusedFirstVisits(measurements: readonly SwitchMeasurement[]) {
  const visits = measurements.filter((entry) => entry.waterfall !== null);
  const focuses = Array.from(new Set(visits.map((entry) => entry.waterfall!.focus)));
  return focuses.map((focus) => {
    const parts = visits
      .filter((entry) => entry.waterfall!.focus === focus)
      .map((entry) =>
        entry.waterfall!.parts.find((part) => part.subject === entry.waterfall!.focusedTabId)!,
      );
    const numbers = (pick: (part: (typeof parts)[number]) => number | null | undefined) =>
      parts.map(pick).filter((value): value is number => typeof value === "number");
    return {
      focus,
      samples: parts.length,
      painted: numbers((part) => part.paintMs).length,
      focusedPaintMedianMs: median(numbers((part) => part.paintMs)),
      roundTripsMedian: median(numbers((part) => part.chain?.roundTrips)),
      tabChainRoundTripsMedian: median(numbers((part) => part.tabChain?.roundTrips)),
    };
  });
}

export function formatFocusedFirstVisits(measurements: readonly SwitchMeasurement[]): string[] {
  return [
    "First visit by saved focus | samples | focused tab paint median ms | median timing waves before paint | median depth of timing chain ending in a request attributed to the tab",
    ...summarizeFocusedFirstVisits(measurements).map(
      (row) =>
        `${row.focus} | ${row.painted}/${row.samples} | ${row.focusedPaintMedianMs?.toFixed(1) ?? "-"} | ${row.roundTripsMedian ?? "-"} | ${row.tabChainRoundTripsMedian ?? "-"}`,
    ),
  ];
}
