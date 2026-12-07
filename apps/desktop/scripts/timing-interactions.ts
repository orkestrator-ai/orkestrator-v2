import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { installFatalRejectionGuard } from "@orkestrator/protocol/fatal-rejections";
import { isolatedProfileArguments, runIsolatedBrowser } from "./dev/isolated-browser.js";
import { SUPERVISED_FLAG, ownerAbortSignal, runUnderSupervisor } from "./dev/owner-supervisor.js";

/**
 * `mise run timing:interactions` (docs/development/interaction-timing.md)
 *
 * The interaction timing harness: one disposable `dev:test --fixture` profile
 * with no agent credentials and only Claude enabled, whose Claude the spec
 * points at the loopback `fake-anthropic-model.ts`. The spec times a fixed
 * list of interactions in headless Chromium, from the input event to the
 * frame that shows the result, writes the JSON report under
 * `output/interaction-timing/`, and this script prints its table once the
 * profile has been stopped and reset (on success and on failure alike;
 * `runIsolatedBrowser` signals only the process groups it started).
 *
 * On demand only: it boots a whole profile and takes minutes, so it is in no
 * default suite, CI workflow or review plan. Nothing is billed.
 *
 *   --self-test   two interactions, one run: checks the harness itself
 *   --slow-link   throttle the page's network to the fixed slow-link profile
 *   --runs <n>    fresh page loads to time (default 5, 1 to 20)
 *   --host-seed   copy toolchains from the host installation (faster start)
 */

installFatalRejectionGuard({ label: "[interaction-timing]" });

const repositoryRoot = path.resolve(import.meta.dir, "../../..");
const USAGE =
  "Usage: mise run timing:interactions [-- [--self-test] [--slow-link] [--runs <n>] [--host-seed]]";

interface TimingArguments {
  selfTest: boolean;
  slowLink: boolean;
  runs: number;
  hostSeed: boolean;
}

function parseTimingArguments(input: readonly string[]): TimingArguments {
  const result: TimingArguments = { selfTest: false, slowLink: false, runs: 5, hostSeed: false };
  let runsGiven = false;
  for (let index = 0; index < input.length; index += 1) {
    const argument = input[index]!;
    if (argument === "--") continue;
    if (argument === "--self-test") result.selfTest = true;
    else if (argument === "--slow-link") result.slowLink = true;
    else if (argument === "--host-seed") result.hostSeed = true;
    else if (argument === "--runs") {
      const value = Number(input[++index]);
      if (!Number.isSafeInteger(value) || value < 1 || value > 20)
        throw new Error(`--runs takes an integer from 1 to 20\n${USAGE}`);
      result.runs = value;
      runsGiven = true;
    } else throw new Error(`Unknown option ${argument}\n${USAGE}`);
  }
  if (result.selfTest && !runsGiven) result.runs = 1;
  return result;
}

const args = process.argv.slice(2);
const supervised = args[0] === SUPERVISED_FLAG;
if (supervised) args.shift();
const options = parseTimingArguments(args);

if (supervised) {
  const owner = ownerAbortSignal();
  try {
    const id = randomUUID().slice(0, 8);
    const profile = `qa-interaction-timing-${id}`;
    const profileArgs = [
      "--no-agent-credentials",
      "--agent-platforms",
      "claude",
      ...(options.hostSeed ? ["--host-seed"] : []),
    ];
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const mode = options.selfTest ? "self-test" : options.slowLink ? "slow-link" : "normal";
    const report = path.join(
      repositoryRoot,
      "output",
      "interaction-timing",
      `${stamp}-${mode}-${id}.json`,
    );
    console.log(`[interaction-timing] profile ${profile}, ${mode}, ${options.runs} run(s)`);
    const code = await runIsolatedBrowser({
      profile,
      profileArgs,
      env: { ...process.env, ORKESTRATOR_HOST_REACHABILITY_CHECK: "off" },
      suite: {
        label: "interaction timing",
        config: "e2e/agent-testing/playwright.interaction-timing.config.ts",
        env: {
          ORKESTRATOR_INTERACTION_TIMING: "1",
          ORKESTRATOR_INTERACTION_TIMING_SELF_TEST: options.selfTest ? "1" : "0",
          ORKESTRATOR_INTERACTION_TIMING_SLOW_LINK: options.slowLink ? "1" : "0",
          ORKESTRATOR_INTERACTION_TIMING_RUNS: String(options.runs),
          ORKESTRATOR_INTERACTION_TIMING_REPORT: report,
          ORKESTRATOR_INTERACTION_TIMING_PROFILE_FLAGS: JSON.stringify(
            isolatedProfileArguments(profileArgs),
          ),
        },
      },
      signal: owner.signal,
      // A first run with --no-host-seed downloads the Claude toolchain.
      startupTimeoutMs: 1_200_000,
      testTimeoutMs: 3_600_000,
    });
    if (existsSync(report)) {
      const written = JSON.parse(readFileSync(report, "utf8")) as { table?: unknown };
      if (typeof written.table === "string") console.log(`\n${written.table}\n`);
      console.log(`[interaction-timing] report ${path.relative(repositoryRoot, report)}`);
    } else {
      console.log("[interaction-timing] no report was written");
    }
    console.log(`[interaction-timing] exit ${code}`);
    process.exitCode = code;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Interaction timing failed");
    process.exitCode = 1;
  } finally {
    owner.release();
  }
} else {
  process.exitCode = await runUnderSupervisor(import.meta.filename, args);
}
