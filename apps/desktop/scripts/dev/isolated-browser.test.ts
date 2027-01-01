import { afterEach, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile, readFile, rm, access } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { homedir, tmpdir } from "node:os";
import { testSchedulingPolicy } from "@orkestrator/protocol/node/host-test-scheduler";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { DEFAULT_TEST_TIMEOUT_MS } from "../../../../tests/default-test-timeout.js";
import {
  defaultRuntimeProfileRoots,
  resolveRuntimeProfile,
  statusManifestPath,
} from "../../electron/runtime-profile.js";
import { recordedProcess, resolveElectronHeadless } from "./lifecycle.js";
import { atomicWriteJson, initializeProfile } from "./profile-io.js";
import { parseAgentTestArguments } from "./arguments.js";
import { TOOL_DOWNLOAD_LIMIT_MS } from "./tool-download.js";
import {
  BROWSER_SUITE_PARTS,
  DOCKER_FIXTURE_SHARDS,
  IMAGE_QUALIFICATION_TESTS,
  browserSuiteSpecs,
  cleanWithoutCheckout,
  dockerFixtureShards,
  dockerProfileArguments,
  isolatedLauncherTimeoutMs,
  isolatedProfileArguments,
  resolveBrowserSpecs,
  runIsolatedBrowser,
  splitSpecArguments,
  startupTimeoutMessage,
} from "./isolated-browser.js";

const repositoryRoot = path.resolve(import.meta.dir, "../../../..");

/**
 * The default poll, so a run that is meant to hit the startup deadline keeps the
 * production cadence. (A probe the deadline cuts short reports the deadline, not
 * "Command timed out"; the `status-hang` case pins that.)
 */
const STARTUP_DEADLINE_POLL_MS = 250;

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(mode = "success") {
  const root = await mkdtemp(path.join(tmpdir(), "isolated-browser-test-"));
  roots.push(root);
  const source = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const root = process.env.ORK_ISOLATED_TEST_ROOT;
let mode = process.env.ORK_ISOLATED_TEST_MODE;
const args = process.argv.slice(2);
// The profile a task names; Playwright has none and runs in the main one.
const named = args.indexOf("--profile");
const profile = named >= 0 ? args[named + 1] : process.env.ORKESTRATOR_AGENT_TEST_PROFILE;
if (process.env.ORK_ISOLATED_TEST_FAIL_PROFILE && profile !== process.env.ORK_ISOLATED_TEST_FAIL_PROFILE) mode = "success";
const readyFile = (name) => path.join(root, "ready-" + name);
const browser = path.basename(process.argv[1]) === "bunx";
const task = browser ? "playwright" : args[1];
fs.appendFileSync(path.join(root, "events"), JSON.stringify({ task, profile, args, pid: process.pid, scheduler: process.env.ORKESTRATOR_TEST_SCHEDULER_DIR, workers: process.env.ORKESTRATOR_TEST_HOST_WORKERS, headless: process.env.ORKESTRATOR_AGENT_TEST_HEADLESS, multiReview: process.env.ORKESTRATOR_AGENT_TEST_LIVE_MULTI_REVIEW, coordinator: process.env.ORKESTRATOR_AGENT_TEST_LIVE_COORDINATOR, design: process.env.ORKESTRATOR_AGENT_TEST_LIVE_DESIGN, revisionTokens: process.env.ORKESTRATOR_AGENT_TEST_LIVE_REVISION_TOKENS, tabRequests: process.env.ORKESTRATOR_AGENT_TEST_LIVE_TAB_REQUESTS, containerApproval: process.env.ORKESTRATOR_AGENT_TEST_LIVE_CONTAINER_APPROVAL, claudeTerminal: process.env.ORKESTRATOR_AGENT_TEST_LIVE_CLAUDE_TERMINAL, grokLogin: process.env.ORKESTRATOR_AGENT_TEST_LIVE_GROK_LOGIN, idleObservation: process.env.ORKESTRATOR_AGENT_TEST_LIVE_IDLE_OBSERVATION, mcpUrl: process.env.ORKESTRATOR_AGENT_MCP_URL ?? null, nodeEnv: process.env.NODE_ENV ?? null, claudeCli: process.env.CLAUDE_CLI_PATH ?? null, claudeHome: process.env.CLAUDE_CONFIG_DIR ?? null, codexHome: process.env.CODEX_HOME ?? null, elsewhere: process.env.ORKESTRATOR_AGENT_TEST_SPECS_ELSEWHERE ?? null, path: process.env.PATH, owner: process.env.ORKESTRATOR_AGENT_TEST_OWNER ?? null, reachability: process.env.ORKESTRATOR_HOST_REACHABILITY_CHECK ?? null }) + "\\n");
if (task === "dev:test") {
  if (mode === "startup-fail") process.exit(3);
  fs.writeFileSync(path.join(root, "launcher"), String(process.pid));
  if (mode !== "startup-hang") fs.writeFileSync(readyFile(profile), profile);
  process.on("SIGTERM", () => {
    fs.rmSync(readyFile(profile), { force: true });
    // Longer than an ordinary command gets, as Electron's own quit can take.
    setTimeout(() => { fs.appendFileSync(path.join(root, "launchers-stopped"), profile + "\\n"); process.exit(0); }, mode === "slow-stop" ? 1500 : 0);
  });
  setInterval(() => {
    if (mode === "launcher-dies" && fs.existsSync(path.join(root, "tests-started"))) process.exit(8);
    if (mode === "suite-restarts" && fs.existsSync(path.join(root, "tests-started"))) process.exit(0);
  }, 20);
} else if (task === "dev:status" && mode === "status-hang") {
  // A probe that never answers: only the startup deadline can end the wait.
  setInterval(() => {}, 1000);
} else if (task === "dev:status" && mode === "download-fails") {
  console.log(JSON.stringify({ profile, status: "failed", error: "Could not download the profile's tools: codex download stalled: nothing received for 60s\\nElectron output tail:", live: {} }));
} else if (task === "dev:status" && mode === "slow-download" && !fs.existsSync(path.join(root, "downloaded"))) {
  // One more megabyte each time it is asked, and nothing else while it lasts.
  const count = path.join(root, "probes");
  fs.appendFileSync(count, "x");
  const received = fs.statSync(count).size * 1000000;
  if (received >= 4000000) fs.writeFileSync(path.join(root, "downloaded"), "yes");
  console.log(JSON.stringify({ profile, status: "starting", live: { launcher: true }, toolDownload: { tools: ["codex"], bytesReceived: received, bytesTotal: 9000000 } }));
} else if (task === "dev:status" && mode === "launcher-unseen") {
  // Ready, and the launcher runs, but it is not the start the profile recorded.
  const ready = fs.existsSync(readyFile(profile));
  const launcher = ready ? Number(fs.readFileSync(path.join(root, "launcher"), "utf8")) : undefined;
  console.log(JSON.stringify({ profile, status: ready ? "ready" : "starting", pids: { launcher }, processStartTimes: { launcher: 1000 }, live: { launcher: false, vite: ready, electron: ready, backend: ready } }));
  if (ready) fs.writeFileSync(path.join(root, "answered-ready"), "yes");
} else if (task === "dev:status") {
  const ready = fs.existsSync(readyFile(profile));
  console.log(JSON.stringify({ profile, status: ready ? "ready" : "starting", live: { launcher: ready, vite: ready, electron: ready, backend: ready } }));
} else if (browser) {
  if (!fs.existsSync(readyFile(profile))) process.exit(42);
  for (const companion of (process.env.ORK_ISOLATED_TEST_COMPANIONS ?? "").split(",").filter(Boolean))
    if (!fs.existsSync(readyFile(companion))) process.exit(44);
  // The tasks cannot run any more; the fixture's own files stay for the assertions.
  if (mode === "checkout-deleted") fs.rmSync(path.join(root, "mise.toml"), { force: true });
  fs.writeFileSync(path.join(root, "tests-started"), String(process.pid));
  if (mode === "suite-restarts") setTimeout(() => process.exit(fs.existsSync(path.join(root, "launcher")) ? 0 : 45), 500);
  else if (mode === "test-hang" || mode === "launcher-dies" || (process.env.ORK_ISOLATED_TEST_FAIL_PROFILE && process.env.ORK_ISOLATED_TEST_MODE !== "test-fail")) setInterval(() => {}, 1000);
  else process.exit(mode === "test-fail" ? 7 : 0);
} else if (task === "dev:stop") {
  fs.writeFileSync(path.join(root, "stopped"), "yes");
} else if (task === "dev:reset") {
  if (!fs.existsSync(path.join(root, "stopped"))) process.exit(43);
  fs.writeFileSync(path.join(root, "reset"), "yes");
  if (mode === "cleanup-fail") process.exit(9);
}
`;
  for (const name of ["mise", "bunx"])
    await writeFile(path.join(root, name), source, { mode: 0o755 });
  await writeFile(path.join(root, "mise.toml"), "");
  // The runner looks Docker up on PATH before anything else. Its commands are all faked here, so
  // the lookup must not depend on whether this host has Docker.
  await writeFile(path.join(root, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${root}:${process.env.PATH}`,
    ORK_ISOLATED_TEST_ROOT: root,
    ORK_ISOLATED_TEST_MODE: mode,
  };
  const events = async () =>
    (await readFile(path.join(root, "events"), "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            task: string;
            profile: string;
            args: string[];
            pid: number;
            scheduler: string;
            workers: string;
            headless: string;
            containerApproval?: string;
            claudeTerminal?: string;
            grokLogin?: string;
            coordinator?: string;
            multiReview?: string;
            design?: string;
            idleObservation?: string;
            revisionTokens?: string;
            tabRequests?: string;
            mcpUrl?: string | null;
            owner?: string | null;
            nodeEnv?: string | null;
            claudeCli?: string | null;
            claudeHome?: string | null;
            codexHome?: string | null;
            elsewhere?: string | null;
            path?: string;
            reachability?: string | null;
          },
      );
  // Spread into every run's options: the fakes are ready at once, so a short poll only saves
  // waiting. A run that is meant to hit its startup deadline sets `STARTUP_DEADLINE_POLL_MS`.
  return { root, env, events, statusPollMs: 20 };
}

/**
 * Records the image qualification's arguments and environment, then exits
 * with `code`. It first waits (up to a hang watchdog) for a profile launcher, so a runner
 * that starts profiles only after the qualification records `false`.
 */
async function writeFakeBun(root: string, code = 0) {
  await writeFile(
    path.join(root, "bun"),
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const root = process.env.ORK_ISOLATED_TEST_ROOT;
// A hang watchdog on a wait for the launcher's marker file, not an assertion.
const deadline = Date.now() + 45000;
const record = () => {
  const launcherStarted = fs.existsSync(path.join(root, "launcher"));
  if (!launcherStarted && Date.now() < deadline) return setTimeout(record, 20);
  fs.writeFileSync(path.join(root, "bun-call"), JSON.stringify({
    args: process.argv.slice(2),
    live: process.env.RUN_LIVE_DOCKER_TESTS,
    required: process.env.ORKESTRATOR_QUALIFICATION_REQUIRED,
    image: process.env.ORKESTRATOR_QUALIFICATION_IMAGE,
    launcherStarted,
  }));
  process.exit(${code});
};
record();
`,
    { mode: 0o755 },
  );
}

/** Each profile's own `dev:stop` then `dev:reset`, in the order they ran. */
function cleanupByProfile(events: Array<{ task: string; profile: string }>) {
  const byProfile = new Map<string, string[]>();
  for (const event of events)
    if (event.task === "dev:stop" || event.task === "dev:reset")
      byProfile.set(event.profile, [...(byProfile.get(event.profile) ?? []), event.task]);
  return Object.fromEntries(byProfile);
}

/** Every profile a launcher was started for was stopped and then reset. */
function expectEveryProfileReset(events: Array<{ task: string; profile: string }>) {
  const started = events.filter((event) => event.task === "dev:test").map((e) => e.profile);
  expect(started.length).toBeGreaterThan(0);
  expect(cleanupByProfile(events)).toEqual(
    Object.fromEntries(started.map((profile) => [profile, ["dev:stop", "dev:reset"]])),
  );
}

/**
 * A fake command that would outlast the run (30 s) unless it is stopped. Only
 * a run that waited it out sees `<name>-finished`: the runner stops the whole
 * process group on failure or cancel and awaits its exit before rejecting, so
 * once the run has settled a stopped fake can no longer write the marker.
 */
function sleepingFake(name: string) {
  return `#!/bin/sh
sleep 30
touch "$ORK_ISOLATED_TEST_ROOT/${name}-finished"
`;
}

/**
 * Moves the runner's clock (`performance.now`, which its startup deadlines
 * read) forward by `jump` ms once `condition` first holds, so a deadline that
 * is meant to pass does so on an explicit event instead of after real time.
 * Returns the restore function; call it in a `finally`.
 */
function jumpClockWhen(condition: () => boolean, jump: number) {
  const real = performance.now.bind(performance);
  let offset = 0;
  performance.now = () => {
    if (offset === 0 && condition()) offset = jump;
    return real() + offset;
  };
  return () => {
    performance.now = real;
  };
}

/** Whether `profile`'s `dev:test` launcher has recorded itself. */
function launcherStarted(root: string, profile: string) {
  const events = path.join(root, "events");
  return (
    existsSync(events) &&
    readFileSync(events, "utf8")
      .split("\n")
      .some((line) => line.includes('"task":"dev:test"') && line.includes(`"profile":"${profile}"`))
  );
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

/** The fake was stopped with the run, not waited out to its natural end. */
async function expectStoppedNotWaitedOut(root: string, name: string) {
  expect(await exists(path.join(root, `${name}-finished`))).toBe(false);
}

async function waitForFile(file: string) {
  // A hang watchdog on a wait for a real marker file, not an assertion.
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (
      await access(file).then(
        () => true,
        () => false,
      )
    )
      return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${path.basename(file)}`);
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("runs the targeted spec while the foreground launcher stays alive, then stops and resets", async () => {
  const f = await fixture();
  expect(await runIsolatedBrowser({ ...f, design: true })).toBe(0);
  const events = await f.events();
  const tests = events.find((event) => event.task === "playwright")!;
  expect(tests.args).toContain("e2e/agent-testing/design-canvas.spec.ts");
  expect(tests.scheduler).toContain(tests.profile);
  expect(tests.scheduler).not.toBe(f.env.ORKESTRATOR_TEST_SCHEDULER_DIR);
  expect(tests.workers).toBe("2");
  expect(events.slice(-2).map((event) => event.task)).toEqual(["dev:stop", "dev:reset"]);
  expect(new Set(events.map((event) => event.profile)).size).toBe(1);
  expect(alive(events.find((event) => event.task === "dev:test")!.pid)).toBe(false);
});

test("profile flags replace the credential-free Codex defaults they name", async () => {
  expect(isolatedProfileArguments()).toEqual([
    "--fixture",
    "--headless",
    "--no-agent-credentials",
    "--no-host-seed",
    "--agent-platforms",
    "codex",
  ]);
  expect(
    isolatedProfileArguments([
      "--credential-source",
      "claude",
      "--agent-platforms",
      "codex,claude",
    ]),
  ).toEqual([
    "--fixture",
    "--headless",
    "--credential-source",
    "claude",
    "--agent-platforms",
    "codex,claude",
  ]);
  expect(() => isolatedProfileArguments(["--profile", "other"])).toThrow("Unsupported");
  // A port a host firewall admits (#1930); the reserved ports are still refused.
  expect(isolatedProfileArguments(["--agent-tools-port", "31505"]).slice(-2)).toEqual([
    "--agent-tools-port",
    "31505",
  ]);
  expect(() => isolatedProfileArguments(["--agent-tools-port", "34121"])).toThrow("reserved");
  // Fixture environments without the Docker qualification run (`test:agent:coordinator:surfaces-fake`).
  expect(isolatedProfileArguments(["--fixture-environments", "local,container"]).slice(-2)).toEqual(
    ["--fixture-environments", "local,container"],
  );
  expect(() => isolatedProfileArguments(["--fixture-environments", "remote"])).toThrow(
    "local,container",
  );
  expect(() => isolatedProfileArguments(["--agent-platforms", "nope"])).toThrow("accepts");

  const f = await fixture();
  expect(await runIsolatedBrowser({ ...f, profileArgs: ["--agent-platforms", "opencode"] })).toBe(
    0,
  );
  const launcher = (await f.events()).find((event) => event.task === "dev:test")!;
  expect(launcher.args.slice(2)).toEqual([
    "--profile",
    launcher.profile,
    "--fixture",
    "--headless",
    "--no-agent-credentials",
    "--no-host-seed",
    "--agent-platforms",
    "opencode",
  ]);
});

test("a credential-free run reads nothing from the host installation unless asked", () => {
  // A ticket can forbid reading the production data directory; review
  // preparation runs these suites with no extra flags (#2191's pipeline).
  expect(isolatedProfileArguments(["--no-agent-credentials"])).toEqual([
    "--fixture",
    "--headless",
    "--no-host-seed",
    "--agent-platforms",
    "codex",
    "--no-agent-credentials",
  ]);
  // Passing the flag the runner already adds is harmless.
  expect(
    isolatedProfileArguments(["--no-host-seed"]).filter((a) => a === "--no-host-seed"),
  ).toEqual(["--no-host-seed"]);
  expect(parseAgentTestArguments(isolatedProfileArguments()).hostSeedDisabled).toBe(true);
  // `--host-seed` keeps the local copy, and is forwarded so dev:test also
  // clears an opt-out the profile recorded on an earlier start.
  const seeded = isolatedProfileArguments(["--host-seed"]);
  expect(seeded).toEqual([
    "--fixture",
    "--headless",
    "--no-agent-credentials",
    "--agent-platforms",
    "codex",
    "--host-seed",
  ]);
  expect(parseAgentTestArguments(seeded).hostSeedDisabled).toBe(false);
  expect(() => isolatedProfileArguments(["--host-seed", "--no-host-seed"])).toThrow(
    "cannot be combined",
  );
  // A run that names credential sources reads the host anyway and keeps the copy.
  expect(isolatedProfileArguments(["--credential-source", "claude"])).not.toContain(
    "--no-host-seed",
  );
  // So does one that asks for the production app's dev worktree folder setting.
  expect(isolatedProfileArguments(["--use-dev-worktree-folder"])).not.toContain("--no-host-seed");
  expect(() => isolatedProfileArguments(["--no-host-seed", "--use-dev-worktree-folder"])).toThrow(
    "cannot be combined with --no-host-seed",
  );
});

test("named specs are repeated in one profile without retries", async () => {
  const { specs, repeatEach, profileArgs } = splitSpecArguments([
    "graph-designer-editing.spec.ts",
    "--host-seed",
    "--spec",
    "e2e/agent-testing/web-annotations-gateway.spec.ts",
    "--repeat-each",
    "6",
  ]);
  expect(profileArgs).toEqual(["--host-seed"]);
  expect(repeatEach).toBe(6);

  const f = await fixture();
  expect(await runIsolatedBrowser({ ...f, root: repositoryRoot, specs, repeatEach })).toBe(0);
  const events = await f.events();
  const runs = events.filter((event) => event.task === "playwright");
  // The two specs belong to different parts of the suite, yet share a profile.
  expect(runs).toHaveLength(1);
  expect(runs[0]!.args.slice(4)).toEqual([
    "e2e/agent-testing/graph-designer-editing.spec.ts",
    "e2e/agent-testing/web-annotations-gateway.spec.ts",
    "--repeat-each=6",
    "--retries=0",
    "--workers=1",
  ]);
  expect(runs[0]!.elsewhere).toBeNull();
  expect(events.filter((event) => event.task === "dev:test")).toHaveLength(1);
  expectEveryProfileReset(events);
});

test("a repeated run needs the specs to repeat and a sensible count", () => {
  expect(splitSpecArguments(["--headless"])).toEqual({ specs: [], profileArgs: ["--headless"] });
  expect(() => splitSpecArguments(["--spec"])).toThrow("--spec needs the name");
  expect(() => splitSpecArguments(["--repeat-each", "2"])).toThrow("needs the specs to repeat");
  for (const times of ["0", "two", "1000", ""])
    expect(() => splitSpecArguments(["graph-run-view", "--repeat-each", times])).toThrow(
      "whole number",
    );
});

test("a one-shot run cannot opt out of headless", async () => {
  expect(() => isolatedProfileArguments(["--no-headless"])).toThrow("Unsupported");
  // Passing the flag the runner already adds is harmless.
  expect(parseAgentTestArguments(isolatedProfileArguments(["--headless"])).headless).toBe(true);

  // The flag beats an opt-out in the caller's environment; every suite goes through here.
  const f = await fixture();
  f.env.ORKESTRATOR_AGENT_TEST_HEADLESS = "0";
  expect(
    await runIsolatedBrowser({
      ...f,
      profileArgs: ["--credential-source", "claude", "--agent-platforms", "claude"],
      suite: { label: "live", config: "e2e/agent-testing/playwright.goals.config.ts" },
    }),
  ).toBe(0);
  const launcher = (await f.events()).find((event) => event.task === "dev:test")!;
  expect(launcher.args).toContain("--headless");
  const events = await f.events();
  expect(events.every((event) => event.headless === "1")).toBe(true);
  const tests = events.find((event) => event.task === "playwright")!;
  // A restarted launcher without flags resolves from the test process environment.
  expect(
    resolveElectronHeadless({
      flavor: "agent-test",
      platform: "linux",
      interactive: true,
      env: { ORKESTRATOR_AGENT_TEST_HEADLESS: tests.headless },
    }).headless,
  ).toBe(true);
  expect(f.env.ORKESTRATOR_AGENT_TEST_HEADLESS).toBe("0");
});

test("another suite runs its own config and opt-in in a profile the caller names", async () => {
  const f = await fixture();
  expect(
    await runIsolatedBrowser({
      ...f,
      design: true,
      profile: "qa-coordinator-claude-test",
      profileArgs: ["--credential-source", "claude", "--agent-platforms", "claude"],
      suite: {
        label: "live coordinator (claude)",
        config: "e2e/agent-testing/playwright.coordinator.config.ts",
        env: { ORKESTRATOR_AGENT_TEST_LIVE_COORDINATOR: "1" },
      },
    }),
  ).toBe(0);
  const events = await f.events();
  expect(new Set(events.map((event) => event.profile))).toEqual(
    new Set(["qa-coordinator-claude-test"]),
  );
  const tests = events.find((event) => event.task === "playwright")!;
  expect(tests.args).toEqual([
    "playwright",
    "test",
    "--config",
    "e2e/agent-testing/playwright.coordinator.config.ts",
    "--workers=1",
  ]);
  expect(tests.coordinator).toBe("1");
  expect(events.find((event) => event.task === "dev:test")!.args.slice(4)).toEqual([
    "--fixture",
    "--headless",
    "--credential-source",
    "claude",
    "--agent-platforms",
    "claude",
  ]);
  expect(events.slice(-2).map((event) => event.task)).toEqual(["dev:stop", "dev:reset"]);
});

test("companion profiles start after the main one, stay up for the suite, and are reset with it", async () => {
  const f = await fixture();
  f.env.ORK_ISOLATED_TEST_COMPANIONS = "qa-node-leaf-test";
  expect(
    await runIsolatedBrowser({
      ...f,
      profile: "qa-node-desk-test",
      companionProfiles: ["qa-node-leaf-test"],
      profileArgs: ["--no-agent-credentials", "--agent-platforms", "pi"],
      suite: {
        label: "two-profile suite",
        config: "e2e/agent-testing/playwright.coordinator-node-mail-fake.config.ts",
        env: { ORKESTRATOR_AGENT_TEST_NODE_MAIL_LEAF_PROFILE: "qa-node-leaf-test" },
      },
    }),
  ).toBe(0);
  const events = await f.events();
  const starts = events.filter((event) => event.task === "dev:test");
  expect(starts.map((event) => event.profile)).toEqual(["qa-node-desk-test", "qa-node-leaf-test"]);
  // Both get the same flags.
  expect(new Set(starts.map((event) => JSON.stringify(event.args.slice(4))))).toEqual(
    new Set([
      JSON.stringify([
        "--fixture",
        "--headless",
        "--no-host-seed",
        "--no-agent-credentials",
        "--agent-platforms",
        "pi",
      ]),
    ]),
  );
  expect(events.find((event) => event.task === "playwright")!.profile).toBe("qa-node-desk-test");
  // Profiles are cleaned side by side, each stopped before it is reset.
  expect(cleanupByProfile(events)).toEqual({
    "qa-node-desk-test": ["dev:stop", "dev:reset"],
    "qa-node-leaf-test": ["dev:stop", "dev:reset"],
  });
  for (const start of starts) expect(alive(start.pid)).toBe(false);
});

test("a profile that fails to start stops the run before its companions and is still reset", async () => {
  const f = await fixture("startup-hang");
  // The deadline passes only once the hanging launcher has recorded itself, so
  // a slow host cannot stop it before it starts; the generous budget is only a
  // watchdog for a launcher that never runs.
  const startupTimeoutMs = 60_000;
  const restoreClock = jumpClockWhen(
    () => launcherStarted(f.root, "qa-node-desk-test"),
    startupTimeoutMs + 1,
  );
  try {
    await expect(
      runIsolatedBrowser({
        ...f,
        profile: "qa-node-desk-test",
        companionProfiles: ["qa-node-leaf-test"],
        startupTimeoutMs,
        statusPollMs: STARTUP_DEADLINE_POLL_MS,
      }),
    ).rejects.toThrow("startup timed out");
  } finally {
    restoreClock();
  }
  const events = await f.events();
  expect(events.some((event) => event.task === "playwright")).toBe(false);
  // The main profile never got ready, so the companion was never started
  // and is not touched; the main one is cleaned as before.
  expect(
    events
      .filter((event) => ["dev:test", "dev:stop", "dev:reset"].includes(event.task))
      .map((event) => `${event.task} ${event.profile}`),
  ).toEqual([
    "dev:test qa-node-desk-test",
    "dev:stop qa-node-desk-test",
    "dev:reset qa-node-desk-test",
  ]);
});

test("a status probe cut short by the startup deadline reports the deadline", async () => {
  // The probe never answers, so the deadline is the only thing that can end it:
  // whichever of the loop's check and the probe's own cut a slow host reaches
  // first, the failure is the startup timeout and not "Command timed out".
  const f = await fixture("status-hang");
  await expect(runIsolatedBrowser({ ...f, startupTimeoutMs: 300 })).rejects.toThrow(
    "Isolated profile startup timed out",
  );
  const events = await f.events();
  expect(events.some((event) => event.task === "playwright")).toBe(false);
  expect(events.slice(-2).map((event) => event.task)).toEqual(["dev:stop", "dev:reset"]);
});

test("a profile that says it is ready but is not seen as live names the process", async () => {
  const f = await fixture("launcher-unseen");
  const startupTimeoutMs = 60_000;
  // The limit passes once a probe has answered "ready", which the runner reads
  // before it looks at the clock again.
  const restoreClock = jumpClockWhen(
    () => existsSync(path.join(f.root, "answered-ready")),
    startupTimeoutMs + 1,
  );
  try {
    await expect(
      runIsolatedBrowser({ ...f, profile: "qa-unseen", startupTimeoutMs }),
    ).rejects.toThrow(
      /^Isolated profile startup timed out: qa-unseen last reported ready; not seen as live: launcher \(PID \d+ runs; its start time differs from the recorded one by \d+ ms\)$/,
    );
  } finally {
    restoreClock();
  }
  expect((await f.events()).some((event) => event.task === "playwright")).toBe(false);
});

test("a startup timeout says only what it can tell about a process it did not see", () => {
  const recorded = 1_700_000_000_000;
  const reason = (
    pid: number,
    started: number | null,
    identity?: { recorded: string; now: string | null },
  ) =>
    startupTimeoutMessage(
      "qa",
      {
        status: "ready",
        live: { vite: true, electron: true, backend: true },
        pids: { launcher: pid },
        processStartTimes: {
          launcher: recorded,
          ...(identity ? { linuxIdentities: { launcher: identity.recorded } } : {}),
        },
      },
      { startTimeOf: () => started, identityOf: () => identity?.now ?? null },
    ).replace(/^.*not seen as live: launcher /, "");
  const running = `(PID ${process.pid} runs`;
  // `ps` failing says nothing about whether the process exited.
  expect(reason(process.pid, null)).toBe(`${running}, but its start time could not be read)`);
  for (const started of [recorded, recorded + 999])
    expect(reason(process.pid, started)).toBe(
      `${running} and matches its record now, although the last status did not see it)`,
    );
  for (const apart of [1_500, 2_000])
    expect(reason(process.pid, recorded - apart)).toBe(
      `${running}; its start time differs from the recorded one by ${apart} ms)`,
    );
  // A recorded identity decides alone: a clock correction moves the start time.
  expect(reason(process.pid, recorded - 2_000, { recorded: "boot:1", now: "boot:1" })).toBe(
    `${running} and matches its record now, although the last status did not see it)`,
  );
  expect(reason(process.pid, recorded, { recorded: "boot:1", now: "boot:201" })).toBe(
    `(PID ${process.pid} now belongs to another process than the recorded one)`,
  );
  expect(reason(process.pid, recorded, { recorded: "boot:1", now: null })).toBe(
    `${running}, but its identity could not be read)`,
  );
  expect(reason(fakePid(1), recorded)).toBe(`(PID ${fakePid(1)} is not running)`);
});

test("a companion profile must not repeat the main one", async () => {
  const f = await fixture();
  await expect(
    runIsolatedBrowser({ ...f, profile: "qa-same", companionProfiles: ["qa-same"] }),
  ).rejects.toThrow("Companion profiles must be distinct");
});

test("the full task splits the whole configured suite between profiles and preserves Playwright failure", async () => {
  const f = await fixture("test-fail");
  // Inherited, this would drop the design specs from the part that runs them,
  // while the last part leaves them to it.
  f.env.ORKESTRATOR_AGENT_TEST_SPECS_ELSEWHERE = "design-canvas.spec.ts";
  expect(await runIsolatedBrowser({ ...f, profile: "qa-full" })).toBe(7);
  const events = await f.events();
  const profiles = ["qa-full", "qa-full-2", "qa-full-3"];
  const runs = events.filter((event) => event.task === "playwright");
  expect(
    Object.fromEntries(
      runs.map((run) => [run.profile, run.args.filter((arg) => arg.endsWith(".spec.ts"))]),
    ),
  ).toEqual({
    "qa-full": [...BROWSER_SUITE_PARTS[0]!],
    "qa-full-2": [...BROWSER_SUITE_PARTS[1]!],
    // No file named: the whole configured suite, less what the others run.
    "qa-full-3": [],
  });
  expect(Object.fromEntries(runs.map((run) => [run.profile, run.elsewhere]))).toEqual({
    "qa-full": null,
    "qa-full-2": null,
    "qa-full-3": BROWSER_SUITE_PARTS.flat()
      .map((file) => path.basename(file))
      .join(","),
  });
  for (const run of runs) {
    expect(run.args).not.toContain("--grep");
    expect(run.scheduler).toContain(run.profile);
  }
  expect(cleanupByProfile(events)).toEqual(
    Object.fromEntries(profiles.map((profile) => [profile, ["dev:stop", "dev:reset"]])),
  );
});

test("a failure in only the last part of the full suite fails the run", async () => {
  const f = await fixture("test-fail");
  f.env.ORK_ISOLATED_TEST_FAIL_PROFILE = "qa-last-3";
  expect(await runIsolatedBrowser({ ...f, profile: "qa-last" })).toBe(7);
  const events = await f.events();
  expect(events.filter((event) => event.task === "playwright")).toHaveLength(3);
  expect(cleanupByProfile(events)).toEqual({
    "qa-last": ["dev:stop", "dev:reset"],
    "qa-last-2": ["dev:stop", "dev:reset"],
    "qa-last-3": ["dev:stop", "dev:reset"],
  });
});

test("the design suite ignores an inherited list of specs that run elsewhere", async () => {
  const f = await fixture();
  f.env.ORKESTRATOR_AGENT_TEST_SPECS_ELSEWHERE = "design-canvas.spec.ts";
  expect(await runIsolatedBrowser({ ...f, design: true })).toBe(0);
  const runs = (await f.events()).filter((event) => event.task === "playwright");
  expect(runs.map((run) => run.elsewhere)).toEqual([null]);
});

test("a fixed agent tools port keeps the full suite in the one profile that can bind it", async () => {
  const f = await fixture();
  f.env.ORKESTRATOR_AGENT_TEST_SPECS_ELSEWHERE = "design-canvas.spec.ts";
  expect(await runIsolatedBrowser({ ...f, profileArgs: ["--agent-tools-port", "31500"] })).toBe(0);
  const runs = (await f.events()).filter((event) => event.task === "playwright");
  expect(runs).toHaveLength(1);
  expect(runs[0]!.args.some((arg) => arg.endsWith(".spec.ts"))).toBe(false);
  expect(runs[0]!.elsewhere).toBeNull();
});

test("the parts of the full suite together run every configured spec once", async () => {
  // What Playwright itself selects, so the config's own filter is what is tested.
  const select = async (files: readonly string[], elsewhere?: string) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ORKESTRATOR_AGENT_TEST_SPECS_ELSEWHERE;
    // Set by the test runner for its workers; Playwright refuses to run under it.
    delete env.JEST_WORKER_ID;
    if (elsewhere) env.ORKESTRATOR_AGENT_TEST_SPECS_ELSEWHERE = elsewhere;
    const listed = Bun.spawn(
      [
        "bunx",
        "playwright",
        "test",
        "--config",
        "e2e/agent-testing/playwright.browser.config.ts",
        "--list",
        ...files,
      ],
      { cwd: repositoryRoot, env, stdout: "pipe", stderr: "pipe" },
    );
    const lines = (await new Response(listed.stdout).text()).split("\n");
    expect(await listed.exited, await new Response(listed.stderr).text()).toBe(0);
    // By file and title: a line number can differ between listings that compile
    // the same file at the same time.
    return lines.flatMap((line) => {
      const listing = /^\s+([\w.-]+\.spec\.ts):\d+:\d+ (.*)$/.exec(line);
      return listing ? [`${listing[1]} ${listing[2]}`] : [];
    });
  };
  const [whole, ...parts] = await Promise.all([
    select([]),
    ...BROWSER_SUITE_PARTS.map((files) => select(files)),
    select(
      [],
      BROWSER_SUITE_PARTS.flat()
        .map((file) => path.basename(file))
        .join(","),
    ),
  ]);
  expect(whole!.length).toBeGreaterThan(200);
  for (const part of parts) expect(part.length).toBeGreaterThan(0);
  expect(parts.flat().sort()).toEqual([...whole!].sort());
});

const specsOf = (args: readonly string[]) => args.filter((arg) => arg.endsWith(".spec.ts"));

/** Gives a fixture checkout its own browser suite: the specs its config lists, and spec files. */
async function writeBrowserSuite(root: string, listed: string[], files = listed) {
  const directory = path.join(root, "e2e/agent-testing");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "playwright.browser.config.ts"),
    `export default { testMatch: ${JSON.stringify(listed)} };\n`,
  );
  for (const file of files) await writeFile(path.join(directory, file), "");
}

test("named specs run alone, each in the part that holds it, and every profile is removed", async () => {
  const f = await fixture();
  await writeBrowserSuite(f.root, ["cli-ui.spec.ts", "graph-run-view.spec.ts"]);
  // Inherited, this would drop a named spec and still pass.
  f.env.ORKESTRATOR_AGENT_TEST_SPECS_ELSEWHERE = "cli-ui.spec.ts";
  const specs = ["cli-ui.spec.ts", "e2e/agent-testing/graph-run-view.spec.ts", "cli-ui"];
  expect(await runIsolatedBrowser({ ...f, profile: "qa-named", specs })).toBe(0);
  const events = await f.events();
  const runs = events.filter((event) => event.task === "playwright");
  // Two of the three parts: nothing named is in the first.
  expect(
    Object.fromEntries(runs.map((run) => [run.profile, [specsOf(run.args), run.elsewhere]])),
  ).toEqual({
    "qa-named": [["e2e/agent-testing/graph-run-view.spec.ts"], null],
    "qa-named-2": [["e2e/agent-testing/cli-ui.spec.ts"], null],
  });
  expect(events.filter((event) => event.task === "dev:test")).toHaveLength(2);
  expect(cleanupByProfile(events)).toEqual({
    "qa-named": ["dev:stop", "dev:reset"],
    "qa-named-2": ["dev:stop", "dev:reset"],
  });
});

test("a failing named spec fails the run and still removes its one profile", async () => {
  const f = await fixture("test-fail");
  const specs = ["design-canvas.spec.ts", "browser-gateway.spec.ts"];
  await writeBrowserSuite(f.root, specs);
  expect(await runIsolatedBrowser({ ...f, profile: "qa-one", specs })).toBe(7);
  const events = await f.events();
  const runs = events.filter((event) => event.task === "playwright");
  expect(runs.map((run) => specsOf(run.args).sort())).toEqual([
    ["e2e/agent-testing/browser-gateway.spec.ts", "e2e/agent-testing/design-canvas.spec.ts"],
  ]);
  expect(cleanupByProfile(events)).toEqual({ "qa-one": ["dev:stop", "dev:reset"] });
});

test("named specs share the one profile that can bind a fixed agent tools port", async () => {
  const f = await fixture();
  const specs = ["cli-ui.spec.ts", "design-canvas.spec.ts"];
  await writeBrowserSuite(f.root, specs);
  await runIsolatedBrowser({
    ...f,
    specs,
    profileArgs: ["--agent-tools-port", "31500"],
  });
  const runs = (await f.events()).filter((event) => event.task === "playwright");
  expect(runs.map((run) => specsOf(run.args))).toEqual([
    ["e2e/agent-testing/cli-ui.spec.ts", "e2e/agent-testing/design-canvas.spec.ts"],
  ]);
});

test("a spec name the suite does not have fails before any profile starts", async () => {
  const f = await fixture();
  await writeBrowserSuite(f.root, ["cli-ui.spec.ts"], ["cli-ui.spec.ts", "electron-main.spec.ts"]);
  await expect(
    runIsolatedBrowser({ ...f, specs: ["cli-ui.spec.ts", "cli-iu.spec.ts"] }),
  ).rejects.toThrow("There is no app spec cli-iu.spec.ts.\nNo profile was started.");
  // It exists, but Playwright's browser config leaves it out.
  await expect(runIsolatedBrowser({ ...f, specs: ["electron-main.spec.ts"] })).rejects.toThrow(
    "electron-main.spec.ts is not in the browser suite",
  );
  await expect(runIsolatedBrowser({ ...f, design: true, specs: ["cli-ui"] })).rejects.toThrow(
    "Only the browser agent suite takes spec names",
  );
  expect(await exists(path.join(f.env.ORK_ISOLATED_TEST_ROOT!, "events"))).toBe(false);

  const command = Bun.spawnSync(
    [
      process.execPath,
      path.resolve(import.meta.dir, "../test-agent-browser-isolated.ts"),
      "--headless",
      "cli-iu.spec.ts",
    ],
    { cwd: repositoryRoot, env: f.env, stdout: "pipe", stderr: "pipe" },
  );
  expect(command.exitCode).toBe(1);
  expect(command.stderr.toString()).toStartWith("There is no app spec cli-iu.spec.ts.\n");
  expect(await exists(path.join(f.env.ORK_ISOLATED_TEST_ROOT!, "events"))).toBe(false);
});

test("a listed spec whose file is gone fails before any profile starts", async () => {
  const f = await fixture();
  // Both are in the same part, so Playwright would run the other one and pass.
  const specs = ["graph-designer.spec.ts", "graph-run-view.spec.ts"];
  await writeBrowserSuite(f.root, specs, ["graph-designer.spec.ts"]);
  await expect(runIsolatedBrowser({ ...f, specs })).rejects.toThrow(
    "The browser suite lists graph-run-view.spec.ts, but there is no file e2e/agent-testing/graph-run-view.spec.ts.\nNo profile was started.",
  );
  expect(await exists(path.join(f.root, "events"))).toBe(false);
});

test("spec names are checked against the checkout that runs them", async () => {
  const f = await fixture();
  await writeBrowserSuite(f.root, ["only-here.spec.ts"]);
  // This repository has it, that checkout does not.
  await expect(runIsolatedBrowser({ ...f, specs: ["cli-ui.spec.ts"] })).rejects.toThrow(
    "There is no app spec cli-ui.spec.ts.",
  );
  expect(await exists(path.join(f.root, "events"))).toBe(false);

  expect(await runIsolatedBrowser({ ...f, specs: ["only-here"] })).toBe(0);
  const runs = (await f.events()).filter((event) => event.task === "playwright");
  expect(runs.map((run) => specsOf(run.args))).toEqual([["e2e/agent-testing/only-here.spec.ts"]]);
});

test("an unsupported flag is named, not its value as a missing spec", async () => {
  const args = ["--seed-workflow-records", "5"];
  const message = "Unsupported isolated profile option --seed-workflow-records; accepted: ";
  expect(() => splitSpecArguments(args)).toThrow(message);

  const f = await fixture();
  const command = Bun.spawnSync(
    [process.execPath, path.resolve(import.meta.dir, "../test-agent-browser-isolated.ts"), ...args],
    { cwd: repositoryRoot, env: f.env, stdout: "pipe", stderr: "pipe" },
  );
  expect(command.exitCode).toBe(1);
  expect(command.stderr.toString()).toStartWith(message);
  expect(command.stderr.toString()).toContain("\nUsage: test-agent-browser-isolated.ts");
  expect(await exists(path.join(f.root, "events"))).toBe(false);
});

test("spec names and profile flags are told apart on one command line", () => {
  expect(
    splitSpecArguments(["cli-ui.spec.ts", "--agent-platforms", "codex", "--headless", "design"]),
  ).toEqual({
    specs: ["cli-ui.spec.ts", "design"],
    profileArgs: ["--agent-platforms", "codex", "--headless"],
  });
  expect(resolveBrowserSpecs([])).toEqual([]);
});

/**
 * What the browser suite's Playwright config selects, and the files it names by
 * path instead of importing them. Loaded in a child: the config changes the
 * process that loads it.
 */
function browserConfig(): { testMatch: string[]; named: string[] } {
  const file = path.join(repositoryRoot, "e2e/agent-testing/playwright.browser.config.ts");
  const listed = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `const { default: config } = await import(${JSON.stringify(file)});
       const named = [config.globalSetup, config.globalTeardown, ...config.reporter.map(([name]) => name)];
       process.stdout.write(JSON.stringify({ testMatch: config.testMatch, named: named.flat().filter(Boolean) }));`,
    ],
    { cwd: repositoryRoot, stdout: "pipe", stderr: "pipe" },
  );
  expect(listed.exitCode, listed.stderr.toString()).toBe(0);
  const config = JSON.parse(listed.stdout.toString()) as { testMatch: string[]; named: string[] };
  return {
    testMatch: config.testMatch,
    named: config.named
      // The rest are Playwright's own reporters, such as `line`.
      .filter((name) => path.isAbsolute(name) || name.startsWith("."))
      .map((name) => path.relative(repositoryRoot, path.resolve(path.dirname(file), name))),
  };
}

test("the specs that can be named are the ones Playwright's config selects", () => {
  expect(browserSuiteSpecs().map((spec) => path.basename(spec))).toEqual(browserConfig().testMatch);
});

/**
 * The paths that ask for a suite, read as Orkestrator reads them: it ignores the
 * whole file when one rule breaks a limit, such as more than 32 patterns.
 */
async function onDemandPaths(command: string): Promise<string[]> {
  const file = path.join(repositoryRoot, ".orkestrator-test-scheduler.json");
  const { profiles } = testSchedulingPolicy(JSON.parse(await readFile(file, "utf8")));
  return profiles[command]!.onDemand!.when;
}

test("a change to shared app test code, the launcher or the config asks for the whole suite", async () => {
  // The command without spec names, so every part runs.
  const when = await onDemandPaths("mise run test:agent:browser:isolated");
  for (const file of [
    "e2e/agent-testing/browser-test.ts",
    "e2e/agent-testing/playwright.browser.config.ts",
    "apps/desktop/scripts/test-agent-browser-isolated.ts",
    "apps/desktop/scripts/dev/isolated-browser.ts",
  ])
    expect([file, when.some((pattern) => new Bun.Glob(pattern).match(file))]).toEqual([file, true]);
});

/**
 * The files outside `e2e/agent-testing/` that the browser suite loads, each with
 * a file that imports it. The scan starts at the specs, the config and the files
 * the config names (global setup, teardown and reporter), and follows relative
 * imports to any depth, outside the folder too.
 *
 * A workspace package, such as `@orkestrator/protocol`, counts by the file that
 * code in the folder imports from it. Its own imports, and the packages that
 * outside files import, are left out: they reach most of the protocol package,
 * and every change there would start this long suite.
 *
 * Also left out are type-only imports, which cannot change what a spec does,
 * third-party packages, and `/src/…` imports, which the page under test loads
 * from its own dev server.
 */
function sharedSuiteImports(): Map<string, string> {
  const folder = "e2e/agent-testing/";
  const transpilers = {
    ts: new Bun.Transpiler({ loader: "ts" }),
    tsx: new Bun.Transpiler({ loader: "tsx" }),
  };
  const outside = new Map<string, string>();
  const queue = [
    ...browserSuiteSpecs(),
    `${folder}playwright.browser.config.ts`,
    ...browserConfig().named,
  ];
  const seen = new Set(queue);
  for (let file = queue.pop(); file; file = queue.pop()) {
    const absolute = path.join(repositoryRoot, file);
    const transpiler = file.endsWith("x") ? transpilers.tsx : transpilers.ts;
    for (const { path: specifier } of transpiler.scanImports(readFileSync(absolute, "utf8"))) {
      const relative = specifier.startsWith(".");
      if (specifier.startsWith("/") || (!relative && !file.startsWith(folder))) continue;
      // Throws for an import that is no file; a workspace package resolves to its source.
      const resolved = Bun.resolveSync(specifier, path.dirname(absolute));
      if (!path.isAbsolute(resolved) || resolved.includes("/node_modules/")) continue;
      const found = path.relative(repositoryRoot, resolved);
      if (found.startsWith("..")) throw new Error(`${file} imports ${specifier} from ${resolved}`);
      if (!found.startsWith(folder) && !outside.has(found)) outside.set(found, file);
      if (relative && /\.tsx?$/.test(found) && !seen.has(found)) {
        seen.add(found);
        queue.push(found);
      }
    }
  }
  return outside;
}

test("a change to any file the app specs import from outside their folder asks for the whole suite", async () => {
  const when = await onDemandPaths("mise run test:agent:browser:isolated");
  const imports = sharedSuiteImports();
  expect([...imports.keys()]).toEqual(
    expect.arrayContaining([
      // Imported by specs and by the helpers in the folder.
      "e2e/docker-reachability-warning.ts",
      "e2e/transcript-hold.ts",
      "e2e/process-cleanup.ts",
      // Imported by the global setup, which the config names by path.
      "apps/desktop/scripts/dev/bridge-builds.ts",
      // Imported by a file outside the folder, `tests/private-tmpdir.ts`.
      "tests/temp-sweep.ts",
      // Imported through its workspace package.
      "packages/protocol/src/agent-accounts.ts",
    ]),
  );
  // Cover a file listed here in that command's `onDemand.when`. It takes at most
  // 32 patterns, so widen or merge one when there is no room for another.
  const missing = [...imports]
    .filter(([file]) => !when.some((pattern) => new Bun.Glob(pattern).match(file)))
    .map(([file, importer]) => `${file} (imported by ${importer})`);
  expect(missing).toEqual([]);
});

test("a tool download does not use up the time a profile has to become ready", async () => {
  const f = await fixture("slow-download");
  // The clock passes the whole startup limit while the download is running.
  const restoreClock = jumpClockWhen(() => existsSync(path.join(f.root, "probes")), 60_001);
  try {
    expect(await runIsolatedBrowser({ ...f, design: true, startupTimeoutMs: 60_000 })).toBe(0);
  } finally {
    restoreClock();
  }
});

test("a profile whose tools could not be downloaded fails with that reason", async () => {
  const f = await fixture("download-fails");
  await expect(runIsolatedBrowser({ ...f, design: true })).rejects.toThrow(
    /^Isolated profile startup failed: Could not download the profile's tools: codex download stalled: nothing received for 60s$/,
  );
  const events = await f.events();
  expect(events.some((event) => event.task === "playwright")).toBe(false);
  expect(events.slice(-2).map((event) => event.task)).toEqual(["dev:stop", "dev:reset"]);
});

test.each(["startup-fail", "startup-hang"])(
  "cleans up %s without starting Playwright",
  async (mode) => {
    const f = await fixture(mode);
    await expect(runIsolatedBrowser({ ...f, startupTimeoutMs: 400 })).rejects.toThrow();
    const events = await f.events();
    expect(events.some((event) => event.task === "playwright")).toBe(false);
    expect(events.slice(-2).map((event) => event.task)).toEqual(["dev:stop", "dev:reset"]);
  },
);

test("a profile exit during Playwright terminates the test process and cleans up", async () => {
  const f = await fixture("launcher-dies");
  await expect(runIsolatedBrowser(f)).rejects.toThrow("exited during browser tests");
  const events = await f.events();
  for (const run of events.filter((event) => event.task === "playwright"))
    expect(alive(run.pid)).toBe(false);
  expectEveryProfileReset(events);
});

test("a suite that restarts its profiles may outlive their first launchers, and they are still reset", async () => {
  const f = await fixture("suite-restarts");
  // The first launcher exits while Playwright runs, as `dev:stop` makes it do.
  expect(await runIsolatedBrowser({ ...f, suiteRestartsProfiles: true })).toBe(0);
  expectEveryProfileReset(await f.events());
});

test("a launcher gets the time it needs to stop its profile", async () => {
  const f = await fixture("slow-stop");
  expect(await runIsolatedBrowser({ ...f, design: true, profile: "qa-slow-stop" })).toBe(0);
  expect(await readFile(path.join(f.root, "launchers-stopped"), "utf8")).toBe("qa-slow-stop\n");
});

test.each([
  ["a checkout", false],
  // A deletion under way, or one that failed, can leave `.git` without the tasks.
  ["all of a checkout but .git", true],
])("%s deleted during the tests still has every profile stopped and reset", async (_what, git) => {
  const f = await fixture("checkout-deleted");
  if (git) await writeFile(path.join(f.root, ".git"), "gitdir: elsewhere\n");
  const cleaned: string[] = [];
  const cleanWithoutCheckout = async (profile: string) => cleaned.push(profile) > 0;
  await runIsolatedBrowser({ ...f, cleanWithoutCheckout });
  const events = await f.events();
  const started = events.filter((event) => event.task === "dev:test").map((event) => event.profile);
  expect(started.length).toBeGreaterThan(1);
  expect(cleaned.sort()).toEqual(started.sort());
  expect(events.filter((event) => ["dev:stop", "dev:reset"].includes(event.task))).toEqual([]);
});

test("cleanup without the checkout ends the apps, and a hung Docker fails only its own profile", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "isolated-deleted-checkout-"));
  roots.push(root);
  // The runner's own code in a checkout that can be deleted under it.
  const checkout = path.join(root, "checkout");
  const built = await Bun.build({
    entrypoints: [path.join(import.meta.dir, "isolated-browser.ts")],
    outdir: path.join(checkout, "apps/desktop/scripts/dev"),
    target: "bun",
  });
  expect(built.success).toBe(true);
  const env = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: path.join(root, "config"),
    PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
  };
  const profileRoots = defaultRuntimeProfileRoots(process.platform, env, root);
  const create = async (requestedId: string) => {
    const profile = resolveRuntimeProfile({
      repositoryRoot: checkout,
      requestedId,
      flavor: "agent-test",
      roots: profileRoots,
    });
    await initializeProfile(profile);
    const app = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    const ended = new Promise<NodeJS.Signals | null>((resolve) =>
      app.once("exit", (_code, signal) => resolve(signal)),
    );
    const now = new Date().toISOString();
    await atomicWriteJson(statusManifestPath(profile), {
      version: 1,
      status: "ready",
      profile: profile.id,
      flavor: profile.flavor,
      dataDir: profile.dataDir,
      electronTitle: profile.electronTitle,
      rendererUrl: "http://127.0.0.1:1",
      logDir: profile.logDir,
      statusPath: statusManifestPath(profile),
      startedAt: now,
      updatedAt: now,
      ...recordedProcess({ pids: {}, processStartTimes: {} }, "electron", app.pid),
    });
    return { profile, app, ended, stored: path.join(profile.profileRoot, "profile.json") };
  };
  const hung = await create("qa-docker-hangs");
  const companion = await create("qa-docker-answers");
  try {
    await mkdir(path.join(root, "bin"));
    await writeFile(
      path.join(root, "bin", "docker"),
      `#!/bin/sh
case "$*" in *${hung.profile.dockerOwner}*) exec sleep 60;; esac
echo "$*" >> "${root}/docker-calls"
case "$1" in ps) echo its-container;; esac
`,
      { mode: 0o755 },
    );
    // No login Keychain item: this must not reach the host's own on macOS.
    await writeFile(path.join(root, "bin", "security"), "#!/bin/sh\nexit 44\n", { mode: 0o755 });
    const program = path.join(root, "clean.ts");
    await writeFile(
      program,
      `import { rmSync, writeFileSync } from "node:fs";
const { cleanWithoutCheckout } = await import(${JSON.stringify(path.join(checkout, "apps/desktop/scripts/dev/isolated-browser.js"))});
rmSync(${JSON.stringify(checkout)}, { recursive: true });
const cleaned = await Promise.all(["qa-docker-hangs", "qa-docker-answers"].map((name) => cleanWithoutCheckout(name, 2_000)));
writeFileSync(${JSON.stringify(path.join(root, "cleaned"))}, JSON.stringify(cleaned));
`,
    );
    const cleaner = Bun.spawn([process.execPath, program], {
      cwd: checkout,
      env,
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(await cleaner.exited).toBe(0);
    expect(existsSync(checkout)).toBe(false);
    expect(JSON.parse(await readFile(path.join(root, "cleaned"), "utf8"))).toEqual([false, true]);
    expect(await Promise.all([hung.ended, companion.ended])).toEqual(["SIGTERM", "SIGTERM"]);
    // Kept, so a later reset still finds the containers it names.
    expect(existsSync(hung.stored)).toBe(true);
    expect(existsSync(companion.stored)).toBe(false);
    expect(await readFile(path.join(root, "docker-calls"), "utf8")).toContain(
      "rm -f its-container\n",
    );
  } finally {
    for (const { app } of [hung, companion]) app.kill("SIGKILL");
  }
});

test("cleanup without the checkout resets a profile whose stop failed, and still reports it", async () => {
  const cwd = process.cwd();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const stop of [
      async () => 1,
      async () => {
        throw new Error("the stop failed");
      },
    ]) {
      const reset: Array<string | undefined> = [];
      const cleaned = await cleanWithoutCheckout("qa-stop-fails", 1_000, {
        stop,
        reset: async (args) => {
          reset.push(args.profile);
          return 0;
        },
      });
      expect(reset).toEqual(["qa-stop-fails"]);
      expect(cleaned).toBe(false);
    }
  } finally {
    errors.mockRestore();
    process.chdir(cwd);
  }
});

test("launchers and Playwright are told which process they belong to", async () => {
  const f = await fixture();
  f.env.ORKESTRATOR_AGENT_TEST_OWNER = "an outer run's";
  expect(await runIsolatedBrowser({ ...f, design: true })).toBe(0);
  const events = await f.events();
  for (const task of ["dev:test", "playwright"])
    expect(JSON.parse(events.find((event) => event.task === task)!.owner!)).toMatchObject({
      pid: process.pid,
    });
});

test("cleanup failure cannot report a passing run", async () => {
  const f = await fixture("cleanup-fail");
  await expect(runIsolatedBrowser(f)).rejects.toThrow("cleanup failed");
});

test("browser timeout is bounded and still resets the profile", async () => {
  const f = await fixture("test-hang");
  await expect(runIsolatedBrowser({ ...f, testTimeoutMs: 400 })).rejects.toThrow("timed out");
  expectEveryProfileReset(await f.events());
});

test.each(["SIGTERM", "SIGKILL"] as const)(
  "owner %s still reaps the browser and resets its exact profile",
  async (signal) => {
    const f = await fixture("test-hang");
    const child = Bun.spawn(
      [
        process.execPath,
        path.resolve(import.meta.dir, "../test-agent-browser-isolated.ts"),
        "--design",
      ],
      { env: f.env, stdout: "ignore", stderr: "pipe" },
    );
    try {
      await waitForFile(path.join(f.root, "tests-started"));
      child.kill(signal);
      await child.exited;
      await waitForFile(path.join(f.root, "reset"));
      const events = await f.events();
      for (const task of ["playwright", "dev:test"])
        expect(alive(events.find((event) => event.task === task)!.pid)).toBe(false);
    } finally {
      child.kill();
      await child.exited;
    }
  },
  DEFAULT_TEST_TIMEOUT_MS,
);

test("isolated browser strips the parent app's environment from its launchers and Playwright", async () => {
  const f = await fixture();
  // What an agent launched by the production app inherits (fake values).
  f.env.ORKESTRATOR_AGENT_MCP_URL = "http://127.0.0.1:45507/mcp";
  f.env.NODE_ENV = "production";
  f.env.CLAUDE_CLI_PATH = path.join(homedir(), ".config", "orkestrator-v2", "toolchains", "claude");
  const customProduction = path.join(f.root, "custom-production");
  const productionBin = path.join(customProduction, "toolchains", "bin");
  f.env.ORKESTRATOR_DATA_DIR = customProduction;
  f.env.CLAUDE_CONFIG_DIR = path.join(customProduction, "accounts", "claude");
  f.env.CODEX_HOME = path.join(customProduction, "accounts", "codex");
  f.env.PATH = [productionBin, f.env.PATH].join(path.delimiter);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await runIsolatedBrowser(f)).toBe(0);
    const notice = log.mock.calls
      .map((call) => String(call[0]))
      .find((line) => line.startsWith("Profile environment: dropped"));
    for (const name of ["ORKESTRATOR_AGENT_MCP_URL", "NODE_ENV", "CLAUDE_CLI_PATH"]) {
      expect(notice).toContain(name);
    }
    expect(notice).not.toContain("45507/mcp");
  } finally {
    log.mockRestore();
  }
  const events = await f.events();
  expect(events.map((event) => event.task)).toContain("dev:test");
  expect(events.map((event) => event.task)).toContain("playwright");
  for (const event of events) {
    expect(event.mcpUrl).toBeNull();
    expect(event.nodeEnv).toBeNull();
    expect(event.claudeCli).toBeNull();
    expect(event.claudeHome).toBeNull();
    expect(event.codexHome).toBeNull();
    expect(event.path).toContain(f.root);
    expect(event.path?.split(path.delimiter)).not.toContain(productionBin);
  }
});

test.each([
  ["browser", {}],
  ["design", { design: true }],
])(
  "the %s suite turns the boot-time Docker reachability check off, whatever it inherits (flake 10605)",
  async (_suite, options) => {
    const f = await fixture();
    f.env.ORKESTRATOR_HOST_REACHABILITY_CHECK = "on";
    expect(await runIsolatedBrowser({ ...f, ...options })).toBe(0);
    const events = await f.events();
    // The launchers' value reaches the backends; Playwright's, a spec's restart.
    for (const task of ["dev:test", "playwright"]) {
      const values = events.filter((event) => event.task === task).map((e) => e.reachability);
      expect(new Set(values)).toEqual(new Set(["off"]));
    }
  },
  DEFAULT_TEST_TIMEOUT_MS,
);

test("another suite keeps the reachability check its caller chose", async () => {
  const suite = { label: "other", config: "e2e/agent-testing/playwright.goals.config.ts" };
  const inherited = await fixture();
  inherited.env.ORKESTRATOR_HOST_REACHABILITY_CHECK = "on";
  expect(await runIsolatedBrowser({ ...inherited, suite })).toBe(0);
  const own = await fixture();
  own.env.ORKESTRATOR_HOST_REACHABILITY_CHECK = "on";
  const env = { ORKESTRATOR_HOST_REACHABILITY_CHECK: "off" };
  expect(await runIsolatedBrowser({ ...own, suite: { ...suite, env } })).toBe(0);
  for (const [f, value] of [
    [inherited, "on"],
    [own, "off"],
  ] as const) {
    const launcher = (await f.events()).find((event) => event.task === "dev:test");
    expect(launcher?.reachability).toBe(value);
  }
});

test("isolated browser overrides an inherited live Multi Review opt-in", async () => {
  const f = await fixture();
  f.env.ORKESTRATOR_AGENT_TEST_LIVE_MULTI_REVIEW = "1";
  expect(await runIsolatedBrowser(f)).toBe(0);
  expect((await f.events()).find((event) => event.task === "playwright")?.multiReview).toBe("0");
});

test("isolated browser overrides an inherited live design opt-in", async () => {
  const f = await fixture();
  f.env.ORKESTRATOR_AGENT_TEST_LIVE_DESIGN = "1";
  expect(await runIsolatedBrowser(f)).toBe(0);
  expect((await f.events()).find((event) => event.task === "playwright")?.design).toBe("0");
});

test("isolated browser overrides an inherited live idle-observation opt-in", async () => {
  const f = await fixture();
  f.env.ORKESTRATOR_AGENT_TEST_LIVE_IDLE_OBSERVATION = "1";
  expect(await runIsolatedBrowser(f)).toBe(0);
  expect((await f.events()).find((event) => event.task === "playwright")?.idleObservation).toBe(
    "0",
  );
});

test("isolated browser overrides an inherited live revision-token opt-in", async () => {
  const f = await fixture();
  f.env.ORKESTRATOR_AGENT_TEST_LIVE_REVISION_TOKENS = "1";
  expect(await runIsolatedBrowser(f)).toBe(0);
  expect((await f.events()).find((event) => event.task === "playwright")?.revisionTokens).toBe("0");
});

test("isolated browser overrides an inherited live tab-requests opt-in", async () => {
  const f = await fixture();
  f.env.ORKESTRATOR_AGENT_TEST_LIVE_TAB_REQUESTS = "1";
  expect(await runIsolatedBrowser(f)).toBe(0);
  expect((await f.events()).find((event) => event.task === "playwright")?.tabRequests).toBe("0");
});

test.each(["success", "test-fail", "cleanup-fail"])(
  "Docker qualification preserves shared images on %s",
  async (mode) => {
    const f = await fixture(mode);
    // The fake commands exercise lifecycle ordering; Docker itself is covered by
    // the opt-in real fixture run.
    await writeFile(
      path.join(f.root, "docker"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "$ORK_ISOLATED_TEST_ROOT/docker-calls"
# An in-use shared image must never be removed by this profile.
if [ "$1 $2" = "image rm" ]; then exit 9; fi
exit 0
`,
      { mode: 0o755 },
    );
    f.env.ORKESTRATOR_AGENT_TEST_LIVE_CONTAINER_APPROVAL = "1";
    f.env.ORKESTRATOR_AGENT_TEST_LIVE_CLAUDE_TERMINAL = "1";
    f.env.ORKESTRATOR_AGENT_TEST_LIVE_GROK_LOGIN = "1";
    f.env.ORKESTRATOR_HOST_REACHABILITY_CHECK = "on";
    await writeFile(path.join(f.root, "bash"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFakeBun(f.root);
    if (mode === "cleanup-fail")
      await expect(runIsolatedBrowser({ ...f, docker: true })).rejects.toThrow("cleanup failed");
    else
      expect(await runIsolatedBrowser({ ...f, docker: true })).toBe(mode === "test-fail" ? 7 : 0);
    const events = await f.events();
    expect(events[0]?.task).toBe("docker:build:dev");
    // One profile per shard, each with the container fixture.
    const starts = events.filter((event) => event.task === "dev:test");
    expect(starts).toHaveLength(DOCKER_FIXTURE_SHARDS.length);
    // They start in turn: each startup compiles into the shared checkout, so
    // the next starts only once the previous one reported ready.
    const main = starts[0]!.profile;
    for (const [index, start] of starts.entries())
      if (index > 0)
        expect(
          events.findIndex((event) => event.task === "dev:status" && event.profile === main),
        ).toBeLessThan(events.indexOf(start));
    const shardProfiles = DOCKER_FIXTURE_SHARDS.map((_, index) =>
      index === 0 ? main : `${main}-${index + 1}`,
    );
    expect(new Set(starts.map((start) => start.profile))).toEqual(new Set(shardProfiles));
    for (const start of starts) {
      expect(start.args).toContain("--fixture-environments");
      expect(start.args).toContain("local,container");
      // Each shard profile takes its own port from the firewall range (#2129).
      expect(start.args[start.args.indexOf("--agent-tools-port") + 1]).toBe("auto");
      // Unlike the browser and design suites, containers need the boot check.
      expect(start.reachability).toBe("on");
      expect(alive(start.pid)).toBe(false);
    }
    // Each profile runs exactly its own shard's files, in its own scheduler.
    const runs = events.filter((event) => event.task === "playwright");
    expect(runs).toHaveLength(DOCKER_FIXTURE_SHARDS.length);
    for (const tests of runs) {
      const shard = DOCKER_FIXTURE_SHARDS[shardProfiles.indexOf(tests.profile)]!;
      expect(tests.args.filter((arg) => arg.endsWith(".spec.ts"))).toEqual([...shard]);
      expect(tests.args).toContain("Docker fixture");
      expect(tests.args).toContain("--workers=1");
      expect(tests.scheduler).toContain(tests.profile);
      expect(tests.containerApproval).toBe("0");
      expect(tests.claudeTerminal).toBe("0");
      expect(tests.grokLogin).toBe("0");
      expect(tests.reachability).toBe("on");
    }
    expect(await Bun.file(path.join(f.root, "docker-calls")).exists()).toBe(false);
    expect(cleanupByProfile(events)).toEqual(
      Object.fromEntries(starts.map((start) => [start.profile, ["dev:stop", "dev:reset"]])),
    );
    // The image's live qualifications ran against the built image before the fixture.
    const qualification = JSON.parse(await readFile(path.join(f.root, "bun-call"), "utf8"));
    expect(qualification.args).toEqual([
      "test",
      "--cwd",
      "apps/backend",
      "--preload",
      "../../tests/setup-node.ts",
      ...IMAGE_QUALIFICATION_TESTS,
      "--parallel=1",
    ]);
    expect(qualification.args).toContain("./tests/claude-config-filter-docker.test.ts");
    expect(qualification.live).toBe("1");
    expect(qualification.required).toBe("1");
    expect(qualification.image).toMatch(/^orkestrator-v2:dev-/);
    // The qualification ran while the profiles started, after the image build.
    expect(qualification.launcherStarted).toBe(true);
  },
);

test("a Docker run keeps the caller's --fixture-environments and adds no second pair", async () => {
  const f = await fixture();
  await writeFile(path.join(f.root, "bash"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFakeBun(f.root);
  expect(
    await runIsolatedBrowser({
      ...f,
      docker: true,
      profileArgs: ["--fixture-environments", "container"],
    }),
  ).toBe(0);
  const starts = (await f.events()).filter((event) => event.task === "dev:test");
  expect(starts).toHaveLength(DOCKER_FIXTURE_SHARDS.length);
  for (const start of starts) {
    const flags = start.args.filter((arg) => arg === "--fixture-environments");
    expect(flags).toHaveLength(1);
    expect(start.args[start.args.indexOf("--fixture-environments") + 1]).toBe("container");
    expect(start.args).not.toContain("local,container");
  }
});

test("a failed image qualification stops the starting profiles before any test and cleans them up", async () => {
  const f = await fixture("startup-hang");
  await writeFile(path.join(f.root, "bash"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFakeBun(f.root, 5);
  await expect(runIsolatedBrowser({ ...f, docker: true })).rejects.toThrow(
    "Docker qualification image tests failed",
  );
  const events = await f.events();
  expect(events.map((event) => event.task)).not.toContain("playwright");
  // The first profile never got ready, so the next was never started.
  const starts = events.filter((event) => event.task === "dev:test");
  expect(starts).toHaveLength(1);
  expect(alive(starts[0]!.pid)).toBe(false);
  expect(cleanupByProfile(events)).toEqual({ [starts[0]!.profile]: ["dev:stop", "dev:reset"] });
});

test("a failed image smoke stops the qualification and the starting profiles", async () => {
  const f = await fixture("startup-hang");
  await writeFile(path.join(f.root, "bash"), "#!/bin/sh\nexit 4\n", { mode: 0o755 });
  // A qualification that would outlast the run unless it is stopped.
  await writeFile(path.join(f.root, "bun"), sleepingFake("bun"), { mode: 0o755 });
  await expect(runIsolatedBrowser({ ...f, docker: true })).rejects.toThrow(
    "Docker qualification image smoke failed",
  );
  await expectStoppedNotWaitedOut(f.root, "bun");
  const events = await f.events();
  expect(events.map((event) => event.task)).not.toContain("playwright");
  for (const start of events.filter((event) => event.task === "dev:test"))
    expect(alive(start.pid)).toBe(false);
});

test("one shard's profile exiting fails the run and still stops and resets every profile", async () => {
  const f = await fixture("launcher-dies");
  await writeFile(path.join(f.root, "bash"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFakeBun(f.root);
  // Only the second shard's launcher dies; the first shard's run hangs.
  f.env.ORK_ISOLATED_TEST_FAIL_PROFILE = "qa-docker-shards-2";
  await expect(
    runIsolatedBrowser({ ...f, docker: true, profile: "qa-docker-shards" }),
  ).rejects.toThrow("exited during browser tests");
  const events = await f.events();
  for (const event of events.filter((e) => e.task === "playwright" || e.task === "dev:test"))
    expect(alive(event.pid)).toBe(false);
  expect(cleanupByProfile(events)).toEqual({
    "qa-docker-shards": ["dev:stop", "dev:reset"],
    "qa-docker-shards-2": ["dev:stop", "dev:reset"],
  });
});

test("a Docker run takes an automatic agent-tools port unless the caller chose one", () => {
  expect(dockerProfileArguments(["--fixture"])).toEqual([
    "--fixture",
    "--fixture-environments",
    "local,container",
    "--agent-tools-port",
    "auto",
  ]);
  expect(dockerProfileArguments(["--agent-tools-port", "31505"])).toEqual([
    "--agent-tools-port",
    "31505",
    "--fixture-environments",
    "local,container",
  ]);
  // `auto` passes the launcher's own validation, and keeps one profile per shard.
  expect(parseAgentTestArguments(dockerProfileArguments([])).agentToolsPort).toBe("auto");
  expect(isolatedProfileArguments(["--agent-tools-port", "auto"]).slice(-2)).toEqual([
    "--agent-tools-port",
    "auto",
  ]);
  expect(dockerFixtureShards(["--agent-tools-port", "auto"])).toBe(DOCKER_FIXTURE_SHARDS);
});

test("a fixed agent-tools port keeps every Docker spec in one profile", async () => {
  expect(dockerFixtureShards([])).toBe(DOCKER_FIXTURE_SHARDS);
  expect(dockerFixtureShards(["--agent-tools-port", "31505"])).toEqual([
    DOCKER_FIXTURE_SHARDS.flat(),
  ]);
  const f = await fixture();
  await writeFile(path.join(f.root, "bash"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFakeBun(f.root);
  expect(
    await runIsolatedBrowser({
      ...f,
      docker: true,
      profileArgs: ["--agent-tools-port", "31505"],
    }),
  ).toBe(0);
  const events = await f.events();
  expect(events.filter((event) => event.task === "dev:test")).toHaveLength(1);
  expect(events.filter((event) => event.task === "playwright")).toHaveLength(1);
});

test("a launcher's budget covers every startup that runs before its tests", () => {
  const smokeAndQualification = 180_000 + 420_000;
  // Profiles start in turn, so the first launcher waits for all of them.
  expect(
    isolatedLauncherTimeoutMs({
      startupTimeoutMs: 900_000,
      sequentialStartups: 2,
      docker: true,
      testTimeoutMs: 1_500_000,
    }),
  ).toBe(2 * (900_000 + TOOL_DOWNLOAD_LIMIT_MS) + 1_500_000);
  expect(
    isolatedLauncherTimeoutMs({
      startupTimeoutMs: 300_000,
      sequentialStartups: 4,
      docker: true,
      testTimeoutMs: 1_500_000,
    }),
  ).toBe(4 * (300_000 + TOOL_DOWNLOAD_LIMIT_MS) + 1_500_000);
  // The smoke and qualification overlap the startups: a floor, not an addition.
  expect(
    isolatedLauncherTimeoutMs({
      startupTimeoutMs: 1_000,
      sequentialStartups: 3,
      docker: true,
      testTimeoutMs: 5_000,
    }),
  ).toBe(smokeAndQualification + 3 * TOOL_DOWNLOAD_LIMIT_MS + 5_000);
  // Without Docker only the main profile and its companions start.
  expect(
    isolatedLauncherTimeoutMs({
      startupTimeoutMs: 120_000,
      sequentialStartups: 3,
      docker: false,
      testTimeoutMs: 1_500_000,
    }),
  ).toBe(3 * (120_000 + TOOL_DOWNLOAD_LIMIT_MS) + 1_500_000);
});

test("cancelling during the Docker image checks stops the checks and the starting profiles", async () => {
  const f = await fixture("startup-hang");
  // A smoke and a qualification that would both outlast the run unless stopped.
  await writeFile(path.join(f.root, "bash"), sleepingFake("bash"), { mode: 0o755 });
  await writeFile(path.join(f.root, "bun"), sleepingFake("bun"), { mode: 0o755 });
  const controller = new AbortController();
  const run = runIsolatedBrowser({
    ...f,
    docker: true,
    profile: "qa-docker-cancel",
    signal: controller.signal,
  });
  // Cancel once the first profile is starting alongside the image checks.
  await waitForFile(path.join(f.root, "launcher"));
  controller.abort(new Error("owner cancelled"));
  await expect(run).rejects.toThrow("owner cancelled");
  await expectStoppedNotWaitedOut(f.root, "bash");
  await expectStoppedNotWaitedOut(f.root, "bun");
  const events = await f.events();
  expect(events.map((event) => event.task)).not.toContain("playwright");
  const starts = events.filter((event) => event.task === "dev:test");
  expect(starts).toHaveLength(1);
  for (const start of starts) expect(alive(start.pid)).toBe(false);
  expect(cleanupByProfile(events)).toEqual({ "qa-docker-cancel": ["dev:stop", "dev:reset"] });
});

test("a change to this runner selects the Docker fixture validation", async () => {
  const when = await onDemandPaths("mise run test:agent:docker:isolated");
  expect(
    when.some((pattern) =>
      new Bun.Glob(pattern).match("apps/desktop/scripts/dev/isolated-browser.ts"),
    ),
  ).toBe(true);
});

test("Docker qualification names the missing program in a form validation reads", async () => {
  const f = await fixture();
  await rm(path.join(f.root, "docker"));
  f.env.PATH = f.root;
  await expect(runIsolatedBrowser({ ...f, docker: true })).rejects.toThrow(
    'Executable not found in $PATH: "docker"',
  );
  expect(existsSync(path.join(f.root, "events"))).toBe(false);
});

test("Docker qualification refuses companion profiles", async () => {
  const f = await fixture();
  await expect(
    runIsolatedBrowser({ ...f, docker: true, companionProfiles: ["qa-other"] }),
  ).rejects.toThrow("not companion profiles");
});

test("every spec with a Docker fixture test is in the browser config and in exactly one shard", async () => {
  const config = await readFile(
    path.join(repositoryRoot, "e2e/agent-testing/playwright.browser.config.ts"),
    "utf8",
  );
  const listed = new Set(
    [...config.matchAll(/"([\w.-]+\.spec\.ts)"/g)].map((match) => `e2e/agent-testing/${match[1]}`),
  );
  // The same selection `--grep "Docker fixture"` makes: a test or describe
  // title that contains it. Every spec file is scanned, not only the listed
  // ones, so a new Docker fixture spec the config's explicit `testMatch` does
  // not name (and `test:agent:docker` therefore never runs) fails here.
  const title = /\btest(?:\.describe)?\(\s*["'`][^"'`]*Docker fixture/;
  const docker: string[] = [];
  for (const name of new Bun.Glob("*.spec.ts").scanSync(
    path.join(repositoryRoot, "e2e/agent-testing"),
  )) {
    const file = `e2e/agent-testing/${name}`;
    const source = await readFile(path.join(repositoryRoot, file), "utf8");
    if (title.test(source)) docker.push(file);
  }
  expect(docker.filter((file) => !listed.has(file))).toEqual([]);
  const assigned = DOCKER_FIXTURE_SHARDS.flat();
  expect(new Set(assigned).size).toBe(assigned.length);
  expect([...assigned].sort()).toEqual(docker.sort());
});

for (const mode of ["startup-hang", "launcher-dies"]) {
  test(`companion ${mode} stops the suite and resets both started profiles`, async () => {
    const f = await fixture(mode);
    f.env.ORK_ISOLATED_TEST_FAIL_PROFILE = "qa-companion-failure";
    // The main profile must become ready before the companion starts, however
    // slow the host, so the startup deadline is a generous watchdog. The
    // companion's wait for readiness is ended by the clock reaching that
    // deadline once its launcher is running, not by waiting out real time.
    const startupTimeoutMs = 60_000;
    const restoreClock =
      mode === "startup-hang"
        ? jumpClockWhen(() => launcherStarted(f.root, "qa-companion-failure"), startupTimeoutMs + 1)
        : () => {};
    try {
      await expect(
        runIsolatedBrowser({
          ...f,
          profile: "qa-main-ok",
          companionProfiles: ["qa-companion-failure"],
          startupTimeoutMs,
          statusPollMs: STARTUP_DEADLINE_POLL_MS,
        }),
      ).rejects.toThrow(
        mode === "startup-hang" ? "startup timed out" : "exited during browser tests",
      );
    } finally {
      restoreClock();
    }
    const events = await f.events();
    const browser = events.find((event) => event.task === "playwright");
    if (mode === "startup-hang") expect(browser).toBeUndefined();
    else expect(alive(browser!.pid)).toBe(false);
    for (const profile of ["qa-main-ok", "qa-companion-failure"]) {
      expect(
        events
          .filter(
            (event) => event.profile === profile && ["dev:stop", "dev:reset"].includes(event.task),
          )
          .map((event) => event.task),
      ).toEqual(["dev:stop", "dev:reset"]);
      expect(
        alive(events.find((event) => event.task === "dev:test" && event.profile === profile)!.pid),
      ).toBe(false);
    }
  });
}
