import { describe, expect, test } from "bun:test";
import {
  PrBranchDiscoveryBatchReader,
  type PrBranchMember,
} from "../src/core/commands/pr-branch-discovery-batch.js";
import { DEFAULT_PR_MONITOR_POLICY } from "../src/core/git/pr-monitor-policy";
import { createLifecycleHarness, type LifecycleHarness } from "./pr-monitor-test-harness";

/**
 * Network-bytes 2029: finished environments' branch discovery shares one
 * query per host and slows as the pull request ages. `gh` is a counting stub
 * behind the real batch reader; the monitor, its timers and its admission are
 * real.
 */

const DISCOVERY = DEFAULT_PR_MONITOR_POLICY.terminalDiscoveryIntervalMs;
const CAP = DEFAULT_PR_MONITOR_POLICY.terminalDiscoveryMaxIntervalMs;
const HOUR = 60 * 60_000;
const GROUP = { key: "local-gh:github.com:host-cli", host: "github.com" };
const url = (index: number) => `https://github.com/org/repo/pull/${index}`;

/** Every detection is a branch discovery through the batch reader unless it is fresh. */
function withBatchedDiscovery(harness: LifecycleHarness) {
  const queries: string[][] = [];
  let unbatched = 0;
  const reader = new PrBranchDiscoveryBatchReader({
    now: harness.time.now,
    run: async (_group, args) => {
      queries.push(args);
      const data: Record<string, unknown> = {};
      for (let index = 0; ; index++) {
        const branch = args
          .find((arg) => arg.startsWith(`h${index}=`))
          ?.slice(3 + `${index}`.length);
        if (branch === undefined) break;
        const environmentId = branch.replace("feature/", "");
        const pr = harness.github.get(environmentId);
        data[`b${index}`] = {
          pullRequests: {
            nodes: pr ? [{ url: pr.url, state: pr.state.toUpperCase(), headRefName: branch }] : [],
          },
        };
      }
      return JSON.stringify({ data });
    },
  });
  const environments = Array.from({ length: 10 }, (_, index) => `env-${index + 1}`);
  for (const environmentId of environments) {
    harness.detectors.set(environmentId, async (target, options) => {
      const pr = harness.github.get(environmentId) ?? null;
      const terminal = target.prState === "merged" || target.prState === "closed";
      if (terminal && !options.fresh) {
        const member: PrBranchMember = {
          owner: "org",
          repo: "repo",
          branch: target.branch,
          dueAt: options.branchDiscoveryDueAt,
        };
        const listing = await reader.read(GROUP, member);
        if (listing === null) unbatched += 1;
      } else {
        unbatched += 1;
      }
      return pr
        ? {
            url: pr.url,
            state: pr.state,
            hasMergeConflicts: false,
            checkSummary: null,
            checkSummaryStatus: "skipped",
          }
        : null;
    });
  }
  return { queries, unbatched: () => unbatched, environments };
}

/** Tracks every environment with an open PR, then lets GitHub report them all merged (or closed). */
async function mergeAll(
  harness: LifecycleHarness,
  environments: string[],
  state: "merged" | "closed" = "merged",
) {
  environments.forEach((id, index) =>
    harness.github.set(id, { url: url(index + 1), state: "open" }),
  );
  harness.service.sync(
    environments.map((id, index) =>
      harness.addEnvironment(id, { prUrl: url(index + 1), prState: "open" }),
    ),
  );
  await harness.advance(20_000);
  environments.forEach((id, index) => harness.github.set(id, { url: url(index + 1), state }));
  await harness.advance(20_000);
  for (const id of environments) {
    expect(harness.service.observationPolicy(id)).toBe("terminal-discovery");
  }
}

function grouped() {
  return createLifecycleHarness({
    terminalDiscoveryScheduleGroup: (target) => (target.prUrl ? "local-gh:github.com" : null),
  });
}

describe("terminal branch discovery batching and backoff", () => {
  test("ten merged environments on one host cause one query per interval", async () => {
    const harness = grouped();
    const batched = withBatchedDiscovery(harness);
    await mergeAll(harness, batched.environments);

    // The first round registers every member; from then on one query answers all ten.
    await harness.advance(DISCOVERY);
    for (let round = 0; round < 6; round++) {
      const queries = batched.queries.length;
      const detections = harness.detections();
      await harness.advance(DISCOVERY);
      expect(harness.detections() - detections).toBe(10);
      expect(batched.queries.length - queries).toBe(1);
    }
    expect(batched.queries.at(-1)?.filter((arg) => /^h\d+=/.test(arg))).toHaveLength(10);
  });

  test("the discovery period doubles each hour up to its cap", async () => {
    const harness = grouped();
    const batched = withBatchedDiscovery(harness);
    await mergeAll(harness, batched.environments);
    const perHour: number[] = [];
    for (let hour = 0; hour < 6; hour++) {
      const queries = batched.queries.length;
      await harness.advance(HOUR);
      perHour.push(batched.queries.length - queries);
    }
    // Five minutes, then ten, twenty, and forty from the fourth hour on. The
    // first hour also pays the round that registers the members.
    expect(perHour[1]).toBe(6);
    expect(perHour[2]).toBe(3);
    expect(perHour[4]).toBeLessThanOrEqual(2);
    expect(perHour[5]).toBeLessThanOrEqual(2);
    expect(perHour[4]! + perHour[5]!).toBe(3);
  });

  test("an older member only rides along when its own discovery is due", async () => {
    const harness = grouped();
    const batched = withBatchedDiscovery(harness);
    const older = "env-1";
    const younger = "env-2";
    await mergeAll(harness, [older]);
    await harness.advance(4 * HOUR);
    // The existing entry remains terminal as the new one joins the same grid.
    const terminal = harness.addEnvironment(older, { prUrl: url(1), prState: "merged" });
    harness.github.set(younger, { url: url(2), state: "merged" });
    harness.service.sync([
      terminal,
      harness.addEnvironment(younger, { prUrl: url(2), prState: "merged" }),
    ]);
    await harness.advance(DISCOVERY);
    batched.queries.length = 0;
    await harness.advance(CAP);
    const aliases = batched.queries.flatMap((args) =>
      args.filter((arg) => /^h\d+=/.test(arg)).map((arg) => arg.slice(arg.indexOf("=") + 1)),
    );
    expect(aliases.filter((branch) => branch === `feature/${older}`)).toHaveLength(1);
    expect(aliases.filter((branch) => branch === `feature/${younger}`)).toHaveLength(8);
  });

  test("a reopened pull request is noticed within the capped interval", async () => {
    const harness = grouped();
    const batched = withBatchedDiscovery(harness);
    await mergeAll(harness, batched.environments, "closed");
    await harness.advance(5 * HOUR);
    harness.github.set("env-3", { url: url(3), state: "open" });
    await harness.advance(CAP);
    expect(harness.durable.get("env-3")).toEqual({ prUrl: url(3), prState: "open" });
    expect(harness.service.observationPolicy("env-3")).toBe("open");
    expect(harness.service.observationPolicy("env-4")).toBe("terminal-discovery");
  });

  test("an explicit refresh is never slowed and never waits on the batch", async () => {
    const harness = grouped();
    const batched = withBatchedDiscovery(harness);
    await mergeAll(harness, batched.environments);
    await harness.advance(5 * HOUR);
    const detections = harness.detections("env-2");
    const unbatched = batched.unbatched();
    harness.service.requestCheck("env-2");
    await harness.advance(0);
    expect(harness.detections("env-2")).toBe(detections + 1);
    expect(harness.calls.detect.at(-1)?.options.fresh).toBe(true);
    expect(batched.unbatched()).toBe(unbatched + 1);
  });

  test("an ungrouped entry keeps the five minute period with its own jitter, then backs off", async () => {
    const harness = createLifecycleHarness();
    harness.github.set("env-1", { url: url(1), state: "open" });
    harness.service.sync([harness.addEnvironment("env-1", { prUrl: url(1), prState: "open" })]);
    await harness.advance(20_000);
    harness.github.set("env-1", { url: url(1), state: "merged" });
    await harness.advance(20_000);
    const first = harness.detections();
    await harness.advance(HOUR);
    expect(harness.detections() - first).toBe(12);
    const second = harness.detections();
    await harness.advance(HOUR);
    expect(harness.detections() - second).toBe(6);
  });
});
