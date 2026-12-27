/**
 * What a cold visit to an environment with one agent tab costs in requests
 * (ork-1175), against a real `dev:test --fixture --production-renderer`
 * profile.
 *
 * Opt-in (`ORKESTRATOR_AGENT_TEST_LIVE_OPEN_REQUESTS=1`). The provider is the
 * profile's real Claude CLI sent to a loopback model, so nothing is billed.
 * Every run is a new browser context: it signs in on the project screen, waits
 * for the start to go quiet, opens the environment and waits for quiet again.
 * The spec knows nothing about which commands the renderer sends, so the same
 * file measures a commit before and after a change. Use the production
 * renderer: the development one mounts under React StrictMode, whose effects
 * run twice.
 *
 * Two last visits, one of them over a link the browser slows down, compare how
 * many script files an idle window fetched and how soon a finished turn
 * showed, and photograph what the data saving setting says.
 *
 * It writes `output/agent-testing/<run id>/environment-open-requests.json`:
 * command names, counts, bytes, timings and short argument hashes, never
 * arguments, answers, tokens or URLs.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
// Not `test` from `./browser-test`: `linkVisit` measures Chromium's own network path.
import {
  expect,
  test,
  type Browser,
  type Locator,
  type Page,
  type Request,
} from "@playwright/test";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import { resolveRuntimeProfile } from "../../apps/desktop/electron/runtime-profile";
import { fetchModulesOutsideChromium } from "./browser-test";
import { fakeModelClaudeSettings, startFakeAnthropicModel } from "./fake-anthropic-model";
import { expandProjectUntilVisible } from "./sidebar-project";
import { invokeRequestBody } from "./invoke-request";

type Status = { status: string; profile?: string; browserUrl?: string; testProject?: string };
type Project = { id: string; name: string; localPath: string | null };
type Environment = { id: string; name: string; status?: string };
type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
type Sent = { at: number; request: Request; commands: Array<{ command: string; args: string }> };

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";
const runId = process.env.ORKESTRATOR_AGENT_TEST_RUN_ID ?? profile;
const LIVE = process.env.ORKESTRATOR_AGENT_TEST_LIVE_OPEN_REQUESTS === "1";
const RUNS = Math.max(1, Number(process.env.ORKESTRATOR_AGENT_TEST_OPEN_RUNS ?? "3"));
const INVOKE_PATH = "/__orkestrator/invoke";
const TAB_ID = "open-requests-agent";
/** A phase has ended once no request was sent for this long. */
const QUIET_MS = 2_500;
const PHASE_MAX_MS = 15_000;
/** A slow mobile link: every request takes this much longer, at 1.6 Mbit/s. */
const SLOW_LINK = { latency: 400, downloadThroughput: 200_000, uploadThroughput: 96_000 };
/** The longest one step may take, so a stuck run fails at once and names its step. */
const STEP_MS = 20_000;

const progress = (step: string) => console.log(`[open-requests] ${step}`);

test.use({ trace: "off" });

function mise<T>(task: string): T {
  const command = spawnSync("mise", ["run", task, "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  if (!command.stdout.trim()) throw new Error(`${task} for "${profile}" returned no answer`);
  return JSON.parse(command.stdout) as T;
}

const hash = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(value) ?? "")
    .digest("hex")
    .slice(0, 8);

/** The commands one invoke body carries, alone or in a batch, with hashed arguments. */
function commandsOf(request: Request): Sent["commands"] {
  let body: {
    command?: string;
    args?: unknown;
    batch?: Array<{ command: string; args?: unknown }>;
  };
  try {
    body = invokeRequestBody(request) as typeof body;
  } catch {
    return [{ command: "(coded body)", args: "" }];
  }
  return (body.batch ?? [body]).map((entry) => ({
    command: entry.command ?? "(unknown)",
    args: hash(entry.args ?? {}),
  }));
}

/**
 * The fake key is not a login, so the startup check reports none; a host whose
 * firewall blocks containers is told so. Either may come late and cover the page,
 * or the other one: a click on a covered button must not use up the step.
 */
async function dismissStartupDialog(page: Page) {
  const login = page.getByRole("button", { name: /^Continue without / });
  const firewall = page
    .getByRole("dialog", { name: "Docker containers can't reach Orkestrator" })
    .getByRole("button", { name: "Close" });
  for (const button of [login, firewall]) {
    if (await button.first().isVisible()) {
      await button
        .first()
        .click({ timeout: 1_000 })
        .catch(() => undefined);
    }
  }
}

/** Opens the environment, however late a startup dialog comes. */
async function openEnvironment(page: Page, row: Locator) {
  await expect(async () => {
    await dismissStartupDialog(page);
    await row.click({ timeout: 1_000 });
  }).toPass({ timeout: STEP_MS });
}

async function quiet(page: Page, sent: readonly Sent[]) {
  const started = Date.now();
  while (Date.now() - started < PHASE_MAX_MS) {
    await dismissStartupDialog(page);
    if (Date.now() - Math.max(started, sent.at(-1)?.at ?? 0) >= QUIET_MS) return;
    await page.waitForTimeout(100);
  }
}

async function summarize(sent: readonly Sent[], from: number) {
  const requests = sent.filter(({ at }) => at >= from);
  let up = 0;
  let down = 0;
  for (const { request } of requests) {
    const sizes = await request.sizes().catch(() => null);
    if (!sizes) continue;
    up += sizes.requestHeadersSize + sizes.requestBodySize;
    down += sizes.responseHeadersSize + sizes.responseBodySize;
  }
  const calls = requests.flatMap(({ commands }) => commands);
  const byCommand = new Map<string, Record<string, number>>();
  for (const { command, args } of calls) {
    const seen = byCommand.get(command) ?? {};
    seen[args] = (seen[args] ?? 0) + 1;
    byCommand.set(command, seen);
  }
  return {
    requests: requests.length,
    calls: calls.length,
    batches: requests.filter(({ commands }) => commands.length > 1).length,
    upBytes: up,
    downBytes: down,
    // Counts per argument hash: a number above 1 is the same question asked again.
    commands: Object.fromEntries([...byCommand].sort(([a], [b]) => a.localeCompare(b))),
    order: requests.map(
      ({ at, commands }) => `${at - from} ${commands.map(({ command }) => command).join("+")}`,
    ),
  };
}

async function visit(browser: Browser, project: string, environment: Environment) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    await fetchModulesOutsideChromium(context);
    const page = await context.newPage();
    page.setDefaultTimeout(STEP_MS);
    const sent: Sent[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname !== INVOKE_PATH) return;
      sent.push({ at: Date.now(), request, commands: commandsOf(request) });
    });
    const started = Date.now();
    await page.goto(mise<{ loginUrl: string }>("dev:login").loginUrl, {
      waitUntil: "domcontentloaded",
    });
    const expand = page.getByRole("button", { name: `Expand project ${project}` });
    const row = page.getByText(environment.name, { exact: true }).first();
    await expandProjectUntilVisible(expand, row, {
      timeout: STEP_MS,
      extraStartupDialogButtons: ["Continue without Claude"],
    });
    await quiet(page, sent);
    const start = await summarize(sent, started);
    await dismissStartupDialog(page);
    const opened = Date.now();
    await openEnvironment(page, row);
    await expect(
      page
        .getByTestId("shared-native-compose-bar")
        .getByRole("textbox", { name: /^Message Claude/ }),
    ).toBeVisible({ timeout: STEP_MS });
    await expect(page.getByText("[stream:40]").first()).toBeVisible({ timeout: STEP_MS });
    await quiet(page, sent);
    return { start, open: await summarize(sent, opened) };
  } finally {
    await context.close();
  }
}

/**
 * Idle fetches, a finished turn's delay and the setting's words, over one kind of link.
 *
 * Its modules stay on Chromium's own network path (`DIRECT_SPECS` in
 * `browser-test.test.ts`). The link is slowed there, and the app judges it by
 * how long its own files took. Fetched outside Chromium they arrive at once: the
 * slowed window then fetched all 58 scripts and never noticed the slow link.
 */
async function linkVisit(
  browser: Browser,
  names: { project: string; environment: string },
  model: Awaited<ReturnType<typeof startFakeAnthropicModel>>,
  slow: boolean,
  screenshot: string,
) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(STEP_MS);
    const cdp = await context.newCDPSession(page);
    if (slow) {
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", { offline: false, ...SLOW_LINK });
    }
    const sent: Sent[] = [];
    let scripts = 0;
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/assets/") && pathname.endsWith(".js")) scripts += 1;
      if (pathname !== INVOKE_PATH) return;
      sent.push({ at: Date.now(), request, commands: commandsOf(request) });
    });
    await page.goto(mise<{ loginUrl: string }>("dev:login").loginUrl, {
      waitUntil: "domcontentloaded",
    });
    const row = page.getByText(names.environment, { exact: true }).first();
    await expandProjectUntilVisible(
      page.getByRole("button", { name: `Expand project ${names.project}` }),
      row,
      { timeout: STEP_MS, extraStartupDialogButtons: ["Continue without Claude"] },
    );
    await quiet(page, sent);
    const idleScripts = scripts;
    await openEnvironment(page, row);
    const composer = page
      .getByTestId("shared-native-compose-bar")
      .getByRole("textbox", { name: /^Message Claude/ });
    await expect(composer).toBeEditable({ timeout: STEP_MS });
    const prompt = `[stream:${slow ? 21 : 20}] hello`;
    await composer.fill(prompt);
    await composer.press("Enter");
    const streamed = () => model.callsWith(prompt).find((call) => call.streamedAt)?.streamedAt;
    await expect.poll(streamed, { timeout: STEP_MS, intervals: [25] }).toBeTruthy();
    await expect(page.getByRole("button", { name: /^Stop/ })).toBeHidden({ timeout: STEP_MS });
    const finishedAfterMs = Date.now() - streamed()!;
    await page.getByRole("button", { name: "Global settings" }).click();
    const setting = page.getByTestId("data-saving-setting");
    await expect(setting).toBeVisible();
    const says = await setting.getByRole("status").innerText();
    await setting.screenshot({ path: screenshot });
    return { idleScripts, finishedAfterMs, says };
  } finally {
    await context.close();
  }
}

test("a cold visit to an environment with one agent tab", async ({ browser, context }) => {
  test.skip(!LIVE, "set ORKESTRATOR_AGENT_TEST_LIVE_OPEN_REQUESTS=1");
  test.setTimeout(150_000);
  // As the shared `test` does for its default context: nothing is measured here.
  await fetchModulesOutsideChromium(context, { timeout: 0 });
  const page = await context.newPage();
  page.setDefaultTimeout(STEP_MS);
  const status = mise<Status>("dev:status");
  expect(status.profile).toBe(profile);
  expect(status.status, `profile "${profile}" is not running`).toBe("ready");
  const runtime = resolveRuntimeProfile({
    repositoryRoot,
    requestedId: profile,
    flavor: "agent-test",
  });
  const model = await startFakeAnthropicModel();
  try {
    const claudeDir = path.join(runtime.dataDir, "agent-credentials", "claude");
    // The profile's own isolated Claude home, never a real one.
    expect(claudeDir.startsWith(runtime.profileRoot)).toBe(true);
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      path.join(claudeDir, "settings.json"),
      JSON.stringify(fakeModelClaudeSettings(model.origin)),
    );
    await page.goto(mise<{ loginUrl: string }>("dev:login").loginUrl);
    const invoke: Invoke = async <T>(command: string, args: Record<string, unknown> = {}) => {
      const answer = await page.request.post(new URL(INVOKE_PATH, status.browserUrl!).href, {
        data: { command, args },
      });
      expect(answer.ok(), `${command}: HTTP ${answer.status()}`).toBe(true);
      return ((await answer.json()) as { result: T }).result;
    };
    const project = (await invoke<Project[]>("get_projects")).find(
      ({ localPath }) => localPath === status.testProject,
    )!;
    const environment = await invoke<Environment>("create_environment", {
      projectId: project.id,
      name: `open-${Date.now()}`,
      environmentType: "local",
      networkAccessMode: "restricted",
    });
    await invoke("start_environment", { environmentId: environment.id });
    await expect
      .poll(
        async () =>
          (await invoke<Environment>("get_environment", { environmentId: environment.id })).status,
        { timeout: STEP_MS },
      )
      .toBe("running");
    const layout = await invoke<{ revision?: number } | null>("get_pane_layout", {
      environmentId: environment.id,
    });
    await invoke("save_pane_layout", {
      environmentId: environment.id,
      expectedRevision: layout?.revision ?? 0,
      layout: {
        version: PANE_LAYOUT_VERSION,
        containerId: null,
        activePaneId: "open-requests-pane",
        root: {
          kind: "leaf",
          id: "open-requests-pane",
          activeTabId: TAB_ID,
          tabs: [
            {
              id: TAB_ID,
              type: "agent-native",
              displayTitle: "Open requests",
              nativeAgentData: {
                environmentId: environment.id,
                platform: "claude",
                isLocal: true,
              },
              initialAgentModel: "haiku",
            },
          ],
        },
      },
    });

    progress("fixture environment ready");
    // One finished chat, so a visit restores a real session and transcript.
    const row = page.getByText(environment.name, { exact: true }).first();
    await expandProjectUntilVisible(
      page.getByRole("button", { name: `Expand project ${project.name}` }),
      row,
      { timeout: STEP_MS, extraStartupDialogButtons: ["Continue without Claude"] },
    );
    await openEnvironment(page, row);
    const composer = page
      .getByTestId("shared-native-compose-bar")
      .getByRole("textbox", { name: /^Message Claude/ });
    progress("environment opened");
    await expect(async () => {
      await dismissStartupDialog(page);
      await expect(composer).toBeEditable({ timeout: 500 });
    }).toPass({ timeout: STEP_MS });
    await composer.fill("[stream:40] hello");
    await composer.press("Enter");
    await expect
      .poll(() => model.callsWith("[stream:40]").some(({ streamedAt }) => streamedAt), {
        timeout: STEP_MS,
      })
      .toBe(true);
    await expect(page.getByRole("button", { name: /^Stop/ })).toBeHidden({ timeout: STEP_MS });
    progress("chat finished");

    const visits = [];
    for (let run = 0; run < RUNS; run += 1) {
      visits.push(await visit(browser, project.name, environment));
      progress(`visit ${run + 1} of ${RUNS} done`);
    }
    const directory = path.join(repositoryRoot, "output", "agent-testing", runId);
    mkdirSync(directory, { recursive: true });
    const names = { project: project.name, environment: environment.name };
    const links: Record<string, Awaited<ReturnType<typeof linkVisit>>> = {};
    for (const slow of [false, true]) {
      const name = slow ? "slow" : "fast";
      const screenshot = path.join(directory, `data-saving-${name}.png`);
      links[name] = await linkVisit(browser, names, model, slow, screenshot);
      const { idleScripts, finishedAfterMs, says } = links[name];
      progress(
        `${name} link: ${idleScripts} scripts, turn end after ${finishedAfterMs} ms, "${says}"`,
      );
    }
    writeFileSync(
      path.join(directory, "environment-open-requests.json"),
      `${JSON.stringify({ profile, runs: visits, links }, null, 2)}\n`,
    );
    expect(links.slow!.says).toContain("Adapting to a slow connection");
    expect(links.fast!.says).toBe("");
    expect(links.slow!.idleScripts).toBeLessThan(links.fast!.idleScripts);
    for (const { start, open } of visits) {
      const line = ({ requests, calls, upBytes, downBytes }: typeof open) =>
        `${requests} requests (${calls} calls), ${upBytes} B up, ${downBytes} B down`;
      progress(`start ${line(start)}; open ${line(open)}`);
    }
  } finally {
    await model.stop();
  }
});
