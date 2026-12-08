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
 * - the backend reads the page sent from the click until the switch settled,
 *   by command name;
 * - for a switch back to A, whether A's terminal kept the scroll position the
 *   run left it at;
 * - the renderer's heap and DOM size after collecting garbage, with one, two
 *   and three environments visited.
 *
 * It then follows the inactive-environment path once: start terminal and
 * agent output in A, switch away until both finish, return, reload.
 *
 * Only fixture strings, command names and numbers are read or reported.
 */
import { expect, type BrowserContext, type CDPSession, type Page } from "@playwright/test";
import { timeInteraction, type ResultCondition } from "./interaction-timing-probe";
import { isNodeReadCommand } from "@orkestrator/protocol/command-nodes";
import { median, type InteractionSample } from "./interaction-timing-reducer";
import { hasCompleteStream, submittedUserRow } from "./interaction-timing-samples";

export const SWITCH_ENVIRONMENT_KEYS = ["a", "b", "c"] as const;
export type SwitchEnvironmentKey = (typeof SWITCH_ENVIRONMENT_KEYS)[number];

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

/** Two terminals | (two Claude tabs over a file tab). */
export function switchLayout(
  environmentId: string,
  key: SwitchEnvironmentKey,
  activeAgent: "first" | "second" = "first",
) {
  const ids = switchIds(key);
  const agent = (id: string, title: string) => ({
    id,
    type: "agent-native",
    displayTitle: title,
    nativeAgentData: { environmentId, platform: "claude", isLocal: true },
    initialAgentModel: "haiku",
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
              agent(ids.firstAgent, "Switch agent 1"),
              agent(ids.secondAgent, "Switch agent 2"),
            ],
          },
          {
            kind: "leaf",
            id: ids.filesPane,
            activeTabId: ids.file,
            tabs: [{ id: ids.file, type: "file", fileData: { filePath: "server.ts" } }],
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

/** Records every command the page invokes, by name only, with the Node-side time. */
export function recordRequests(page: Page) {
  const requests: Array<{ at: number; command: string }> = [];
  page.on("request", (request) => {
    const url = request.url();
    if (!url.includes("/__orkestrator/")) return;
    if (url.includes("/__orkestrator/invoke")) {
      let command = "invoke";
      try {
        const body = request.postDataJSON() as { command?: unknown } | null;
        if (typeof body?.command === "string") command = body.command;
      } catch {
        // An unparseable body still counts, under its route.
      }
      requests.push({ at: Date.now(), command });
    } else if (url.includes("/__orkestrator/events")) {
      requests.push({ at: Date.now(), command: "(event stream)" });
    }
  });
  return requests;
}

/** Waits for gateway traffic to settle, then counts requests in the switch window. */
export async function requestsSince(
  page: Page,
  requests: ReadonlyArray<{ at: number; command: string }>,
  start: number,
) {
  const deadline = start + READ_WINDOW_MAX_MS;
  for (;;) {
    const last = requests.at(-1)?.at ?? start;
    const quietFor = Date.now() - Math.max(last, start);
    if (quietFor >= READ_QUIET_MS || Date.now() >= deadline) break;
    await page.waitForTimeout(Math.min(250, READ_QUIET_MS - quietFor));
  }
  return summarizeRequests(requests.filter((request) => request.at >= start));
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

export interface SwitchRunContext {
  page: Page;
  context: BrowserContext;
  run: number;
  environments: Record<SwitchEnvironmentKey, { id: string }>;
  settle: (page: Page) => Promise<void>;
  resultTimeoutMs: number;
  /** Directory for key frames; captured in the first run only. */
  framesDir: string | null;
}

/** The visits of one run, after the page has signed in and shows the sidebar. */
export const SWITCH_SEQUENCE: Array<{
  name: string;
  from: SwitchEnvironmentKey;
  to: SwitchEnvironmentKey;
}> = [
  { name: "Switch to an unvisited environment", from: "a", to: "b" },
  { name: "Switch back to a visited environment", from: "b", to: "a" },
  { name: "Switch to an unvisited environment", from: "a", to: "c" },
  { name: "Switch back to a visited environment", from: "c", to: "a" },
];

export async function performSwitchRun(context: SwitchRunContext) {
  const { page, run, environments, settle } = context;
  const requests = recordRequests(page);
  const cdp = await context.context.newCDPSession(page);
  await cdp.send("Performance.enable");
  const sidebar = (key: SwitchEnvironmentKey) =>
    page.getByText(switchEnvironmentName(key), { exact: true }).first();
  const measurements: SwitchMeasurement[] = [];
  const heap: SwitchHeapReading[] = [];
  const samples: InteractionSample[] = [];
  const occurrences = new Map<string, number>();
  const visited = new Set<SwitchEnvironmentKey>(["a"]);
  const first = switchIds("a").firstTerminal;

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

  for (const [index, step] of SWITCH_SEQUENCE.entries()) {
    const tag = `run${run}-switch${index}`;
    if (step.from === "a") {
      // Every return is judged on its own: leave A scrolled back each time.
      leftAt = await scrollIntoFill(page, first);
      await tagXterm(page, first, tag);
    }
    await settle(page);
    const start = Date.now();
    const timed = await timeInteraction(
      page,
      switchConditions(environments[step.to].id, step.to),
      () => sidebar(step.to).click(),
      context.resultTimeoutMs,
    );
    const partsMs = timed.durationsMs;
    const lastPaintMs = partsMs.some((value) => value === null)
      ? null
      : Math.max(...(partsMs as number[]));
    const requestCounts = await requestsSince(page, requests, start);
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
  environments: Record<SwitchEnvironmentKey, { id: string }>;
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
  await expect
    .poll(agentComplete, { timeout: 30_000 })
    .toBe(true)
    .catch(() => undefined);
  result.terminalCompleteAfterReload = await lateLinesInOrder(page, ids.firstTerminal);
  result.agentCompleteAfterReload = await agentComplete();
  return result;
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
