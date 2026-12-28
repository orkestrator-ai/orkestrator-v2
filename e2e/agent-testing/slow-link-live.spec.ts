/**
 * What one session costs over a slow link, step by step: starting
 * the app, idling, opening an environment, a streamed turn, opening sessions
 * again, and coming back to the app with its files kept (ork-1176; results in docs/development/remote-bandwidth.md,
 * "Slow links measured again"). Against a real `dev:test --fixture` profile.
 *
 * Opt-in (`ORKESTRATOR_AGENT_TEST_LIVE_SLOW_LINK=1`). The provider is the
 * profile's real Claude CLI sent to a loopback model, so nothing is billed. The
 * browser reaches the gateway through its own counting relay
 * (`remote-bandwidth-meter.ts`), which shapes both directions in this process:
 * no host network setting changes. The spec knows no command names, so the same
 * file, with the relay beside it, measures an older commit too.
 *
 * Links: `fixed` is the baseline's (400 kbit/s and 150 ms each way), `lossy` is
 * the same with 100 ms of jitter and 2 % packet loss, and `unshaped` is loopback.
 * `fixed-h2` and `lossy-h2` are the same links with HTTP/2 and TLS, as Tailscale
 * Serve gives a phone: one connection carries everything, so only its totals are
 * known (`wireDown`, `wireUp`), TLS included. Behind the link stands
 * `gateway-front.ts`, which serves the built files as the real gateway does.
 * With the production renderer the link is shaped from the first byte. The
 * development renderer loads hundreds of unbundled modules, so
 * `ORKESTRATOR_AGENT_TEST_SLOW_LINK_FROM=turn` leaves starting and opening
 * unshaped, which is how the baseline of 2026-12-23 was taken.
 *
 * A step ends once every command it sent is answered; then all counters are read at
 * one moment, so its requests and its bytes are the same ones (`measureStep` in
 * `slow-link-support.ts`). `wireDown` and `wireUp` are what arrived; what the link
 * lost and carried again is apart, in `repeatedDown` and `repeatedUp`.
 *
 * The profile's Claude settings are replaced for the run and put back afterwards.
 *
 * The window is a desktop's (1440 x 1000), as in the other harnesses; a phone's
 * narrow layout loads fewer files.
 *
 * Every run is a new browser context and a new environment with one finished
 * chat; a second environment with a long prose chat is shared by all runs. Times
 * come from a clock in the page, which looks for each text every 20 ms.
 *
 * It writes `output/agent-testing/<run id>/slow-link.json`: command names,
 * app file names, counts, bytes and times only, never arguments, answers, tokens or URLs.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
// Not `test` from `./browser-test`: the link is part of what is measured, so the
// app's own files must cross it on Chromium's network path (`DIRECT_SPECS`).
import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import { resolveRuntimeProfile } from "../../apps/desktop/electron/runtime-profile";
import { fakeModelClaudeSettings, startFakeAnthropicModel } from "./fake-anthropic-model";
import {
  loopbackCertificate,
  startGatewayFront,
  trustedKeyHash,
  type GatewayFront,
} from "./gateway-front";
import {
  linkDelta,
  percentile,
  seededRandom,
  startCountingLink,
  type CountingLink,
  type LinkShape,
} from "./remote-bandwidth-meter";
import { expandProjectUntilVisible } from "./sidebar-project";
import {
  measureStep,
  parseSelection,
  replaceFile,
  streamTimes,
  withCleanup,
} from "./slow-link-support";
import { invokeRequestBody } from "./invoke-request";

type Status = { status: string; profile?: string; browserUrl?: string; testProject?: string };
type Project = { id: string; name: string; localPath: string | null };
type Environment = { id: string; name: string; status?: string };
type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
type Model = Awaited<ReturnType<typeof startFakeAnthropicModel>>;
type Sent = { at: number; request: Request; commands: string[]; answered: boolean };

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";
const runId = process.env.ORKESTRATOR_AGENT_TEST_RUN_ID ?? profile;
const LIVE = process.env.ORKESTRATOR_AGENT_TEST_LIVE_SLOW_LINK === "1";
const FIXED: LinkShape = { kbps: 400, latencyMs: 150 };
const LOSSY: LinkShape = { ...FIXED, jitterMs: 100, lossRate: 0.02 };
const LINKS: Record<string, LinkShape & { http2?: true }> = {
  unshaped: {},
  fixed: FIXED,
  lossy: LOSSY,
  "fixed-h2": { ...FIXED, http2: true },
  "lossy-h2": { ...LOSSY, http2: true },
};
const SHAPED_FROM_START = process.env.ORKESTRATOR_AGENT_TEST_SLOW_LINK_FROM !== "turn";
const INVOKE_PATH = "/__orkestrator/invoke";
/** A step has ended once no request was sent for this long, as in the opening spec. */
const QUIET_MS = 2_500;
const PHASE_MAX_MS = 30_000;
/** As long as the baseline's idle window. */
const IDLE_MS = 40_000;
/** About 11 s of streaming at the model's 25 ms, as the baseline's answer. */
const STREAM_LINES = 400;
const LONG_TURNS = 20;
const PROSE_WORDS = 300;
const STEP_MS = 60_000;

const progress = (step: string) =>
  console.log(`[slow-link] ${new Date().toISOString().slice(11, 19)} ${step}`);

test.use({ trace: "off", screenshot: "off", video: "off" });

function mise<T>(task: string): T {
  const command = spawnSync("mise", ["run", task, "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  if (!command.stdout.trim()) throw new Error(`${task} for "${profile}" returned no answer`);
  return JSON.parse(command.stdout) as T;
}

/** Repeatable text that compresses about as prose does, not as repeated log lines. */
function prose(seed: number, words: number): string {
  const random = seededRandom(seed);
  const parts = "ba ce di fo gu ka le mi no pu ra se ti vo wu".split(" ");
  const vocabulary = Array.from({ length: 1_500 }, () =>
    Array.from(
      { length: 1 + Math.floor(random() * 3) },
      () => parts[Math.floor(random() * parts.length)],
    ).join(""),
  );
  // Squared, so a few words are common and most are rare.
  return Array.from(
    { length: words },
    () => vocabulary[Math.floor(random() ** 2 * vocabulary.length)],
  ).join(" ");
}

function commandsOf(request: Request): string[] {
  try {
    const body = invokeRequestBody(request) as {
      command?: string;
      batch?: Array<{ command: string }>;
    };
    return (body.batch ?? [body]).map((entry) => entry.command ?? "(unknown)");
  } catch {
    return ["(coded body)"];
  }
}

/** Notes, on the page's own clock, when each wanted text is first shown. */
function installWatcher() {
  type Watch = { text: string; seen: number | null };
  const state = { wanted: {} as Record<string, Watch>, answer: "", steps: [] as number[][] };
  (window as unknown as { slowLink: typeof state }).slowLink = state;
  const shown = (text: string) => {
    if (!document.body?.textContent?.includes(text)) return false;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.nodeValue?.includes(text)) continue;
      if (node.parentElement?.checkVisibility()) return true;
    }
    return false;
  };
  setInterval(() => {
    for (const watch of Object.values(state.wanted)) {
      if (watch.seen === null && shown(watch.text)) watch.seen = Date.now();
    }
    if (!state.answer) return;
    for (const row of Array.from(document.querySelectorAll("[data-chat-message-index]"))) {
      const text = row.textContent ?? "";
      if (!text.includes(state.answer)) continue;
      const step = Number(/.*step (\d+) of/s.exec(text)?.[1] ?? 0);
      if (step !== (state.steps.at(-1)?.[1] ?? -1)) state.steps.push([Date.now(), step]);
    }
  }, 20);
}

type Watched = { slowLink: { wanted: Record<string, { text: string; seen: number | null }> } };

async function watchFor(page: Page, key: string, text: string) {
  await page.evaluate(
    ([name, wanted]) => {
      (window as unknown as Watched).slowLink.wanted[name!] = { text: wanted!, seen: null };
    },
    [key, text],
  );
}

async function seenAt(page: Page, key: string): Promise<number> {
  const read = () =>
    page
      .evaluate((name) => (window as unknown as Watched).slowLink?.wanted[name]?.seen ?? null, key)
      .catch(() => null);
  await expect.poll(read, { timeout: STEP_MS, intervals: [100] }).not.toBeNull();
  return (await read())!;
}

/** A missing login or a firewalled Docker is reported in a dialog that may come late. */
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

async function click(page: Page, row: Locator): Promise<number> {
  let at = 0;
  await expect(async () => {
    await dismissStartupDialog(page);
    await row.click({ timeout: 1_000, trial: true });
    at = Date.now();
    await row.click({ timeout: 1_000 });
  }).toPass({ timeout: STEP_MS });
  return at;
}

const composerOf = (page: Page) =>
  page.getByTestId("shared-native-compose-bar").getByRole("textbox", { name: /^Message Claude/ });

/** Returns when the prompt was sent. */
async function sendPrompt(page: Page, prompt: string, timeout = STEP_MS): Promise<number> {
  await expect(async () => {
    await dismissStartupDialog(page);
    await expect(composerOf(page)).toBeEditable({ timeout: 500 });
  }).toPass({ timeout });
  await composerOf(page).fill(prompt);
  const sentAt = Date.now();
  await composerOf(page).press("Enter");
  return sentAt;
}

const turnEnded = (page: Page) =>
  expect(page.getByRole("button", { name: /^Stop/ })).toBeHidden({ timeout: STEP_MS });

/** Measures steps of one client: what crossed its link, and what its commands carried. */
class Meter {
  private readonly sent: Sent[] = [];
  readonly steps: Record<string, unknown> = {};

  constructor(
    private readonly page: Page,
    private readonly link: CountingLink,
    private readonly front: GatewayFront,
  ) {
    page.on("request", (request) => {
      if (new URL(request.url()).pathname !== INVOKE_PATH) return;
      const commands = commandsOf(request);
      this.sent.push({ at: Date.now(), request, commands, answered: false });
    });
    const answered = (request: Request) => {
      const entry = this.sent.findLast((candidate) => candidate.request === request);
      if (entry) entry.answered = true;
    };
    page.on("requestfinished", answered);
    page.on("requestfailed", answered);
  }

  async quiet() {
    const started = Date.now();
    while (Date.now() - started < PHASE_MAX_MS) {
      await dismissStartupDialog(this.page);
      if (Date.now() - Math.max(started, this.sent.at(-1)?.at ?? 0) >= QUIET_MS) return;
      await this.page.waitForTimeout(100);
    }
  }

  async step(name: string, run: () => Promise<Record<string, unknown>>) {
    const { link, front, sent } = this;
    const step = await measureStep({ link, front, sent }, run);
    const { times, startedAt, elapsedMs, after, requests, unanswered } = step;
    const delta = linkDelta(step.before, after);
    const invokes = step.sent;
    const http = { headersUp: 0, bodyUp: 0, headersDown: 0, bodyDown: 0 };
    const queuedMs: number[] = [];
    // When each command request was asked for, left the browser and was answered.
    const timeline: string[] = [];
    for (const { at, request, commands } of invokes) {
      const sizes = await request.sizes().catch(() => null);
      if (!sizes) continue;
      http.headersUp += sizes.requestHeadersSize;
      http.bodyUp += sizes.requestBodySize;
      http.headersDown += sizes.responseHeadersSize;
      http.bodyDown += sizes.responseBodySize;
      // Waiting for a connection: a browser opens six to an HTTP/1.1 origin.
      const timing = request.timing();
      const queued = Math.max(0, timing.requestStart);
      queuedMs.push(queued);
      const [from, left, done] = [0, queued, timing.responseEnd].map((ms) =>
        Math.round(at - startedAt + ms),
      );
      timeline.push(`${from} ${left} ${done} ${sizes.responseBodySize}B ${commands.join("+")}`);
    }
    const commands: Record<string, number> = {};
    for (const command of invokes.flatMap((entry) => entry.commands)) {
      commands[command] = (commands[command] ?? 0) + 1;
    }
    this.steps[name] = {
      times,
      elapsedMs,
      // Counted behind the link, where an HTTP/2 connection's requests can be told apart.
      requests,
      // Still unanswered when the counters were read: their bytes are missing here.
      unanswered,
      commands: invokes.flatMap((entry) => entry.commands).length,
      // Everything the link delivered, the app's files included.
      wireDown: delta.downBytes,
      wireUp: delta.upBytes,
      connections: delta.connections,
      // The API alone, as the baseline counted: commands and the event stream.
      apiDown: delta.down.invoke + delta.down.events + delta.down.websocket,
      apiUp: delta.up.invoke + delta.up.events + delta.up.websocket,
      eventsDown: delta.down.events,
      filesDown: delta.down.other,
      filesUp: delta.up.other,
      files: step.files,
      http,
      queuedMs: { p50: percentile(queuedMs, 0.5), max: percentile(queuedMs, 1) },
      peakQueuedBytes: after.peakQueuedBytes,
      lostPackets: delta.lostPackets,
      // What the link carried a second time, on top of `wireDown` and `wireUp`.
      repeatedDown: delta.repeatedDown,
      repeatedUp: delta.repeatedUp,
      byCommand: commands,
      downByFirstCommand: delta.commands,
      timeline,
    };
    progress(
      `  ${name}: ${requests.invoke} requests, ${requests.files} files, ${delta.upBytes} B up, ` +
        `${delta.downBytes} B down, ${JSON.stringify(times)}`,
    );
  }
}

/** What the page saw of the answer to `word`, against when the model wrote it. */
async function shownAnswer(page: Page, model: Model, word: string, sentAt: number) {
  const call = model.callsWith(word).find((entry) => entry.streamedAt)!;
  const steps = await page.evaluate(
    () => (window as unknown as { slowLink: { steps: Array<[number, number]> } }).slowLink.steps,
  );
  return streamTimes({
    steps,
    lines: STREAM_LINES,
    sentAt,
    receivedAt: call.receivedAt,
    answeredAt: call.answeredAt!,
    streamedAt: call.streamedAt!,
  });
}

test("one session over a slow link", async ({ playwright, context }) => {
  test.skip(!LIVE, "set ORKESTRATOR_AGENT_TEST_LIVE_SLOW_LINK=1");
  // Before anything is changed, so a mistyped link fails instead of measuring nothing.
  const { cells, runs } = parseSelection(
    process.env.ORKESTRATOR_AGENT_TEST_SLOW_LINK_CELLS ?? "fixed,lossy",
    process.env.ORKESTRATOR_AGENT_TEST_SLOW_LINK_RUNS ?? "3",
    Object.keys(LINKS),
  );
  test.setTimeout(10 * 60_000 + cells.length * runs * 8 * 60_000);
  const directory = path.join(repositoryRoot, "output", "agent-testing", runId);
  const report = path.join(directory, "slow-link.json");
  // An earlier run's figures must not pass for this one's.
  rmSync(report, { force: true });
  const setup = await context.newPage();
  setup.setDefaultTimeout(STEP_MS);
  const status = mise<Status>("dev:status");
  expect(status.profile).toBe(profile);
  expect(status.status, `profile "${profile}" is not running`).toBe("ready");
  const runtime = resolveRuntimeProfile({
    repositoryRoot,
    requestedId: profile,
    flavor: "agent-test",
  });
  const renderer = path.join(runtime.runtimeDir, "renderer-dist");
  if (SHAPED_FROM_START) {
    expect(existsSync(renderer), "the profile needs --production-renderer").toBe(true);
  }
  await withCleanup(async (defer) => {
    const model = await startFakeAnthropicModel();
    defer(() => model.stop());
    const claudeDir = path.join(runtime.dataDir, "agent-credentials", "claude");
    // The profile's own isolated Claude home, never a real one.
    expect(claudeDir.startsWith(runtime.profileRoot)).toBe(true);
    defer(
      await replaceFile(
        path.join(claudeDir, "settings.json"),
        JSON.stringify(fakeModelClaudeSettings(model.origin)),
      ),
    );
    await setup.goto(mise<{ loginUrl: string }>("dev:login").loginUrl);
    // Straight to the gateway, so never counted or shaped.
    const direct: Invoke = async <T>(command: string, args: Record<string, unknown> = {}) => {
      const answer = await setup.request.post(new URL(INVOKE_PATH, status.browserUrl!).href, {
        data: { command, args },
      });
      expect(answer.ok(), `${command}: HTTP ${answer.status()}`).toBe(true);
      return ((await answer.json()) as { result: T }).result;
    };
    const created = new Set<string>();
    const remove = async (environmentId: string) => {
      await direct("delete_environment", { environmentId });
      created.delete(environmentId);
    };
    defer(async () => {
      for (const environmentId of created) await remove(environmentId).catch(() => undefined);
    });
    const project = (await direct<Project[]>("get_projects")).find(
      ({ localPath }) => localPath === status.testProject,
    )!;

    /** An environment with one Claude tab, and the given prompts already answered. */
    const environmentWith = async (label: string, prompts: string[]): Promise<Environment> => {
      const environment = await direct<Environment>("create_environment", {
        projectId: project.id,
        name: `${label}-${Date.now()}`,
        environmentType: "local",
        networkAccessMode: "restricted",
      });
      created.add(environment.id);
      const environmentId = environment.id;
      await direct("start_environment", { environmentId });
      await expect
        .poll(
          async () => (await direct<Environment>("get_environment", { environmentId })).status,
          { timeout: STEP_MS },
        )
        .toBe("running");
      const layout = await direct<{ revision?: number } | null>("get_pane_layout", {
        environmentId,
      });
      await direct("save_pane_layout", {
        environmentId,
        expectedRevision: layout?.revision ?? 0,
        layout: {
          version: PANE_LAYOUT_VERSION,
          containerId: null,
          activePaneId: "slow-link-pane",
          root: {
            kind: "leaf",
            id: "slow-link-pane",
            activeTabId: "slow-link-agent",
            tabs: [
              {
                id: "slow-link-agent",
                type: "agent-native",
                displayTitle: "Slow link",
                nativeAgentData: { environmentId, platform: "claude", isLocal: true },
                initialAgentModel: "haiku",
              },
            ],
          },
        },
      });
      const row = setup.getByText(environment.name, { exact: true }).first();
      await expandProjectUntilVisible(
        setup.getByRole("button", { name: `Expand project ${project.name}` }),
        row,
        { timeout: STEP_MS, extraStartupDialogButtons: ["Continue without Claude"] },
      );
      await click(setup, row);
      for (const prompt of prompts) {
        await sendPrompt(setup, prompt);
        const answered = () =>
          model
            .callsWith(prompt.slice(0, 24))
            .some((call) => (prompt.includes("[stream:") ? call.streamedAt : call.answeredAt));
        await expect.poll(answered, { timeout: STEP_MS, intervals: [50] }).toBe(true);
        await turnEnded(setup);
      }
      return environment;
    };

    const long = await environmentWith(
      "long",
      Array.from(
        { length: LONG_TURNS },
        (_, turn) => `LONG${String(turn + 1).padStart(2, "0")} ${prose(turn + 1, PROSE_WORDS)}`,
      ),
    );
    const longEnd = `Answer to: LONG${LONG_TURNS} `;
    progress("long chat ready");

    const certificate = loopbackCertificate();
    const browser = await playwright.chromium.launch({
      args: [`--ignore-certificate-errors-spki-list=${trustedKeyHash(certificate)}`],
    });

    defer(() => browser.close());

    const visit = (cell: string, run: number) =>
      withCleanup(async (defer) => {
        const marker = cell.replace("-", "").toUpperCase();
        const tag = `SHORT${marker}${run}`;
        const short = await environmentWith("short", [`${tag} [stream:40] hello`]);
        defer(() => remove(short.id));
        // The setup page leaves, so it neither watches the turn nor shares its reads.
        await setup.goto("about:blank");
        defer(() => setup.goto(new URL("/", status.browserUrl!).href));
        const shape = LINKS[cell]!;
        const front = await startGatewayFront(status.browserUrl!, {
          http2: shape.http2,
          certificate,
          filesFrom: SHAPED_FROM_START ? renderer : undefined,
        });
        defer(() => front.close());
        const link = await startCountingLink(front.url, SHAPED_FROM_START ? shape : {}, run * 100);
        defer(() => link.close());
        const origin = shape.http2 ? link.url.replace("http:", "https:") : link.url;
        const phone = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
        defer(() => phone.close());
        try {
          const page = await phone.newPage();
          page.setDefaultTimeout(STEP_MS);
          await page.addInitScript(installWatcher);
          const meter = new Meter(page, link, front);
          const row = (environment: Environment) =>
            page.getByText(environment.name, { exact: true }).first();
          const login = new URL(mise<{ loginUrl: string }>("dev:login").loginUrl);

          await meter.step("start", async () => {
            const at = Date.now();
            await page
              .goto(new URL(`${login.pathname}${login.search}`, origin).href, {
                waitUntil: "domcontentloaded",
              })
              // Playwright's own message quotes the one-shot login link.
              .catch(() => Promise.reject(new Error("the sign-in page did not load")));
            await watchFor(page, "project", project.name);
            const projectMs = (await seenAt(page, "project")) - at;
            await expandProjectUntilVisible(
              page.getByRole("button", { name: `Expand project ${project.name}` }),
              row(short),
              { timeout: STEP_MS, extraStartupDialogButtons: ["Continue without Claude"] },
            );
            await meter.quiet();
            return { projectMs };
          });
          // Idling costs the same every time; once per link is enough.
          const idle = async (name: string) => {
            if (run > 1) return;
            await meter.step(name, async () => {
              await page.waitForTimeout(IDLE_MS);
              return {};
            });
          };
          await idle("project-idle");

          /** Opens an environment and notes when its last answer and its composer show. */
          const open = async (environment: Environment, text: string) => {
            await watchFor(page, "text", text);
            const at = await click(page, row(environment));
            const textMs = (await seenAt(page, "text")) - at;
            await expect(composerOf(page)).toBeEditable({ timeout: STEP_MS });
            await meter.quiet();
            return { textMs };
          };
          await meter.step("open", () => open(short, `Answer to: ${tag}`));
          link.shape(shape);

          const word = `TURN${marker}${run}`;
          await meter.step("turn", async () => {
            await page.evaluate((answer) => {
              const state = (
                window as unknown as { slowLink: { answer: string; steps: unknown[] } }
              ).slowLink;
              state.answer = answer;
              state.steps = [];
            }, `Answer to: ${word}`);
            const sentAt = await sendPrompt(page, `${word} [stream:${STREAM_LINES}]`);
            const call = () => model.callsWith(word).find((entry) => entry.streamedAt);
            await expect.poll(call, { timeout: STEP_MS, intervals: [50] }).toBeTruthy();
            await turnEnded(page);
            const idleShownMs = Date.now() - call()!.streamedAt!;
            const shown = () => shownAnswer(page, model, word, sentAt);
            await expect
              .poll(async () => (await shown()).lastTextAfterModelMs, { timeout: STEP_MS })
              .not.toBeNull();
            const times = { idleShownMs, ...(await shown()) };
            // What the end of a turn still sends belongs to the turn.
            await meter.quiet();
            return times;
          });
          await page.evaluate(() => {
            (window as unknown as { slowLink: { answer: string } }).slowLink.answer = "";
          });
          await idle("open-idle");
          await meter.step("open-long", () => open(long, longEnd));
          await meter.step("reopen-short", () => open(short, `Answer to: ${word}`));
          await meter.step("reopen-long", () => open(long, longEnd));
          // A new start of the page with the app's files kept, as a phone that comes back.
          await meter.step("relaunch-long", async () => {
            const at = Date.now();
            await page.goto(origin, { waitUntil: "domcontentloaded" });
            await watchFor(page, "text", longEnd);
            await watchFor(page, "name", long.name);
            const nameMs = (await seenAt(page, "name")) - at;
            // The app may or may not come back to the environment it showed.
            let opened: number | null = null;
            if (!(await composerOf(page).isVisible())) {
              await page.waitForTimeout(1_500);
              if (!(await composerOf(page).isVisible())) opened = await click(page, row(long));
            }
            const text = await seenAt(page, "text");
            await meter.quiet();
            return { nameMs, textMs: text - at, textAfterClickMs: opened && text - opened };
          });
          return { cell, run, steps: meter.steps };
        } catch (error) {
          const at = path.join(directory, `${cell}-${run}.png`);
          await phone
            .pages()[0]
            ?.screenshot({ path: at })
            .catch(() => undefined);
          throw error;
        }
      });

    mkdirSync(directory, { recursive: true });
    const commit = spawnSync("git", ["rev-parse", "--short=9", "HEAD"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }).stdout.trim();
    const visits: unknown[] = [];
    // Alternate the links, so a busier spell of the host does not fall on one of them.
    for (let run = 1; run <= runs; run += 1) {
      for (const cell of cells) {
        progress(`${cell} link, run ${run} of ${runs}`);
        visits.push(await visit(cell, run));
        writeFileSync(
          report,
          `${JSON.stringify({ commit, links: LINKS, SHAPED_FROM_START, STREAM_LINES, visits }, null, 2)}\n`,
        );
      }
    }
  });
});
