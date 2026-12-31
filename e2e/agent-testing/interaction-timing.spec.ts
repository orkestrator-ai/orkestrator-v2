/**
 * The interaction timing harness (ui-performance 2007;
 * docs/development/interaction-timing.md). Run it with
 * `mise run timing:interactions`, which starts and removes the disposable
 * profile this spec expects; it skips unless that runner enabled it.
 *
 * Each run is a fresh browser context (an empty cache and module graph, so a
 * view's first open in it is a cold one) that signs in, selects the fixture's
 * local environment and then performs a fixed list of interactions. Each is
 * timed in the page from the input event's own timestamp to the frame that
 * shows its result (`interaction-timing-probe.ts`). The agent interactions
 * use the profile's Claude pointed at `fake-anthropic-model.ts`, so nothing
 * is billed.
 *
 * The report holds interaction names, run numbers and milliseconds. Prompts
 * are fixed marker strings kept in memory; no prompt, terminal output, file
 * content or token is written anywhere.
 */
import { createHash } from "node:crypto";
import { DEFAULT_NATIVE_AGENT_LIVE_WINDOW } from "@orkestrator/protocol/native-agent";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_AGENT_ACCOUNT_ID,
  parseAgentAccountsSnapshot,
} from "@orkestrator/protocol/agent-accounts";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import {
  fakeModelClaudeSettings,
  startFakeAnthropicModel,
  type FakeAnthropicModel,
} from "./fake-anthropic-model";
import {
  installInteractionProbe,
  timeInteraction,
  type ResultCondition,
  type TimedResult,
} from "./interaction-timing-probe";
import { formatTable, median, reduceTimings } from "./interaction-timing-reducer";
import {
  agentPaintFaults,
  WINDOW_MARKER,
  CHAT_OPEN_MARKER,
  COLD_CHAT_MARKER,
  COLD_VISIT_MILESTONES,
  fillCommand,
  followEarlyComposer,
  followInactivePath,
  formatFocusedFirstVisits,
  formatFocusedTranscripts,
  formatWaterfalls,
  installAgentPaintTrace,
  LAST_LATE_LINE,
  performSwitchRun,
  readHeap,
  summarizeFocusedFirstVisits,
  summarizeSwitches,
  SWITCH_PARTS,
  switchEnvironmentKeys,
  switchEnvironmentName,
  switchFocusedPane,
  switchIds,
  switchLayout,
  switchSequence,
  waitForSwitchEnvironment,
  type EarlyComposerResult,
  type InactivePathResult,
  type SwitchEnvironments as SwitchEnvironmentsOf,
  type SwitchHeapReading,
  type SwitchMeasurement,
} from "./environment-switch-timing";
import {
  assistantRow,
  collectStreamTyping,
  displayedDelta,
  submittedUserRow,
  terminalMarker,
  terminalShown,
  timingSamples,
} from "./interaction-timing-samples";
import {
  resolveRuntimeProfile,
  statusManifestPath,
} from "../../apps/desktop/electron/runtime-profile";
import { expandProjectUntilVisible } from "./sidebar-project";

const ENABLED = process.env.ORKESTRATOR_INTERACTION_TIMING === "1";
const SELF_TEST = process.env.ORKESTRATOR_INTERACTION_TIMING_SELF_TEST === "1";
const SLOW_LINK = process.env.ORKESTRATOR_INTERACTION_TIMING_SLOW_LINK === "1";
/** The environment-switch measurement (ui-performance 3001) instead of the list. */
const ENVIRONMENT_SWITCH = process.env.ORKESTRATOR_INTERACTION_TIMING_ENVIRONMENT_SWITCH === "1";
/** `--focused-tabs`: add the agent-focused and file-focused first visits (to-do 8373 task 1). */
const FOCUSED_TABS = process.env.ORKESTRATOR_INTERACTION_TIMING_FOCUSED_TABS === "1";
const SWITCH_KEYS = switchEnvironmentKeys(FOCUSED_TABS);
const SWITCH_STEPS = switchSequence(FOCUSED_TABS);
const FRAMES_DIR = process.env.ORKESTRATOR_INTERACTION_TIMING_FRAMES ?? null;
const RUNS = Number(process.env.ORKESTRATOR_INTERACTION_TIMING_RUNS ?? "1");
const REPORT = process.env.ORKESTRATOR_INTERACTION_TIMING_REPORT;
const PROFILE_FLAGS = process.env.ORKESTRATOR_INTERACTION_TIMING_PROFILE_FLAGS;
/** `--production-renderer`: the profile serves a `vite build` bundle through `vite preview`. */
const PRODUCTION_RENDERER = process.env.ORKESTRATOR_INTERACTION_TIMING_PRODUCTION_RENDERER === "1";
const RENDERER = PRODUCTION_RENDERER
  ? "dev:test production renderer (vite build, served by vite preview)"
  : "dev:test Vite dev server (unbundled modules)";
const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "qa-interaction-timing";
const repositoryRoot = path.resolve(import.meta.dirname, "../..");

test("main document heap readings exclude connected shadow and iframe nodes", async ({ page }) => {
  await page.setContent('<div id="host"></div><iframe srcdoc="<body></body>"></iframe>');
  await expect(page.frameLocator("iframe").locator("body")).toBeAttached();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const before = await readHeap(cdp, 1, 1);
  await page.evaluate(() => {
    const shadow = document.querySelector("#host")!.attachShadow({ mode: "closed" });
    const frameBody = document.querySelector("iframe")!.contentDocument!.body;
    for (let index = 0; index < 32; index += 1) {
      shadow.appendChild(document.createElement("span"));
      frameBody.appendChild(frameBody.ownerDocument.createElement("span"));
    }
  });
  const after = await readHeap(cdp, 1, 1);
  expect(before.mainDocumentDomNodes).toBeGreaterThan(0);
  expect(after.mainDocumentDomNodes).toBe(before.mainDocumentDomNodes);
  expect(after.domNodes).toBeGreaterThan(before.domNodes!);
});

/**
 * The slow-link profile: Chromium's network emulation on the measured page,
 * applied once the app has loaded, so cold chunks and command requests pay it
 * but the first page load (measured elsewhere) does not.
 */
const SLOW_LINK_PROFILE = {
  latencyMs: 150,
  downloadKbps: 1_600,
  uploadKbps: 750,
} as const;

const VIEWPORT = { width: 1440, height: 900 };
const RESULT_TIMEOUT_MS = SLOW_LINK ? 120_000 : 30_000;
const TYPED_KEYS = "interactiontiming20c";
const STREAM_DELTAS = 600;
const LOCAL_ENVIRONMENT = "timing-local";
const OTHER_ENVIRONMENT = "timing-other";
const TERMINAL_PANE = "timing-terminals";
const AGENT_PANE = "timing-agent";
const FIRST_TAB = "timing-term-1";
const SECOND_TAB = "timing-term-2";
const OTHER_TAB = "timing-other-term";
const AGENT_TAB = "timing-agent-tab";
const OPENED_FILE = "server.ts";
const COMPOSER = '[data-testid="shared-native-compose-bar"] [role="textbox"]';
const STOP_BUTTON = '[data-testid="shared-native-compose-bar"] button[title="Stop current query"]';
const STARTUP_BUTTONS = [
  "Continue without Docker",
  "Continue without GitHub CLI",
  "Continue without Claude",
];

type Status = {
  status: string;
  profile: string;
  flavor: string;
  dataDir: string;
  statusPath: string;
  browserUrl: string;
  testProject: string;
  live: Record<string, boolean>;
};
type Project = { id: string; name: string; localPath: string | null };
type Environment = { id: string; name: string; status?: string; worktreePath?: string };
type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

test.describe.configure({ mode: "serial" });

function readyStatus(): Status {
  const command = spawnSync("mise", ["run", "dev:status", "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  if (command.status !== 0) throw new Error("The harness needs a running fixture profile");
  const status = JSON.parse(command.stdout) as Status;
  const expected = resolveRuntimeProfile({
    repositoryRoot,
    requestedId: profile,
    flavor: "agent-test",
  });
  expect(status.profile).toBe(profile);
  expect(status.status, `profile "${profile}" is not running`).toBe("ready");
  expect(status.flavor).toBe("agent-test");
  expect(status.statusPath).toBe(statusManifestPath(expected));
  expect(status.dataDir).toBe(expected.dataDir);
  expect(new URL(status.browserUrl).hostname).toBe("127.0.0.1");
  return status;
}

function mintLoginUrl(): string {
  // The one-shot login URL is parsed in memory and never copied into output.
  const command = spawnSync("mise", ["run", "dev:login", "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  if (command.status !== 0) throw new Error("dev:login failed");
  const login = JSON.parse(command.stdout) as { loginUrl?: unknown };
  if (typeof login.loginUrl !== "string") throw new Error("dev:login returned no login URL");
  return login.loginUrl;
}

function progress(step: string): void {
  console.log(`[interaction-timing] ${new Date().toISOString()} ${step}`);
}

function invokeThrough(page: Page, gatewayUrl: string): Invoke {
  return async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    const response = await page.request.post(new URL("/__orkestrator/invoke", gatewayUrl).href, {
      data: { command, args },
    });
    expect(response.ok(), `${command}: HTTP ${response.status()}`).toBe(true);
    return ((await response.json()) as { result: T }).result;
  };
}

async function signIn(context: BrowserContext, gatewayUrl: string): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  const login = new URL(mintLoginUrl());
  let response = null;
  // Chromium can abort a loopback load when a host interface changes (flake 2340).
  for (let attempt = 1; attempt <= 3 && !response?.ok(); attempt += 1) {
    response = await page
      .goto(new URL(`${login.pathname}${login.search}`, gatewayUrl).href, {
        waitUntil: "domcontentloaded",
      })
      .catch(() => null);
    if (!response?.ok() && attempt < 3) {
      const retry = new URL(mintLoginUrl());
      login.pathname = retry.pathname;
      login.search = retry.search;
    }
  }
  expect(response?.ok() ?? false, "sign-in").toBe(true);
  return page;
}

/** Answers the startup checks' dialogs (no Docker, GitHub CLI or Claude login here). */
async function dismissStartupDialogs(page: Page, fixtureName: string) {
  const expand = page.getByRole("button", { name: `Expand project ${fixtureName}` });
  const collapse = page.getByRole("button", { name: `Collapse project ${fixtureName}` });
  const dialog = page.getByRole("alertdialog");
  let quietSince = Date.now();
  for (const deadline = Date.now() + 120_000; Date.now() < deadline;) {
    for (const label of STARTUP_BUTTONS) {
      const button = page.getByRole("button", { name: label, exact: true });
      if (await button.isVisible()) await button.click({ timeout: 5_000 }).catch(() => undefined);
    }
    if (await dialog.first().isVisible()) quietSince = Date.now();
    else if (!(await expand.or(collapse).first().isVisible())) quietSince = Date.now();
    else if (Date.now() - quietSince >= 2_000) break;
    await settle(page);
  }
  if (await dialog.first().isVisible()) throw new Error("an unexpected startup dialog stayed open");
  await expandProjectUntilVisible(expand, collapse, {
    extraStartupDialogButtons: STARTUP_BUTTONS,
  });
}

/** Waits for two frames and an idle period, so one interaction's tail does not time the next. */
async function settle(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if ("requestIdleCallback" in window)
              requestIdleCallback(() => resolve(), { timeout: 1_000 });
            else setTimeout(resolve, 50);
          }),
        ),
      ),
  );
}

async function seedTerminal(
  invoke: Invoke,
  environmentId: string,
  tabId: string,
  command?: string,
): Promise<string> {
  const created = await invoke<{ sessionId: string } | string>("create_local_terminal_session", {
    environmentId,
    cols: 80,
    rows: 24,
    trackEnvironmentActivity: false,
    terminalKey: tabId,
  });
  const sessionId = typeof created === "string" ? created : created.sessionId;
  await invoke("start_local_terminal_session", { sessionId });
  const marker = terminalMarker(tabId);
  // Split the marker across arguments so shell input echo cannot satisfy the probe.
  const result = await invoke<{ delivered: boolean }>("local_terminal_write", {
    sessionId,
    data: command ?? `printf '%s%s\\n' '${marker.slice(0, 7)}' '${marker.slice(7)}'\n`,
  });
  if (!result.delivered) throw new Error("Fixture terminal did not receive its marker command");
  return sessionId;
}

async function waitForTerminal(page: Page, tabId: string) {
  const condition = terminalShown(tabId);
  await expect(page.locator(condition.selector).filter({ hasText: condition.text })).toBeVisible({
    timeout: 90_000,
  });
}

function terminalLeaf(id: string, tabs: string[]) {
  return {
    kind: "leaf",
    id,
    activeTabId: tabs[0],
    tabs: tabs.map((tab) => ({ id: tab, type: "plain" })),
  };
}

function agentLeaf(environmentId: string) {
  return {
    kind: "leaf",
    id: AGENT_PANE,
    activeTabId: AGENT_TAB,
    tabs: [
      {
        id: AGENT_TAB,
        type: "agent-native",
        displayTitle: "Timing agent",
        nativeAgentData: { environmentId, platform: "claude", isLocal: true },
        initialAgentModel: "haiku",
      },
    ],
  };
}

async function seedLayout(
  invoke: Invoke,
  environmentId: string,
  root: Record<string, unknown>,
  activePaneId = root.kind === "leaf" ? root.id : TERMINAL_PANE,
) {
  const layout = await invoke<{ revision?: number } | null>("get_pane_layout", { environmentId });
  await invoke("save_pane_layout", {
    environmentId,
    expectedRevision: layout?.revision ?? 0,
    layout: { version: PANE_LAYOUT_VERSION, containerId: null, activePaneId, root },
  });
}

/** The fixture's local environment: two terminal tabs beside a Claude tab. */
function localLayout(environmentId: string) {
  return {
    kind: "split",
    id: "timing-split",
    direction: "horizontal",
    sizes: [50, 50],
    depth: 0,
    children: [terminalLeaf(TERMINAL_PANE, [FIRST_TAB, SECOND_TAB]), agentLeaf(environmentId)],
  };
}

async function ensureEnvironment(invoke: Invoke, project: Project, name: string) {
  const existing = (
    await invoke<Environment[]>("get_environments", { projectId: project.id })
  ).find((environment) => environment.name === name);
  const environment =
    existing ??
    (await invoke<Environment>("create_environment", {
      projectId: project.id,
      name,
      environmentType: "local",
      networkAccessMode: "restricted",
    }));
  if (environment.status !== "running") {
    await invoke("start_environment", { environmentId: environment.id });
    await expect
      .poll(
        async () =>
          (await invoke<Environment>("get_environment", { environmentId: environment.id })).status,
        { timeout: 180_000 },
      )
      .toBe("running");
  }
  return environment;
}

function assertIsolatedClaudeAccount(value: unknown) {
  const accounts = parseAgentAccountsSnapshot(value);
  const claude = accounts?.accounts.filter(({ platform }) => platform === "claude") ?? [];
  const account = claude[0];
  if (
    accounts?.active.claude !== DEFAULT_AGENT_ACCOUNT_ID ||
    claude.length !== 1 ||
    account?.id !== DEFAULT_AGENT_ACCOUNT_ID ||
    account.signedIn
  ) {
    throw new Error("The harness requires the profile's isolated, signed-out Claude account");
  }
}

/** Points the profile's isolated Claude home at the loopback model. */
async function configureFakeModel(status: Status, invoke: Invoke, model: FakeAnthropicModel) {
  assertIsolatedClaudeAccount(await invoke("list_agent_accounts"));
  const claudeDir = path.join(status.dataDir, "agent-credentials", "claude");
  await fs.mkdir(claudeDir, { recursive: true });
  if ((await fs.realpath(claudeDir)) !== claudeDir) {
    throw new Error("The profile Claude home must not redirect outside its directory");
  }
  const entries = await fs.readdir(claudeDir);
  if (entries.includes(".credentials.json")) {
    throw new Error("The isolated Claude home already contains credentials");
  }
  const settings = path.join(claudeDir, "settings.json");
  if (entries.includes("settings.json")) {
    // Only a fixture file an earlier harness run wrote may be replaced.
    const previous = JSON.parse(await fs.readFile(settings, "utf8")) as {
      env?: Record<string, unknown>;
    };
    const fixtureKey = (fakeModelClaudeSettings(model.origin).env as Record<string, unknown>)
      .ANTHROPIC_API_KEY;
    if (previous.env?.ANTHROPIC_API_KEY !== fixtureKey)
      throw new Error("The isolated Claude home already contains settings of its own");
  }
  await fs.writeFile(settings, JSON.stringify(fakeModelClaudeSettings(model.origin)));
}

function hostDescription() {
  return {
    hostname: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model ?? null,
    memoryGiB: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
  };
}

function commitDescription() {
  const git = (args: string[]) =>
    spawnSync("git", args, { cwd: repositoryRoot, encoding: "utf8" }).stdout.trim();
  return {
    commit: git(["rev-parse", "--short=9", "HEAD"]),
    // Whether uncommitted changes were measured too; never which.
    dirty: git(["status", "--porcelain", "--untracked-files=no"]).length > 0,
  };
}

// ---------------------------------------------------------------------------
// The interactions

interface RunContext {
  page: Page;
  run: number;
  invoke: Invoke;
  project: Project;
  local: Environment;
  model: FakeAnthropicModel | null;
}

interface Step {
  /** The row names this step records, in the order its conditions are listed. */
  names: string[];
  /** Untimed preparation. */
  prepare?: (context: RunContext) => Promise<void>;
  conditions: (context: RunContext) => ResultCondition[];
  /** Returns as soon as any condition shows, recorded under the first name. */
  first?: boolean;
  input: (context: RunContext) => Promise<unknown>;
  /** Untimed: returns the page to a neutral state for the next step. */
  after?: (context: RunContext) => Promise<void>;
  /** Only with the loopback model (not in the self-test). */
  needsAgent?: boolean;
}

const sidebarEnvironment = (page: Page, name: string) =>
  page.getByText(name, { exact: true }).first();
const composer = (page: Page) =>
  page.getByTestId("shared-native-compose-bar").getByRole("textbox", { name: /^Message Claude/ });
const stopButton = (page: Page) =>
  page.getByTestId("shared-native-compose-bar").getByRole("button", {
    name: "Stop current query",
  });

async function closeWithEscape(page: Page, dialog: ReturnType<Page["getByRole"]>) {
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

async function openLocal(context: RunContext) {
  await sidebarEnvironment(context.page, LOCAL_ENVIRONMENT).click();
  // The tab step left the second terminal tab selected.
  await waitForTerminal(context.page, SECOND_TAB);
}

async function fillComposer(page: Page, text: string) {
  const box = composer(page);
  await expect(box).toBeEditable({ timeout: 180_000 });
  await box.fill(text);
  await expect(
    page
      .getByTestId("shared-native-compose-bar")
      .getByRole("button", { name: "Send", exact: true }),
  ).toBeEnabled({ timeout: 60_000 });
}

async function clearComposer(page: Page) {
  const box = composer(page);
  await box.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await expect(box).toHaveText("");
}

const palette = (page: Page) =>
  page.getByRole("dialog", { name: "Search projects and environments" });
const settingsDialog = (page: Page) => page.getByRole("dialog", { name: "Settings", exact: true });
const createDialog = (page: Page) =>
  page.getByRole("dialog", { name: /Create Ork \(environment\)/ });

const paletteStep: Step = {
  names: ["Cmd+K palette"],
  prepare: async ({ page }) => {
    await page.getByTestId("project-search-trigger").focus();
  },
  conditions: () => [
    { selector: '[role="combobox"][aria-label="Search projects and environments"]' },
  ],
  input: ({ page }) => page.keyboard.press("ControlOrMeta+k"),
  after: ({ page }) => closeWithEscape(page, palette(page)),
};

const settingsStep: Step = {
  names: ["Settings"],
  conditions: () => [{ selector: '[role="dialog"][aria-label="Settings"] nav button' }],
  input: ({ page }) => page.getByRole("button", { name: "Global settings", exact: true }).click(),
  after: ({ page }) => closeWithEscape(page, settingsDialog(page)),
};

function typingStep(name: string): Step {
  return {
    names: [name],
    needsAgent: true,
    conditions: () => [],
    input: async () => undefined,
  };
}

/** The list, in order. `typingStep`s are expanded into one timed key each. */
const STEPS: Step[] = [
  {
    names: ["Switch to another environment"],
    needsAgent: true,
    conditions: () => [terminalShown(OTHER_TAB)],
    input: ({ page }) => sidebarEnvironment(page, OTHER_ENVIRONMENT).click(),
  },
  {
    names: ["Switch back"],
    needsAgent: true,
    conditions: () => [terminalShown(FIRST_TAB)],
    input: ({ page }) => sidebarEnvironment(page, LOCAL_ENVIRONMENT).click(),
  },
  {
    names: ["Switch tab within a pane"],
    needsAgent: true,
    conditions: () => [terminalShown(SECOND_TAB)],
    input: ({ page, local }) =>
      page.locator(`[id="pane-tab:${local.id}:${TERMINAL_PANE}:${SECOND_TAB}"]`).click(),
  },
  paletteStep,
  paletteStep,
  settingsStep,
  settingsStep,
  {
    names: ["New environment dialog"],
    needsAgent: true,
    conditions: () => [{ selector: '[role="dialog"]', text: "Create Ork (environment)" }],
    input: ({ page, project }) =>
      page.getByRole("button", { name: `New environment in ${project.name}`, exact: true }).click(),
    after: ({ page }) => closeWithEscape(page, createDialog(page)),
  },
  {
    names: ["Open the Coordinator"],
    needsAgent: true,
    conditions: () => [{ selector: "#project-panel-coordinator[data-agent-scope]" }],
    input: ({ page, project }) =>
      page
        .getByRole("button", { name: new RegExp(`^${project.name}`) })
        .first()
        .click(),
  },
  {
    names: ["Open the board"],
    needsAgent: true,
    conditions: () => [{ selector: "#project-panel-kanban h3", text: "Backlog" }],
    input: ({ page }) => page.getByRole("tab", { name: "Kanban", exact: true }).click(),
    after: openLocal,
  },
  {
    names: ["Open the files panel"],
    needsAgent: true,
    conditions: () => [{ selector: '[role="tab"]', text: "All files" }],
    input: ({ page }) => page.getByRole("button", { name: "Show file panel" }).click(),
    after: async ({ page }) => {
      await page.getByRole("tab", { name: "All files", exact: true }).click();
      await expect(page.getByRole("button", { name: OPENED_FILE, exact: true })).toBeVisible();
    },
  },
  {
    names: ["Open a file from the tree"],
    needsAgent: true,
    conditions: () => [{ selector: ".monaco-editor .view-lines .view-line" }],
    input: ({ page }) => page.getByRole("button", { name: OPENED_FILE, exact: true }).click(),
    after: async ({ page }) => {
      await page.getByRole("button", { name: "Hide file panel" }).click();
    },
  },
  {
    names: ["Send prompt: row appears", "Send prompt: composer usable again"],
    needsAgent: true,
    prepare: ({ page, run }) => fillComposer(page, `TIMINGSEND${run}X [stream:20]`),
    conditions: ({ run }) => [
      submittedUserRow(`TIMINGSEND${run}X`),
      { selector: `${COMPOSER}[contenteditable="true"]:not([aria-disabled="true"])`, empty: true },
    ],
    input: ({ page }) => composer(page).press("Enter"),
    after: async ({ page, model, run }) => {
      await expect
        .poll(() => model!.callsWith(`TIMINGSEND${run}X`).some((call) => call.streamedAt), {
          timeout: 120_000,
        })
        .toBe(true);
      await expect(stopButton(page)).toHaveCount(0, { timeout: 60_000 });
    },
  },
  {
    names: ["Stop: first acknowledgement"],
    needsAgent: true,
    first: true,
    prepare: async ({ page, run, model }) => {
      await fillComposer(page, `TIMINGHOLD${run}X [hold:timinghold${run}]`);
      await composer(page).press("Enter");
      await expect
        .poll(() => model!.held().includes(`timinghold${run}`), { timeout: 120_000 })
        .toBe(true);
      await expect(stopButton(page)).toBeVisible();
    },
    conditions: () => [
      { selector: '[role="status"]', text: "Stopping" },
      { selector: STOP_BUTTON, absent: true },
    ],
    input: ({ page }) => stopButton(page).click(),
    after: async ({ page, run, model }) => {
      model!.release(`timinghold${run}`);
      await expect(stopButton(page)).toHaveCount(0, { timeout: 60_000 });
    },
  },
  typingStep("Type in the composer, idle"),
  typingStep("Type in the composer beside a streaming turn"),
];

interface LongTaskReading {
  count: number;
  totalMs: number;
}

interface RunResult extends Pick<ReturnType<typeof timingSamples>, "samples" | "details"> {
  errors: Array<{ interaction: string; run: number; kind: string }>;
  streamCoveredTyping: boolean | null;
  streamTypingLongTasks: LongTaskReading | null;
}

async function recover(page: Page) {
  for (let index = 0; index < 2; index += 1) {
    await page.keyboard.press("Escape").catch(() => undefined);
  }
}

async function typeKeys(page: Page): Promise<TimedResult[]> {
  const timings: TimedResult[] = [];
  await composer(page).click();
  let typed = "";
  for (const key of TYPED_KEYS) {
    const expected = typed + key;
    const timed = await timeInteraction(
      page,
      [{ selector: COMPOSER, textEndsWith: expected.slice(-12) }],
      () => page.keyboard.press(key),
      RESULT_TIMEOUT_MS,
    );
    typed = expected;
    timings.push(timed);
  }
  return timings;
}

async function measureTypingLongTasks(page: Page) {
  const reading = await page.evaluateHandle(() => {
    if (!PerformanceObserver.supportedEntryTypes.includes("longtask")) {
      throw new Error("Long Task Timing is unavailable");
    }
    const startedAt = performance.now();
    let count = 0;
    let totalMs = 0;
    const record = (entries: PerformanceEntry[]) => {
      for (const entry of entries) {
        if (entry.startTime < startedAt) continue;
        count += 1;
        totalMs += entry.duration;
      }
    };
    const observer = new PerformanceObserver((list) => record(list.getEntries()));
    observer.observe({ type: "longtask" });
    return {
      finish() {
        record(observer.takeRecords());
        observer.disconnect();
        return { count, totalMs };
      },
    };
  });
  let timings: TimedResult[];
  let longTasks: LongTaskReading;
  try {
    timings = await typeKeys(page);
  } finally {
    try {
      longTasks = await reading.evaluate((value) => value.finish());
    } finally {
      await reading.dispose();
    }
  }
  return { timings, longTasks };
}

async function typeDuringStream(context: RunContext) {
  const { page, model, run } = context;
  const marker = `TIMINGSTREAM${run}X`;
  await fillComposer(page, `${marker} [stream:${STREAM_DELTAS}]`);
  await composer(page).press("Enter");

  const row = page.locator(assistantRow(marker));
  const delta = async () => displayedDelta((await row.textContent()) ?? "", STREAM_DELTAS);
  const active = async () =>
    (await stopButton(page).isVisible()) &&
    model!.callsWith(marker).some((call) => call.answeredAt && !call.streamedAt && !call.aborted);

  try {
    await expect(row).toBeVisible({ timeout: 120_000 });
    let longTasks: LongTaskReading | null = null;
    const timings = await collectStreamTyping({
      total: STREAM_DELTAS,
      readDelta: delta,
      isActive: active,
      waitForDeltaAfter: async (previous) => {
        await expect
          .poll(delta, { timeout: previous === 0 ? 120_000 : 5_000 })
          .toBeGreaterThan(previous);
      },
      type: async () => {
        const measured = await measureTypingLongTasks(page);
        longTasks = measured.longTasks;
        return measured.timings;
      },
    });
    return { timings, longTasks };
  } finally {
    if (await stopButton(page).isVisible()) await stopButton(page).click();
    await expect(stopButton(page)).toHaveCount(0, { timeout: 60_000 });
    await clearComposer(page);
  }
}

async function performRun(context: RunContext): Promise<RunResult> {
  const { samples, details, record } = timingSamples(context.run);
  const result: RunResult = {
    samples,
    details,
    errors: [],
    streamCoveredTyping: null,
    streamTypingLongTasks: null,
  };
  const steps = SELF_TEST ? [paletteStep, settingsStep] : STEPS;
  for (const step of steps) {
    if (step.needsAgent && !context.model) continue;
    const name = step.names[0]!;
    progress(`run ${context.run}: ${name}`);
    try {
      await settle(context.page);
      if (name.startsWith("Type in the composer")) {
        if (name.endsWith("streaming turn")) {
          result.streamCoveredTyping = false;
          const { timings, longTasks } = await typeDuringStream(context);
          if (!timings.length || longTasks === null)
            throw new Error("The renderer stream did not cover the typing batch");
          result.streamCoveredTyping = true;
          result.streamTypingLongTasks = longTasks;
          for (const timed of timings) record([name], timed);
        } else {
          for (const timed of await typeKeys(context.page)) record([name], timed);
          await clearComposer(context.page);
        }
        continue;
      }
      await step.prepare?.(context);
      await settle(context.page);
      const timed = await timeInteraction(
        context.page,
        step.conditions(context),
        () => step.input(context),
        RESULT_TIMEOUT_MS,
        { first: step.first },
      );
      record(step.names, timed, step.first);
      await step.after?.(context);
    } catch (error) {
      // Only the error's class: a Playwright message can quote page markup.
      const kind = error instanceof Error ? error.name : "Error";
      progress(`run ${context.run}: ${name} failed (${kind})`);
      result.errors.push({ interaction: name, run: context.run, kind });
      await recover(context.page);
    }
  }
  return result;
}

async function applySlowLink(context: BrowserContext, page: Page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: SLOW_LINK_PROFILE.latencyMs,
    downloadThroughput: (SLOW_LINK_PROFILE.downloadKbps * 1000) / 8,
    uploadThroughput: (SLOW_LINK_PROFILE.uploadKbps * 1000) / 8,
  });
}

async function newRunPage(
  browser: Browser,
  gatewayUrl: string,
  project: Project,
  focusedAgentEnvironmentId?: string,
) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  await installInteractionProbe(context);
  if (focusedAgentEnvironmentId) await installAgentPaintTrace(context, focusedAgentEnvironmentId);
  const page = await signIn(context, gatewayUrl);
  await dismissStartupDialogs(page, project.name);
  return { context, page };
}

test("interaction timing", async ({ browser }) => {
  test.skip(!ENABLED, "Run through mise run timing:interactions");
  test.skip(ENVIRONMENT_SWITCH, "The environment-switch mode runs its own test");
  if (!REPORT) throw new Error("ORKESTRATOR_INTERACTION_TIMING_REPORT is required");
  if (!Number.isSafeInteger(RUNS) || RUNS < 1) throw new Error("runs must be a positive integer");
  const status = readyStatus();
  const gatewayUrl = status.browserUrl;
  const startedAt = new Date().toISOString();
  const loadBefore = os.loadavg();
  let model: FakeAnthropicModel | null = null;
  const contexts: BrowserContext[] = [];
  const results: RunResult[] = [];
  const setupErrors: string[] = [];
  try {
    const control = await browser.newContext({ viewport: VIEWPORT });
    contexts.push(control);
    const controlPage = await signIn(control, gatewayUrl);
    const invoke = invokeThrough(controlPage, gatewayUrl);
    const project = (await invoke<Project[]>("get_projects")).find(
      (candidate) => candidate.localPath === status.testProject,
    );
    if (!project) throw new Error("the profile has no seeded fixture project");
    // The self-test needs no environment; its steps never read this one.
    let local: Environment = { id: "", name: LOCAL_ENVIRONMENT };

    if (!SELF_TEST) {
      progress("preparing the loopback model and environments");
      model = await startFakeAnthropicModel(0);
      await configureFakeModel(status, invoke, model);
      local = await ensureEnvironment(invoke, project, LOCAL_ENVIRONMENT);
      const other = await ensureEnvironment(invoke, project, OTHER_ENVIRONMENT);
      await seedLayout(invoke, other.id, terminalLeaf("timing-other-pane", [OTHER_TAB]));
      await seedLayout(invoke, local.id, localLayout(local.id));
      await seedTerminal(invoke, local.id, FIRST_TAB);
      await seedTerminal(invoke, local.id, SECOND_TAB);
      await seedTerminal(invoke, other.id, OTHER_TAB);
      // Warm the agent once, so no run waits on the Claude CLI's cold start.
      await controlPage.goto(gatewayUrl, { waitUntil: "domcontentloaded" });
      await dismissStartupDialogs(controlPage, project.name);
      await sidebarEnvironment(controlPage, LOCAL_ENVIRONMENT).click();
      await fillComposer(controlPage, "TIMINGWARMX");
      await composer(controlPage).press("Enter");
      const warmModel = model;
      await expect
        .poll(() => warmModel.callsWith("TIMINGWARMX").some((call) => call.answeredAt), {
          timeout: 300_000,
        })
        .toBe(true);
      await expect(stopButton(controlPage)).toHaveCount(0, { timeout: 120_000 });
      await controlPage.goto("about:blank");
    }

    for (let run = 1; run <= RUNS; run += 1) {
      progress(`run ${run} of ${RUNS}`);
      if (!SELF_TEST) await seedLayout(invoke, local.id, localLayout(local.id));
      const { context, page } = await newRunPage(browser, gatewayUrl, project);
      contexts.push(context);
      try {
        if (!SELF_TEST) {
          await sidebarEnvironment(page, LOCAL_ENVIRONMENT).click();
          await waitForTerminal(page, FIRST_TAB);
          await expect(composer(page)).toBeEditable({ timeout: 180_000 });
        }
        if (SLOW_LINK) await applySlowLink(context, page);
        await settle(page);
        results.push(await performRun({ page, run, invoke, project, local, model }));
      } finally {
        await context.close().catch(() => undefined);
      }
    }
  } catch (error) {
    setupErrors.push(error instanceof Error ? error.name : "Error");
    throw new Error("Interaction timing setup failed");
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    await model?.stop().catch(() => undefined);
    const samples = results.flatMap((result) => result.samples);
    const rows = reduceTimings(samples);
    const table = formatTable(rows);
    const report = {
      schemaVersion: 1,
      harness: "interaction-timing",
      mode: SELF_TEST ? "self-test" : SLOW_LINK ? "slow-link" : "normal",
      ...commitDescription(),
      startedAt,
      finishedAt: new Date().toISOString(),
      host: { ...hostDescription(), loadAverageStart: loadBefore, loadAverageEnd: os.loadavg() },
      browser: { name: browser.browserType().name(), version: browser.version(), headless: true },
      renderer: RENDERER,
      viewport: VIEWPORT,
      profile: {
        name: profile,
        flags: PROFILE_FLAGS ? (JSON.parse(PROFILE_FLAGS) as string[]) : null,
      },
      runs: RUNS,
      slowLink: SLOW_LINK ? { ...SLOW_LINK_PROFILE, appliedAfter: "first page load" } : null,
      method:
        "input event timeStamp to the end of the frame that rendered the result (mutation observer and animation-frame checks confirmed in a message-channel task); Event Timing duration and input delay alongside where Chromium reports them",
      rows,
      samples,
      eventTiming: results.flatMap((result) => result.details),
      streamCoveredTyping: results.map((result) => result.streamCoveredTyping),
      streamTypingLongTasks: results.map((result) => result.streamTypingLongTasks),
      errors: [
        ...results.flatMap((result) => result.errors),
        ...setupErrors.map((kind) => ({ interaction: "setup", run: 0, kind })),
      ],
      table,
    };
    await fs.mkdir(path.dirname(REPORT), { recursive: true });
    await fs.writeFile(REPORT, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\n${table}\n`);
  }
  const errors = results.flatMap((result) => result.errors);
  expect(errors, "every interaction ran").toEqual([]);
  const rows = reduceTimings(results.flatMap((result) => result.samples));
  const missing = rows.filter((row) => row.samples === 0).map((row) => row.interaction);
  expect(missing, "every interaction showed its result at least once").toEqual([]);
  if (SELF_TEST) {
    expect(rows.map((row) => row.interaction)).toEqual(["Cmd+K palette", "Settings"]);
  }
});

// ---------------------------------------------------------------------------
// The environment-switch mode (ui-performance 3001; environment-switch-timing.ts)

type SwitchEnvironments = SwitchEnvironmentsOf<Environment>;

async function populateFocusedTranscript(controlPage: Page, invoke: Invoke, environmentId: string) {
  // Distinct, reproducible payloads so compression cannot collapse the whole window.
  for (let i = 0; i <= DEFAULT_NATIVE_AGENT_LIVE_WINDOW.messages / 2; i++) {
    const marker = `${WINDOW_MARKER}${i}X`;
    const body = Array.from({ length: 46 }, (_, j) =>
      createHash("sha256").update(`${i}/${j}`).digest("base64"),
    ).join(" ");
    if (i % 10 === 0) progress(`populating focused transcript: turn ${i + 1}`);
    await fillComposer(controlPage, `${marker} ${body}`);
    await composer(controlPage).press("Enter");
    await expect(controlPage.locator(assistantRow(marker)).first()).toBeVisible({
      timeout: 60_000,
    });
    await expect(stopButton(controlPage)).toHaveCount(0, { timeout: 60_000 });
  }
  const snapshot = await invoke<{ value?: { messages: unknown[] } }>(
    "get_native_agent_transcript_update",
    {
      environmentId,
      agent: "claude",
      logicalSessionKey: `env-${environmentId}:${switchIds("d").firstAgent}`,
      viewVersion: 1,
      liveWindow: DEFAULT_NATIVE_AGENT_LIVE_WINDOW,
      forceSnapshot: true,
    },
  );
  const count = snapshot.value?.messages.length;
  progress(`focused transcript: ${count} rows`);
  expect(count).toBe(DEFAULT_NATIVE_AGENT_LIVE_WINDOW.messages);
}

async function prepareSwitchEnvironments(
  invoke: Invoke,
  project: Project,
): Promise<{ environments: SwitchEnvironments; firstTerminalOfA: string }> {
  const environments = {} as SwitchEnvironments;
  let firstTerminalOfA = "";
  for (const key of SWITCH_KEYS) {
    const started = await ensureEnvironment(invoke, project, switchEnvironmentName(key));
    // Read it once started, so its worktree path (file-read attribution) is set.
    const environment = await invoke<Environment>("get_environment", {
      environmentId: started.id,
    });
    environments[key] = environment;
    const ids = switchIds(key);
    await seedLayout(
      invoke,
      environment.id,
      switchLayout(environment.id, key, key === "a" ? "second" : "first"),
      switchFocusedPane(key),
    );
    const first = await seedTerminal(
      invoke,
      environment.id,
      ids.firstTerminal,
      fillCommand(ids.firstTerminal),
    );
    if (key === "a") firstTerminalOfA = first;
    await seedTerminal(invoke, environment.id, ids.secondTerminal);
  }
  return { environments, firstTerminalOfA };
}

test("environment switch timing", async ({ browser }) => {
  test.skip(!ENABLED || !ENVIRONMENT_SWITCH, "Run through mise run timing:interactions");
  if (!REPORT) throw new Error("ORKESTRATOR_INTERACTION_TIMING_REPORT is required");
  if (!Number.isSafeInteger(RUNS) || RUNS < 1) throw new Error("runs must be a positive integer");
  const status = readyStatus();
  const gatewayUrl = status.browserUrl;
  const startedAt = new Date().toISOString();
  const loadBefore = os.loadavg();
  let model: FakeAnthropicModel | null = null;
  const contexts: BrowserContext[] = [];
  const measurements: SwitchMeasurement[] = [];
  const heap: SwitchHeapReading[] = [];
  const samples: Parameters<typeof reduceTimings>[0][number][] = [];
  const errors: Array<{ interaction: string; run: number; kind: string }> = [];
  let inactivePath: InactivePathResult | null = null;
  const earlyComposer: Record<string, EarlyComposerResult> = {};
  if (FRAMES_DIR) await fs.mkdir(FRAMES_DIR, { recursive: true });
  try {
    const control = await browser.newContext({ viewport: VIEWPORT });
    contexts.push(control);
    const controlPage = await signIn(control, gatewayUrl);
    const invoke = invokeThrough(controlPage, gatewayUrl);
    const project = (await invoke<Project[]>("get_projects")).find(
      (candidate) => candidate.localPath === status.testProject,
    );
    if (!project) throw new Error("the profile has no seeded fixture project");

    progress(`preparing the loopback model and ${SWITCH_KEYS.length} environments`);
    model = await startFakeAnthropicModel(0);
    await configureFakeModel(status, invoke, model);
    const { environments, firstTerminalOfA } = await prepareSwitchEnvironments(invoke, project);
    // Populate A and B, and warm the remaining bridges. B stops before each timed visit.
    await controlPage.goto(gatewayUrl, { waitUntil: "domcontentloaded" });
    await dismissStartupDialogs(controlPage, project.name);
    if (PRODUCTION_RENDERER) {
      await expect(controlPage.locator("body")).toHaveAttribute(
        "data-orkestrator-dev-profile",
        profile,
      );
      const productionEntry = await controlPage.evaluate(async () => {
        const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
        if (!entry || !new URL(entry.src).pathname.startsWith("/assets/")) return false;
        const source = await (await fetch(entry.src)).text();
        // DEV builds of the entry load this harness. Production eliminates the import.
        return !source.includes("scope-proof-harness") && !("orkestratorScopeProof" in window);
      });
      expect(productionEntry, "production entry is bundled without the DEV harness").toBe(true);
    }
    for (const key of SWITCH_KEYS) {
      const ids = switchIds(key);
      await sidebarEnvironment(controlPage, switchEnvironmentName(key)).click();
      await waitForSwitchEnvironment(
        controlPage,
        environments[key]!.id,
        key,
        key === "a" ? ids.secondAgent : ids.firstAgent,
      );
      if (key === "d") await populateFocusedTranscript(controlPage, invoke, environments[key]!.id);
      if (key === "a" || key === "b") {
        const marker = key === "a" ? CHAT_OPEN_MARKER : COLD_CHAT_MARKER;
        await fillComposer(controlPage, marker);
        await composer(controlPage).press("Enter");
        await expect(controlPage.locator(assistantRow(marker)).first()).toBeVisible({
          timeout: 180_000,
        });
        await expect(stopButton(controlPage)).toHaveCount(0, { timeout: 120_000 });
      }
    }
    await controlPage.goto("about:blank");

    // A sidebar click opens the tab with an unread result. Setup has already
    // read a2's reply, but its acknowledgement can race leaving A. Dismiss
    // that result before a fresh page loads so a1 opens first and a2 stays
    // unvisited until the timed chat click. The product side of that path (a
    // finish recorded after leaving keeps the badge and redirects the next
    // open) is pinned in apps/web/src/hooks/useUnreadEnvironmentSync.test.tsx.
    await invoke("set_environment_unread", { environmentId: environments.a.id, unread: false });

    const coldEnvironment = { environmentId: environments.b.id };
    await invoke("set_environment_unread", { ...coldEnvironment, unread: false });
    const saved = await invoke<{ value?: { identity: { providerSessionId: string } } }>(
      "get_native_agent_session_state_update",
      {
        ...coldEnvironment,
        agent: "claude",
        logicalSessionKey: `env-${environments.b.id}:${switchIds("b").firstAgent}`,
        viewVersion: 1,
        forceSnapshot: true,
      },
    );
    const savedId = saved.value?.identity.providerSessionId;
    if (!savedId) throw new Error("Cold visit needs a saved session");
    const stopColdBridge = async () => {
      await invoke("stop_local_claude_server_cmd", coldEnvironment);
      const status = await invoke<{ running: boolean }>(
        "get_local_claude_server_status",
        coldEnvironment,
      );
      expect(status.running, "B's bridge is stopped at the first visit").toBe(false);
    };

    for (let run = 1; run <= RUNS; run += 1) {
      progress(`environment switch: run ${run} of ${RUNS}`);
      for (const key of SWITCH_KEYS) {
        const { id } = environments[key]!;
        await seedLayout(
          invoke,
          id,
          switchLayout(id, key, "first", key === "b" ? savedId : undefined),
          switchFocusedPane(key),
        );
      }
      const { context, page } = await newRunPage(browser, gatewayUrl, project, environments.d?.id);
      contexts.push(context);
      try {
        if (SLOW_LINK) await applySlowLink(context, page);
        await settle(page);
        const result = await performSwitchRun({
          page,
          context,
          run,
          environments,
          settle,
          resultTimeoutMs: RESULT_TIMEOUT_MS,
          stopColdBridge,
          framesDir: measurements.length === 0 ? FRAMES_DIR : null,
        });
        measurements.push(...result.measurements);
        heap.push(...result.heap);
        samples.push(...result.samples);
      } catch (error) {
        const kind = error instanceof Error ? error.name : "Error";
        progress(`environment switch: run ${run} failed (${kind})`);
        errors.push({ interaction: "environment switch", run, kind });
      } finally {
        await context.close().catch(() => undefined);
      }
    }

    progress("environment switch: inactive-environment path");
    await seedLayout(
      invoke,
      environments.a.id,
      switchLayout(environments.a.id, "a"),
      switchIds("a").terminalsPane,
    );
    const { context, page } = await newRunPage(browser, gatewayUrl, project);
    contexts.push(context);
    const finishedModel = model;
    try {
      inactivePath = await followInactivePath({
        page,
        environments,
        settle,
        afterReload: (reloaded) => dismissStartupDialogs(reloaded, project.name),
        writeFirstTerminal: async (data) => {
          const result = await invoke<{ delivered: boolean }>("local_terminal_write", {
            sessionId: firstTerminalOfA,
            data,
          });
          if (!result.delivered) throw new Error("The terminal did not receive its command");
        },
        agentFinished: (marker) =>
          finishedModel.callsWith(marker).some((call) => Boolean(call.streamedAt)),
        terminalFinished: async () => {
          const { output } = await invoke<{ output: string }>("get_terminal_output_snapshot", {
            sessionId: firstTerminalOfA,
          });
          return output.includes(LAST_LATE_LINE);
        },
      });
    } catch (error) {
      const kind = error instanceof Error ? error.name : "Error";
      errors.push({ interaction: "inactive-environment path", run: 0, kind });
    } finally {
      await context.close().catch(() => undefined);
    }

    for (const act of environments.d ? (["draft", "send"] as const) : []) {
      progress(`environment switch: ${act} before the connection`);
      const { id } = environments.d!;
      await seedLayout(invoke, id, switchLayout(id, "d"), switchFocusedPane("d"));
      const early = await newRunPage(browser, gatewayUrl, project);
      contexts.push(early.context);
      try {
        await settle(early.page);
        earlyComposer[act] = await followEarlyComposer({
          page: early.page,
          environmentId: id,
          act,
          modelCalled: (marker) => finishedModel.callsWith(marker).length > 0,
          timeoutMs: RESULT_TIMEOUT_MS,
        });
      } catch (error) {
        const kind = error instanceof Error ? error.name : "Error";
        errors.push({ interaction: `${act} before the connection`, run: 0, kind });
      } finally {
        await early.context.close().catch(() => undefined);
      }
    }
  } catch (error) {
    errors.push({
      interaction: "setup",
      run: 0,
      kind: error instanceof Error ? error.name : "Error",
    });
    throw new Error("Environment switch timing setup failed");
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    await model?.stop().catch(() => undefined);
    const rows = reduceTimings(samples);
    const summary = summarizeSwitches(measurements);
    const heapByVisited = SWITCH_KEYS.map((_, index) => index + 1).map((visited) => {
      const readings = heap.filter((entry) => entry.visited === visited);
      const values = readings.map((entry) => entry.usedHeapMiB);
      const nodes = readings
        .map((entry) => entry.domNodes)
        .filter((value): value is number => value !== null);
      const mainDocument = readings
        .map((entry) => entry.mainDocumentDomNodes)
        .filter((value): value is number => value !== null);
      return {
        visited,
        readings: readings.length,
        medianUsedHeapMiB: median(values),
        medianDomNodes: median(nodes),
        medianMainDocumentDomNodes: median(mainDocument),
      };
    });
    const table = [
      formatTable(rows),
      "",
      "Switch | samples | highlight median ms | last paint median ms | last paint worst ms | reads median | scroll kept",
      ...summary.map(
        (row) =>
          `${row.switch} | ${row.samples} | ${row.sidebarHighlightMedianMs?.toFixed(1) ?? "-"} | ${row.lastPaintMedianMs?.toFixed(1) ?? "-"} | ${row.lastPaintWorstMs?.toFixed(1) ?? "-"} | ${row.readsMedian ?? "-"} | ${row.scrollKept ?? "-"}`,
      ),
      "",
      "Environments visited | median used JS heap MiB | median Chromium DOM nodes | median main document DOM nodes",
      ...heapByVisited.map(
        (row) =>
          `${row.visited} | ${row.medianUsedHeapMiB ?? "-"} | ${row.medianDomNodes ?? "-"} | ${row.medianMainDocumentDomNodes ?? "-"}`,
      ),
      "",
      ...formatFocusedFirstVisits(measurements),
      ...formatFocusedTranscripts(measurements),
      "",
      ...formatWaterfalls(measurements),
      "",
      `Inactive path: ${inactivePath ? JSON.stringify(inactivePath) : "not completed"}`,
      ...(FOCUSED_TABS ? [`Composer before the connection: ${JSON.stringify(earlyComposer)}`] : []),
    ].join("\n");
    const report = {
      schemaVersion: 1,
      harness: "interaction-timing",
      mode: SLOW_LINK ? "environment-switch-slow-link" : "environment-switch",
      ...commitDescription(),
      startedAt,
      finishedAt: new Date().toISOString(),
      host: { ...hostDescription(), loadAverageStart: loadBefore, loadAverageEnd: os.loadavg() },
      browser: { name: browser.browserType().name(), version: browser.version(), headless: true },
      renderer: RENDERER,
      viewport: VIEWPORT,
      profile: {
        name: profile,
        flags: PROFILE_FLAGS ? (JSON.parse(PROFILE_FLAGS) as string[]) : null,
      },
      runs: RUNS,
      focusedTabs: FOCUSED_TABS,
      slowLink: SLOW_LINK ? { ...SLOW_LINK_PROFILE, appliedAfter: "first page load" } : null,
      method:
        "Per switch: input event timeStamp to the frame that rendered the sidebar highlight, tab bar, terminal, agent, or file; last paint is the latest. The populated agent visit also records the first transcript row separately. B also times a saved conversation with its bridge stopped before the click. Requests are tracked from the click until 1.5 s of quiet. Heap is Runtime.getHeapUsage after HeapProfiler.collectGarbage. A separate first activation of the second chat tab in the loaded first environment times the editable composer and first seeded transcript row.",
      rows,
      samples,
      environmentSwitch: {
        summary,
        focusedFirstVisits: summarizeFocusedFirstVisits(measurements),
        measurements,
        heap,
        heapByVisited,
        inactivePath,
        ...(FOCUSED_TABS && { earlyComposer }),
      },
      errors,
      table,
    };
    await fs.mkdir(path.dirname(REPORT), { recursive: true });
    await fs.writeFile(REPORT, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\n${table}\n`);
  }
  // Check the trace in each completed sample even if a separate fixture run failed.
  for (const { run, agentPaintTrace, firstRowMs } of measurements.filter(({ to }) => to === "d")) {
    expect(firstRowMs, `run ${run}: populated transcript painted`).toEqual(expect.any(Number));
    expect(
      agentPaintFaults(agentPaintTrace),
      `run ${run}: focused agent paint dependencies`,
    ).toEqual([]);
  }
  expect(errors, "every run completed").toEqual([]);
  const cold = samples.filter(({ interaction }) => interaction.startsWith("Cold agent visit:"));
  expect(cold).toHaveLength(RUNS * COLD_VISIT_MILESTONES.length);
  expect(
    cold.every(({ durationMs }) => durationMs !== null),
    "every cold milestone paints, the read-only preview row included",
  ).toBe(true);
  const firstChat = samples.filter(({ interaction }) =>
    interaction.startsWith("Open unvisited chat tab:"),
  );
  expect(firstChat, "both first-chat milestones were sampled in each run").toHaveLength(RUNS * 2);
  expect(
    firstChat.every(({ durationMs }) => durationMs !== null),
    "both first-chat milestones paint",
  ).toBe(true);
  expect(inactivePath, "terminal and agent output must be complete on return and reload").toEqual({
    terminalComplete: true,
    agentComplete: true,
    terminalCompleteAfterReload: true,
    agentCompleteAfterReload: true,
  });
  if (FOCUSED_TABS) {
    const safe = { editableWhileConnecting: true, keptWhileConnecting: true, sentOnce: true };
    expect(
      earlyComposer,
      "text typed or sent before the connection is kept, then sent once",
    ).toEqual({ draft: safe, send: safe });
  }
  const firstVisits = measurements.filter(({ to }) => to !== "a");
  expect(firstVisits, "every first visit was sampled in each run").toHaveLength(
    RUNS * SWITCH_STEPS.filter(({ to }) => to !== "a").length,
  );
  for (let run = 1; run <= RUNS; run += 1) {
    expect(
      heap.filter((entry) => entry.run === run).map(({ visited }) => visited),
      `run ${run}: one heap reading per visited environment`,
    ).toEqual(SWITCH_KEYS.map((_, index) => index + 1));
  }
  for (const visit of firstVisits) {
    expect(visit.lastPaintMs, `run ${visit.run}, ${visit.to}: all parts paint`).not.toBeNull();
    expect(
      visit.terminalContentConsistent,
      `run ${visit.run}, ${visit.to}: terminal fill lines appear once each, in order, to the last`,
    ).toBe(true);
  }
  for (const kind of new Set(SWITCH_STEPS.map((step) => step.name))) {
    const complete = measurements.filter(
      (entry) => entry.switch === kind && entry.lastPaintMs !== null,
    );
    expect(
      complete.length,
      `${kind}: observed all parts (${SWITCH_PARTS.join(", ")})`,
    ).toBeGreaterThan(0);
    for (const { run, partsMs } of complete) {
      const [highlight, tabBar, ...panes] = partsMs as number[];
      expect(
        Math.max(highlight!, tabBar!),
        `${kind}, run ${run}: highlight and tab bar paint before the pane bodies`,
      ).toBeLessThan(Math.min(...panes));
    }
  }
});
