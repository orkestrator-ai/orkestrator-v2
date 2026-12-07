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
} from "./interaction-timing-probe";
import { formatTable, reduceTimings, type InteractionSample } from "./interaction-timing-reducer";
import {
  resolveRuntimeProfile,
  statusManifestPath,
} from "../../apps/desktop/electron/runtime-profile";

const ENABLED = process.env.ORKESTRATOR_INTERACTION_TIMING === "1";
const SELF_TEST = process.env.ORKESTRATOR_INTERACTION_TIMING_SELF_TEST === "1";
const SLOW_LINK = process.env.ORKESTRATOR_INTERACTION_TIMING_SLOW_LINK === "1";
const RUNS = Number(process.env.ORKESTRATOR_INTERACTION_TIMING_RUNS ?? "1");
const REPORT = process.env.ORKESTRATOR_INTERACTION_TIMING_REPORT;
const PROFILE_FLAGS = process.env.ORKESTRATOR_INTERACTION_TIMING_PROFILE_FLAGS;
const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "qa-interaction-timing";
const repositoryRoot = path.resolve(import.meta.dirname, "../..");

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
type Environment = { id: string; name: string; status?: string };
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
  if (await expand.isVisible()) await expand.click();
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

function terminalShown(tabId: string): ResultCondition {
  return { selector: `[data-terminal-tab-id="${tabId}"]:not(.opacity-0) .xterm-screen` };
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

async function seedLayout(invoke: Invoke, environmentId: string, root: Record<string, unknown>) {
  const layout = await invoke<{ revision?: number } | null>("get_pane_layout", { environmentId });
  const activePaneId = root.kind === "leaf" ? root.id : TERMINAL_PANE;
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
  await expect(context.page.locator(terminalShown(SECOND_TAB).selector)).toBeVisible({
    timeout: 90_000,
  });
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
      {
        selector: '[data-testid="transcript-region"] [data-transcript-item="message"]',
        text: `TIMINGSEND${run}X`,
      },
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

interface RunResult {
  samples: InteractionSample[];
  details: Array<{
    interaction: string;
    run: number;
    eventDurationMs: number | null;
    inputDelayMs: number | null;
  }>;
  errors: Array<{ interaction: string; run: number; kind: string }>;
  streamCoveredTyping: boolean | null;
}

async function recover(page: Page) {
  for (let index = 0; index < 2; index += 1) {
    await page.keyboard.press("Escape").catch(() => undefined);
  }
}

async function typeKeys(
  context: RunContext,
  name: string,
  result: RunResult,
  occurrence: () => number,
) {
  const { page, run } = context;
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
    result.samples.push({
      interaction: name,
      run,
      occurrence: occurrence(),
      durationMs: timed.durationsMs[0] ?? null,
    });
    result.details.push({
      interaction: name,
      run,
      eventDurationMs: timed.eventDurationMs,
      inputDelayMs: timed.inputDelayMs,
    });
  }
  await clearComposer(page);
}

async function performRun(context: RunContext): Promise<RunResult> {
  const result: RunResult = { samples: [], details: [], errors: [], streamCoveredTyping: null };
  const counts = new Map<string, number>();
  const occurrence = (name: string) => () => {
    const next = (counts.get(name) ?? 0) + 1;
    counts.set(name, next);
    return next;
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
          const marker = `TIMINGSTREAM${context.run}X`;
          await fillComposer(context.page, `${marker} [stream:${STREAM_DELTAS}]`);
          await composer(context.page).press("Enter");
          await expect
            .poll(() => context.model!.callsWith(marker).some((call) => call.answeredAt), {
              timeout: 120_000,
            })
            .toBe(true);
          const startedAt = Date.now();
          await typeKeys(context, name, result, occurrence(name));
          const endedAt = Date.now();
          result.streamCoveredTyping = context
            .model!.callsWith(marker)
            .some(
              (call) =>
                call.answeredAt !== undefined &&
                call.answeredAt <= startedAt &&
                (call.streamedAt === undefined || call.streamedAt >= endedAt),
            );
          await stopButton(context.page).click();
          await expect(stopButton(context.page)).toHaveCount(0, { timeout: 60_000 });
        } else {
          await typeKeys(context, name, result, occurrence(name));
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
      const names = step.first ? [name] : step.names;
      const durations = step.first
        ? [
            timed.durationsMs.reduce<number | null>(
              (best, value) =>
                value === null ? best : best === null ? value : Math.min(best, value),
              null,
            ),
          ]
        : timed.durationsMs;
      for (const [index, row] of names.entries()) {
        result.samples.push({
          interaction: row,
          run: context.run,
          occurrence: occurrence(row)(),
          durationMs: durations[index] ?? null,
        });
        result.details.push({
          interaction: row,
          run: context.run,
          eventDurationMs: timed.eventDurationMs,
          inputDelayMs: timed.inputDelayMs,
        });
      }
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

async function newRunPage(browser: Browser, gatewayUrl: string, project: Project) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  await installInteractionProbe(context);
  const page = await signIn(context, gatewayUrl);
  await dismissStartupDialogs(page, project.name);
  return { context, page };
}

test("interaction timing", async ({ browser }) => {
  test.skip(!ENABLED, "Run through mise run timing:interactions");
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
          await expect(page.locator(terminalShown(FIRST_TAB).selector)).toBeVisible({
            timeout: 90_000,
          });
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
    throw error;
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
      renderer: "dev:test Vite dev server (unbundled modules)",
      viewport: VIEWPORT,
      profile: {
        name: profile,
        flags: PROFILE_FLAGS ? (JSON.parse(PROFILE_FLAGS) as string[]) : null,
      },
      runs: RUNS,
      slowLink: SLOW_LINK ? { ...SLOW_LINK_PROFILE, appliedAfter: "first page load" } : null,
      method:
        "input event timeStamp to the end of the frame that rendered the result (MutationObserver plus per-frame check, then requestAnimationFrame and a message-channel task); Event Timing duration and input delay alongside where Chromium reports them",
      rows,
      samples,
      eventTiming: results.flatMap((result) => result.details),
      streamCoveredTyping: results.map((result) => result.streamCoveredTyping),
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
