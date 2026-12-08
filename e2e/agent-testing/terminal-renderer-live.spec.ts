/**
 * The WebGL terminal renderer experiment (ui-performance 3004, IN-3) on a
 * disposable `dev:test` fixture profile: what the switch in
 * `apps/web/src/lib/terminal-webgl-renderer.ts` changes and what it must not.
 * Key-to-echo latency per renderer is the echo spec's job
 * (`terminal-echo-latency-live.spec.ts` with
 * `ORKESTRATOR_AGENT_TEST_ECHO_RENDERERS=dom,webgl`).
 *
 * One environment shows four terminals in a 2x2 grid; the top-left pane also
 * has a hidden second tab. Per renderer, in rotating order, the page is
 * reloaded with the switch set or cleared and:
 *
 * - **contexts**: the WebGL contexts in use with four terminals visible, after
 *   focusing one terminal and then another;
 * - **drag**: the splitter between the two columns is dragged 60 steps out and
 *   back while two of the visible terminals stream 256 KiB/s each, and the
 *   page records its frame gaps and long tasks;
 * - **behaviour**: a triple-click selects the marker line, Cmd/Ctrl+Shift+C
 *   copies it, hovering its URL shows the link pointer, the serialize add-on's
 *   snapshot holds it, and a hidden tab that received 200 lines shows all of
 *   them when revealed.
 *
 * Once, with WebGL: the focused terminal's context is taken with
 * `WEBGL_lose_context`; the terminal must be back on the DOM renderer with the
 * same buffer and snapshot, still echo input, and win a context again after
 * focus leaves and returns.
 *
 * Opt-in (`ORKESTRATOR_AGENT_TEST_LIVE_TERMINAL_RENDERER=1`) against a
 * credential-free profile of its own; no agent runs:
 *
 *   ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run dev:test --profile renderer3004 \
 *     --fixture --no-agent-credentials --no-host-seed --headless --agent-platforms claude
 *   ORKESTRATOR_AGENT_TEST_PROFILE=renderer3004 ORKESTRATOR_AGENT_TEST_LIVE_TERMINAL_RENDERER=1 \
 *     mise run test:logged -- --name terminal-renderer -- bunx playwright test \
 *     --config e2e/agent-testing/playwright.browser.config.ts terminal-renderer-live.spec.ts
 *
 * `ORKESTRATOR_AGENT_TEST_RENDERER_ROUNDS` (default 3) sets the rounds. The
 * evidence (`evidence-terminal-renderer.json` in the test's output directory)
 * holds numbers, labels and checks only, never terminal output or tokens.
 */
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import type { BrowserContext, CDPSession } from "@playwright/test";
import { expect, fetchModulesOutsideChromium, test, type Page } from "./browser-test";
import {
  bunPath,
  countWebglContexts,
  createLocalEnvironment,
  dismissStartupDialogs,
  glRenderer,
  GPU_WEBGL_LAUNCH_ARGS,
  invokeThrough,
  mintProfileLoginUrl,
  readyProfileStatus,
  selectEnvironment,
  terminalSession,
  terminalWrite,
  webglState,
  type Environment,
  type Invoke,
  type Project,
} from "./terminal-live-support";

type Renderer = "dom" | "webgl";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "renderer3004";
const LIVE = process.env.ORKESTRATOR_AGENT_TEST_LIVE_TERMINAL_RENDERER === "1";
const ROUNDS = Number(process.env.ORKESTRATOR_AGENT_TEST_RENDERER_ROUNDS ?? 3);
/** Chromium's CPU slowdown during the drag, standing in for a slower machine (1 = none). */
const CPU_THROTTLE = Number(process.env.ORKESTRATOR_AGENT_TEST_RENDERER_CPU_THROTTLE ?? 1);
const RENDERER_KEY = "orkestrator-terminal-renderer";
const PRODUCER = path.join(repositoryRoot, "apps/backend/scripts/terminal-latency/producer.ts");
const NAME_PREFIX = "renderer-";
const TABS = ["renderer-a", "renderer-b", "renderer-c", "renderer-d"] as const;
const HIDDEN_TAB = "renderer-hidden";
const HIDDEN_LINES = 200;
const DRAG_STEPS = 60;
const DRAG_DISTANCE = 320;

test.describe.configure({ mode: "serial" });
test.use({ trace: "off", screenshot: "off", video: "off" });
if (GPU_WEBGL_LAUNCH_ARGS.length > 0) {
  test.use({ launchOptions: { args: GPU_WEBGL_LAUNCH_ARGS } });
}

function progress(step: string): void {
  console.log(`[terminal-renderer] ${new Date().toISOString()} ${step}`);
}

function summarise(values: number[]) {
  const sorted = [...values].sort((first, second) => first - second);
  const at = (fraction: number) =>
    sorted.length
      ? Number(
          sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)]!.toFixed(1),
        )
      : null;
  return {
    samples: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    max: sorted.length ? Number(sorted.at(-1)!.toFixed(1)) : null,
  };
}

type Leaf = { kind: "leaf"; id: string; activeTabId: string; tabs: Record<string, unknown>[] };

function leaf(id: string, tabs: string[]): Leaf {
  return {
    kind: "leaf",
    id,
    activeTabId: tabs[0]!,
    tabs: tabs.map((tab) => ({ id: tab, type: "plain" })),
  };
}

/** Two columns of two terminals; the top-left pane also has the hidden tab. */
function grid() {
  const column = (id: string, children: Leaf[]) => ({
    kind: "split",
    id,
    direction: "vertical",
    sizes: [50, 50],
    depth: 1,
    children,
  });
  return {
    kind: "split",
    id: "renderer-columns",
    direction: "horizontal",
    sizes: [50, 50],
    depth: 0,
    children: [
      column("renderer-left", [leaf("pane-a", [TABS[0], HIDDEN_TAB]), leaf("pane-b", [TABS[1]])]),
      column("renderer-right", [leaf("pane-c", [TABS[2]]), leaf("pane-d", [TABS[3]])]),
    ],
  };
}

async function seedGrid(invoke: Invoke, environmentId: string) {
  const layout = await invoke<{ revision?: number } | null>("get_pane_layout", { environmentId });
  await invoke("save_pane_layout", {
    environmentId,
    expectedRevision: layout?.revision ?? 0,
    layout: {
      version: PANE_LAYOUT_VERSION,
      containerId: null,
      activePaneId: "pane-a",
      root: grid(),
    },
  });
}

const host = (page: Page, tab: string) => page.locator(`[data-terminal-tab-id="${tab}"]`);

/** A pane's tab in the tab bar (`createPaneTabElementId`). */
const tabButton = (page: Page, environmentId: string, paneId: string, tabId: string) =>
  page.locator(
    `[id="${["pane-tab", environmentId, paneId, tabId].map(encodeURIComponent).join(":")}"]`,
  );

/** Buffer facts for one terminal, read through the app's own module (dev renderer). */
async function inspect(page: Page, environmentId: string, tab: string) {
  return page.evaluate(
    async ({ environmentId, tab }) => {
      type View = {
        environmentId: string;
        tabId: string;
        terminal: {
          rows: number;
          cols: number;
          hasSelection(): boolean;
          getSelection(): string;
          clearSelection(): void;
          buffer: {
            active: {
              length: number;
              viewportY: number;
              getLine(index: number): { translateToString(trimRight: boolean): string } | undefined;
            };
          };
        };
        serializeAddon: { serialize(): string };
      };
      const storeUrl = "/src/stores/terminalPortalStore.ts";
      const { useTerminalPortalStore } = (await import(storeUrl)) as {
        useTerminalPortalStore: { getState(): { terminals: Map<string, View> } };
      };
      const view = Array.from(useTerminalPortalStore.getState().terminals.values()).find(
        (entry) => entry.environmentId === environmentId && entry.tabId === tab,
      );
      if (!view) throw new Error("terminal not found");
      const buffer = view.terminal.buffer.active;
      const lines: string[] = [];
      for (let index = 0; index < buffer.length; index += 1) {
        lines.push(buffer.getLine(index)?.translateToString(true) ?? "");
      }
      const digest = async (text: string) =>
        Array.from(
          new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
        )
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");
      const markRow = lines.findIndex((line) => line.startsWith("RENDERER-MARK "));
      const hidden = lines.filter((line) => /^HIDDEN-\d+$/u.test(line.trim())).length;
      const snapshot = view.serializeAddon.serialize();
      return {
        rows: view.terminal.rows,
        cols: view.terminal.cols,
        viewportY: buffer.viewportY,
        markRow,
        hiddenLines: hidden,
        selection: view.terminal.getSelection(),
        bufferDigest: await digest(lines.join("\n")),
        snapshotDigest: await digest(snapshot),
        snapshotHasMark: snapshot.includes("RENDERER-MARK https://example.invalid/renderer-check"),
        domRows:
          document
            .querySelector(`[data-terminal-tab-id="${tab}"] .xterm-rows`)
            ?.textContent?.includes("RENDERER-MARK") ?? false,
      };
    },
    { environmentId, tab },
  );
}

/** The centre of a cell of a terminal's screen, in page coordinates. */
async function cellPoint(
  page: Page,
  tab: string,
  column: number,
  row: number,
  cols: number,
  rows: number,
) {
  const box = (await host(page, tab).locator(".xterm-screen").boundingBox())!;
  return {
    x: box.x + ((column + 0.5) * box.width) / cols,
    y: box.y + ((row + 0.5) * box.height) / rows,
  };
}

/** Main-thread time from Chromium's own counters (`Performance.getMetrics`), in ms. */
async function mainThreadMs(cdp: CDPSession) {
  const { metrics } = (await cdp.send("Performance.getMetrics")) as {
    metrics: { name: string; value: number }[];
  };
  const read = (name: string) =>
    (metrics.find((metric) => metric.name === name)?.value ?? 0) * 1000;
  return {
    task: read("TaskDuration"),
    script: read("ScriptDuration"),
    layout: read("LayoutDuration"),
    style: read("RecalcStyleDuration"),
  };
}

function mainThreadDelta(
  before: Awaited<ReturnType<typeof mainThreadMs>>,
  after: Awaited<ReturnType<typeof mainThreadMs>>,
) {
  return {
    taskMs: Math.round(after.task - before.task),
    scriptMs: Math.round(after.script - before.script),
    layoutMs: Math.round(after.layout - before.layout),
    styleMs: Math.round(after.style - before.style),
  };
}

/** Frame gaps, long tasks and main-thread time while the column splitter is dragged out and back. */
async function dragSplitter(page: Page, cdp: CDPSession) {
  const handles = page.locator('[data-slot="resizable-handle"]');
  const boxes = await handles.evaluateAll((elements) =>
    elements.map((element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, height: rect.height };
    }),
  );
  const column = boxes.reduce((tallest, box) => (box.height > tallest.height ? box : tallest));
  await page.evaluate(() => {
    const record = { gaps: [] as number[], tasks: [] as number[], running: true, frame: 0 };
    let last: number | undefined;
    const tick = (at: number) => {
      if (last !== undefined) record.gaps.push(at - last);
      last = at;
      if (record.running) record.frame = requestAnimationFrame(tick);
    };
    record.frame = requestAnimationFrame(tick);
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) record.tasks.push(entry.duration);
    });
    if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
      observer.observe({ type: "longtask" });
    }
    Object.assign(window, { __rendererDrag: { record, observer } });
  });
  if (CPU_THROTTLE > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE });
  const threadBefore = await mainThreadMs(cdp);
  const startedAt = Date.now();
  await page.mouse.move(column.x, column.y);
  await page.mouse.down();
  for (let step = 1; step <= DRAG_STEPS; step += 1) {
    const out = step <= DRAG_STEPS / 2 ? step : DRAG_STEPS - step;
    await page.mouse.move(column.x - (out * DRAG_DISTANCE * 2) / DRAG_STEPS, column.y);
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
  const durationMs = Date.now() - startedAt;
  const mainThread = mainThreadDelta(threadBefore, await mainThreadMs(cdp));
  if (CPU_THROTTLE > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  const { gaps, tasks } = await page.evaluate(() => {
    const { record, observer } = (
      window as unknown as {
        __rendererDrag: {
          record: { gaps: number[]; tasks: number[]; running: boolean; frame: number };
          observer: PerformanceObserver;
        };
      }
    ).__rendererDrag;
    record.running = false;
    cancelAnimationFrame(record.frame);
    for (const entry of observer.takeRecords()) record.tasks.push(entry.duration);
    observer.disconnect();
    return { gaps: record.gaps, tasks: record.tasks };
  });
  return {
    durationMs,
    frames: gaps.length,
    frameGapMs: summarise(gaps),
    framesOver25Ms: gaps.filter((gap) => gap > 25).length,
    framesOver50Ms: gaps.filter((gap) => gap > 50).length,
    longTasks: tasks.length,
    longTaskMs: Math.round(tasks.reduce((sum, value) => sum + value, 0)),
    mainThread,
  };
}

/** Triple-click selects the marker line; copy, link hover and snapshot see it. */
async function behaviourChecks(page: Page, environmentId: string, tab: string) {
  const markerFound = await expect
    .poll(async () => (await inspect(page, environmentId, tab)).markRow, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(0)
    .then(
      () => true,
      () => false,
    );
  if (!markerFound) {
    return { markerFound, selection: false, copy: false, linkPointer: false, snapshot: false };
  }
  const before = await inspect(page, environmentId, tab);
  const row = before.markRow - before.viewportY;
  const line = await cellPoint(page, tab, 3, row, before.cols, before.rows);
  await page.mouse.click(line.x, line.y, { clickCount: 3 });
  const selected = (await inspect(page, environmentId, tab)).selection.trim();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+c" : "Control+Shift+c");
  const copied = await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText().catch(() => null)), {
      timeout: 5_000,
    })
    .toBe("RENDERER-MARK https://example.invalid/renderer-check")
    .then(
      () => true,
      () => false,
    );
  // Hover the middle of the URL: the web-links add-on shows the link pointer.
  const url = await cellPoint(page, tab, 30, row, before.cols, before.rows);
  await page.mouse.move(url.x, url.y - 1);
  await page.mouse.move(url.x, url.y);
  const linkPointer = await expect
    .poll(() => host(page, tab).locator(".xterm-cursor-pointer").count(), { timeout: 5_000 })
    .toBeGreaterThan(0)
    .then(
      () => true,
      () => false,
    );
  await page.mouse.move(5, 5);
  return {
    markerFound,
    selection: selected === "RENDERER-MARK https://example.invalid/renderer-check",
    copy: copied,
    linkPointer,
    snapshot: before.snapshotHasMark,
  };
}

const evidence: {
  failures?: string[];
  run: Record<string, unknown>;
  cells: Record<string, unknown>[];
  contextLoss?: unknown;
} = {
  run: {},
  cells: [],
};

test("WebGL renderer: contexts, splitter drag, behaviour and context loss", async ({ browser }) => {
  test.skip(!LIVE, "Requires a disposable terminal renderer profile");
  test.setTimeout(30 * 60_000);
  expect(Number.isSafeInteger(ROUNDS) && ROUNDS >= 1 && ROUNDS <= 10, "1 to 10 rounds").toBe(true);
  const status = readyProfileStatus(profile);
  const gatewayUrl = status.browserUrl;
  const created: Environment[] = [];
  let context: BrowserContext | undefined;
  let invoke: Invoke | undefined;
  try {
    context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: new URL(gatewayUrl).origin,
    });
    await fetchModulesOutsideChromium(context);
    await countWebglContexts(context);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const login = new URL(mintProfileLoginUrl(profile));
    await page.goto(new URL(`${login.pathname}${login.search}`, gatewayUrl).href, {
      waitUntil: "domcontentloaded",
    });
    invoke = invokeThrough(page, gatewayUrl);
    const fixture = (await invoke<Project[]>("get_projects")).find(
      (project) => project.localPath === status.testProject,
    );
    expect(fixture, "the profile has no seeded fixture project").toBeTruthy();
    evidence.run = {
      profile,
      rounds: ROUNDS,
      cpuThrottle: CPU_THROTTLE,
      dragSteps: DRAG_STEPS,
      dragDistancePx: DRAG_DISTANCE,
      commit: spawnSync("git", ["rev-parse", "--short=9", "HEAD"], {
        cwd: repositoryRoot,
        encoding: "utf8",
      }).stdout.trim(),
      host: {
        platform: process.platform,
        cpus: os.cpus().length,
        model: os.cpus()[0]?.model,
        loadAverage: os.loadavg(),
      },
      browser: browser.version(),
      glRenderer: await glRenderer(page),
      startedAt: new Date().toISOString(),
    };

    progress("creating the environment");
    const environment = await createLocalEnvironment(
      invoke,
      fixture!,
      `${NAME_PREFIX}grid-${Date.now().toString(36)}`,
      created,
    );
    await seedGrid(invoke, environment.id);
    const sessions = new Map<string, string>();
    for (const tab of [...TABS, HIDDEN_TAB]) {
      sessions.set(tab, await terminalSession(invoke, environment.id, tab));
    }
    const bun = bunPath();
    const write = (tab: string, data: string) => terminalWrite(invoke!, sessions.get(tab)!, data);
    // The marker is assembled by printf, so only the output line starts with it.
    const printMarker = (tab: string) =>
      write(tab, "clear; printf 'RENDERER-%s https://example.invalid/%s\\n' MARK renderer-check\n");

    const open = async (renderer: Renderer) => {
      await page.evaluate(
        ([key, webgl]) => {
          if (webgl) localStorage.setItem(key, "webgl");
          else localStorage.removeItem(key);
        },
        [RENDERER_KEY, renderer === "webgl"] as const,
      );
      await page.goto(gatewayUrl, { waitUntil: "domcontentloaded" });
      await dismissStartupDialogs(page, fixture!.name, NAME_PREFIX);
      await selectEnvironment(page, environment);
      for (const tab of TABS) await expect(host(page, tab).locator(".xterm-screen")).toBeVisible();
    };
    const cdp = await context.newCDPSession(page);
    /** Focuses a terminal; returns the main-thread time the focus change cost. */
    const focus = async (tab: string) => {
      await cdp.send("Performance.enable");
      const before = await mainThreadMs(cdp);
      await host(page, tab).click();
      await page.waitForTimeout(500);
      return mainThreadDelta(before, await mainThreadMs(cdp));
    };

    /** Behaviour checks that failed; asserted after every cell has been measured. */
    const failures: string[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const order: Renderer[] = round % 2 === 0 ? ["dom", "webgl"] : ["webgl", "dom"];
      for (const renderer of order) {
        progress(`round ${round + 1}: ${renderer}`);
        for (const tab of TABS) await printMarker(tab);
        await open(renderer);
        // Whether the line written before the reload is still in the restored
        // buffer two seconds later, and the focused terminal's geometry.
        await page.waitForTimeout(2_000);
        const restored = await inspect(page, environment.id, TABS[0]);
        const unfocused = await inspect(page, environment.id, TABS[1]);
        const reload = {
          markerKept: restored.markRow >= 0,
          focusedCols: restored.cols,
          unfocusedCols: unfocused.cols,
        };
        // The behaviour checks run on a line written after the reload.
        await printMarker(TABS[0]);

        await focus(TABS[0]);
        const focusChange = await focus(TABS[1]);
        await focus(TABS[0]);
        const focusedA = await webglState(page);
        await focus(TABS[1]);
        const focusedB = await webglState(page);
        if (renderer === "webgl") {
          expect(focusedA.tabs, "only the focused terminal holds a context").toEqual([TABS[0]]);
          expect(focusedB.tabs, "the context follows focus").toEqual([TABS[1]]);
        } else {
          expect(focusedA.contextsInUse + focusedB.contextsInUse, "no WebGL context").toBe(0);
        }

        await focus(TABS[0]);
        const behaviour = await behaviourChecks(page, environment.id, TABS[0]);

        // The hidden tab receives 200 lines while hidden, then is revealed.
        await write(
          HIDDEN_TAB,
          `clear; for i in $(seq 1 ${HIDDEN_LINES}); do echo HIDDEN-$i; done\n`,
        );
        await page.waitForTimeout(1_500);
        await tabButton(page, environment.id, "pane-a", HIDDEN_TAB).click();
        await expect(host(page, HIDDEN_TAB).locator(".xterm-screen")).toBeVisible();
        await host(page, HIDDEN_TAB).click();
        const hiddenLines = await expect
          .poll(async () => (await inspect(page, environment.id, HIDDEN_TAB)).hiddenLines, {
            timeout: 10_000,
          })
          .toBe(HIDDEN_LINES)
          .then(
            () => HIDDEN_LINES,
            async () => (await inspect(page, environment.id, HIDDEN_TAB)).hiddenLines,
          );
        await page.waitForTimeout(500);
        const afterReveal = await webglState(page);
        if (renderer === "webgl") {
          expect(afterReveal.tabs, "the revealed, focused tab holds the context").toEqual([
            HIDDEN_TAB,
          ]);
        }

        // Drag with two visible terminals streaming and A focused.
        await tabButton(page, environment.id, "pane-a", TABS[0]).click();
        await focus(TABS[0]);
        await write(TABS[2], `clear; ${bun} ${PRODUCER} build ${256 * 1024}\n`);
        await write(TABS[3], `clear; ${bun} ${PRODUCER} build ${256 * 1024}\n`);
        await page.waitForTimeout(2_000);
        const drag = await dragSplitter(page, cdp);
        await write(TABS[2], "\u0003");
        await write(TABS[3], "\u0003");
        const afterDrag = await webglState(page);

        const cell = {
          renderer,
          round: round + 1,
          contexts: { focusedA, focusedB, afterReveal, afterDrag },
          focusChange,
          reload,
          behaviour,
          hiddenLines,
          drag,
        };
        evidence.cells.push(cell);
        progress(
          `${renderer}: drag frame gap p50 ${drag.frameGapMs.p50} p95 ${drag.frameGapMs.p95} max ${drag.frameGapMs.max}, >25ms ${drag.framesOver25Ms}, long tasks ${drag.longTaskMs} ms, main thread ${drag.mainThread.taskMs} ms; focus change ${focusChange.taskMs} ms; contexts ${focusedA.contextsInUse}/${focusedB.contextsInUse}; reload ${JSON.stringify(reload)}`,
        );
        if (Object.values(behaviour).some((passed) => !passed)) {
          failures.push(`${renderer} round ${round + 1}: ${JSON.stringify(behaviour)}`);
        }
        if (hiddenLines !== HIDDEN_LINES) {
          failures.push(`${renderer} round ${round + 1}: ${hiddenLines} hidden lines`);
        }
      }
    }

    evidence.failures = failures;
    progress("context loss");
    await printMarker(TABS[0]);
    await open("webgl");
    await focus(TABS[0]);
    const held = await webglState(page);
    expect(held.tabs).toEqual([TABS[0]]);
    const before = await inspect(page, environment.id, TABS[0]);
    const lost = await host(page, TABS[0]).evaluate((element) => {
      const canvas = Array.from(element.querySelectorAll("canvas")).find((candidate) =>
        candidate.getContext("webgl2"),
      );
      const gl = canvas?.getContext("webgl2");
      const extension = gl?.getExtension("WEBGL_lose_context");
      extension?.loseContext();
      return Boolean(extension);
    });
    expect(lost, "the context could be taken").toBe(true);
    await expect(host(page, TABS[0]).locator(".xterm-rows")).toBeVisible({ timeout: 10_000 });
    const fallback = await inspect(page, environment.id, TABS[0]);
    const afterLoss = await webglState(page);
    await write(TABS[0], "printf 'RENDERER-%s\\n' AFTERLOSS\n");
    const echoes = await expect
      .poll(
        () =>
          host(page, TABS[0])
            .locator(".xterm-rows")
            .evaluate((rows) => rows.textContent?.includes("RENDERER-AFTERLOSS") ?? false),
        { timeout: 5_000 },
      )
      .toBe(true)
      .then(
        () => true,
        () => false,
      );
    await focus(TABS[1]);
    await focus(TABS[0]);
    const reclaimed = await webglState(page);
    evidence.contextLoss = {
      bufferKept: before.bufferDigest === fallback.bufferDigest,
      snapshotKept: before.snapshotDigest === fallback.snapshotDigest,
      domRowsShowContent: fallback.domRows,
      contextsInUseAfterLoss: afterLoss.contextsInUse,
      outputAfterLoss: echoes,
      reclaimedAfterRefocus: reclaimed.tabs,
    };
    progress(`context loss: ${JSON.stringify(evidence.contextLoss)}`);
    expect(evidence.contextLoss).toEqual({
      bufferKept: true,
      snapshotKept: true,
      domRowsShowContent: true,
      contextsInUseAfterLoss: 0,
      outputAfterLoss: true,
      reclaimedAfterRefocus: [TABS[0]],
    });
    expect(failures, "selection, copy, links, snapshot and hidden writes in every cell").toEqual(
      [],
    );
  } finally {
    for (const environment of created) {
      if (!invoke) break;
      await invoke("delete_environment", { environmentId: environment.id }).catch(() => undefined);
    }
    await context?.close().catch(() => undefined);
    const file = test.info().outputPath("evidence-terminal-renderer.json");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(evidence, null, 2)}\n`);
    progress(`evidence written to ${file}`);
  }
});
