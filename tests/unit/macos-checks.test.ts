import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ActionsApi,
  type Clock,
  githubActionsApi,
  judgeAttempt,
  MAX_ATTEMPTS,
  neverAcquiredMacosJob,
  POLL_MS,
  QUEUE_LIMIT_MS,
  report,
  RETRY_PAUSE_MS,
  type RunJob,
  runLeg,
  selectChecks,
  waitingForMac,
} from "../../scripts/macos-checks";
import { nativeWebPlatform } from "../register-dom";

// The root preload installs Happy DOM's fetch, which drops the authorization
// header, and its Response, which `Bun.serve` rejects.
const NativeResponse = nativeWebPlatform.Response;
// Bun's fetch rejects Happy DOM's AbortSignal, so these requests carry none.
const nativeFetch = ((input: string, init?: RequestInit) =>
  nativeWebPlatform.fetch(input, { ...init, signal: undefined })) as typeof fetch;

const MAC = "Native menu (macos-15)";
const SHA = "3d276d6c023278bde786e84cf87caec681665b9d";
const mac = (fields: Partial<RunJob> = {}): RunJob => ({
  name: MAC,
  status: "completed",
  conclusion: "success",
  labels: ["macos-15"],
  runner_id: 42,
  runner_name: "GitHub Actions 42",
  steps: [{ name: "Set up job", conclusion: "success" }],
  ...fields,
});
const noRunner = { runner_id: 0, runner_name: "", steps: [] };
const queued = mac({ status: "queued", conclusion: null, ...noRunner });
const running = mac({ status: "in_progress", conclusion: null });
// The shape GitHub lists for run 52648808624's Mac job.
const neverAcquired = mac({ conclusion: "cancelled", ...noRunner });
const failed = mac({
  conclusion: "failure",
  steps: [
    { name: "Set up job", conclusion: "success" },
    { name: "Qualify native application menu", conclusion: "failure" },
  ],
});
const linux = (fields: Partial<RunJob> = {}): RunJob =>
  mac({ name: "Stage preview worker context", labels: ["ubuntu-24.04"], ...fields });
const skipped = mac({ name: "Other check", conclusion: "skipped", labels: [], ...noRunner });

/** What one attempt does: the job's states by minute, or its answer to a cancel. */
interface Attempt {
  /** Jobs while the run is open, by minutes since the attempt started. */
  open: (minutes: number) => RunJob[];
  /** Minutes until the run ends by itself, and how. */
  ends?: { after: number; conclusion: string; jobs: RunJob[] };
  /** How the run ends once it is cancelled. */
  cancelled?: RunJob[];
}

const starved: Attempt = { open: () => [queued, skipped], cancelled: [neverAcquired, skipped] };
const passing: Attempt = {
  open: (minutes) => [minutes < 3 ? queued : running, skipped],
  ends: { after: 20, conclusion: "success", jobs: [mac(), skipped] },
};

/** A GitHub that plays the given attempts against a clock no test waits for. */
function fakeGitHub(attempts: Attempt[], overrides: Partial<ActionsApi> = {}) {
  let now = 0;
  let attempt = 0;
  let startedAt = 0;
  let cancelledAt: number | undefined;
  // GitHub still answers with the previous attempt right after a rerun.
  let stale = false;
  const calls: string[] = [];
  const clock: Clock = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };
  const state = () => {
    const current = attempts[attempt - 1]!;
    if (cancelledAt !== undefined) {
      return { status: "completed", conclusion: "cancelled", jobs: current.cancelled! };
    }
    const minutes = (now - startedAt) / 60_000;
    return current.ends && minutes >= current.ends.after
      ? { status: "completed", ...current.ends }
      : { status: "in_progress", conclusion: null, jobs: current.open(minutes) };
  };
  const begin = () => {
    attempt += 1;
    startedAt = now;
    cancelledAt = undefined;
  };
  const api: ActionsApi = {
    async start(check) {
      calls.push(`start ${check}`);
      begin();
      return 7;
    },
    async run() {
      if (stale) {
        stale = false;
        return { status: "completed", conclusion: "cancelled", attempt: attempt - 1 };
      }
      const { status, conclusion } = state();
      return { status, conclusion, attempt };
    },
    async jobs(_id, asked) {
      expect(asked).toBe(attempt);
      return state().jobs;
    },
    async cancel() {
      calls.push(`cancel at ${(now - startedAt) / 60_000}m`);
      cancelledAt = now;
    },
    async rerun() {
      calls.push("rerun");
      begin();
      stale = true;
    },
    async remove(id) {
      calls.push(`remove ${id}`);
    },
    ...overrides,
  };
  return { api, clock, calls, elapsed: () => now };
}

describe("one macOS check", () => {
  test("a check that gets a Mac and passes is reported as passed, never cancelled", async () => {
    const { api, clock, calls } = fakeGitHub([passing]);
    expect(await runLeg(api, clock, "native-menu")).toEqual({
      check: "native-menu",
      outcome: "passed",
      detail: "passed",
      runId: 7,
    });
    expect(calls).toEqual(["start native-menu"]);
  });

  test("a check no Mac takes is cancelled before GitHub fails it, then tried again", async () => {
    const { api, clock, calls } = fakeGitHub([starved, passing]);
    expect((await runLeg(api, clock, "native-menu")).outcome).toBe("passed");
    expect(calls).toEqual(["start native-menu", "cancel at 10m", "rerun"]);
    // GitHub gave up after 15 minutes at the earliest.
    expect(QUEUE_LIMIT_MS + 2 * POLL_MS).toBeLessThan(15 * 60_000);
  });

  test("a check that never gets a Mac is not run, and its empty run is removed", async () => {
    const { api, clock, calls, elapsed } = fakeGitHub(Array(MAX_ATTEMPTS).fill(starved));
    const result = await runLeg(api, clock, "native-menu");
    expect(result).toEqual({
      check: "native-menu",
      outcome: "not-run",
      detail: "GitHub had no hosted macOS runner in 4 attempts, so nothing was checked",
      runId: null,
    });
    expect(calls.filter((call) => call === "rerun")).toHaveLength(MAX_ATTEMPTS - 1);
    expect(calls.at(-1)).toBe("remove 7");
    // Leaves a last leg its 30 minutes within the workflow's 180.
    expect(elapsed()).toBeLessThan(120 * 60_000);
    expect(elapsed()).toBeGreaterThan((MAX_ATTEMPTS - 1) * RETRY_PAUSE_MS);
  });

  test("a leg GitHub ended itself for want of a Mac is retried like a cancelled one", async () => {
    const gaveUp: Attempt = {
      open: () => [linux({ status: "in_progress", conclusion: null }), queued],
      ends: { after: 16, conclusion: "failure", jobs: [linux(), neverAcquired] },
    };
    const { api, clock, calls } = fakeGitHub([gaveUp, passing]);
    expect((await runLeg(api, clock, "preview-worker-parity")).outcome).toBe("passed");
    // The Linux job was still running, so the wait for a Mac had not begun.
    expect(calls).toEqual(["start preview-worker-parity", "rerun"]);
  });

  test("a real failure is not retried and names the job and the step", async () => {
    const { api, clock, calls } = fakeGitHub([
      { open: () => [running], ends: { after: 5, conclusion: "failure", jobs: [failed, skipped] } },
    ]);
    const result = await runLeg(api, clock, "native-menu");
    expect(result.outcome).toBe("failed");
    expect(result.detail).toBe(`${MAC}: failure at "Qualify native application menu"`);
    expect(result.runId).toBe(7);
    expect(calls).toEqual(["start native-menu"]);
  });

  test("a Mac job cancelled after it started fails the check", async () => {
    const { api, clock, calls } = fakeGitHub([
      {
        open: () => [running],
        ends: { after: 5, conclusion: "cancelled", jobs: [mac({ conclusion: "cancelled" })] },
      },
    ]);
    const result = await runLeg(api, clock, "native-menu");
    expect(result.outcome).toBe("failed");
    expect(result.detail).toBe(`${MAC}: cancelled after it started`);
    expect(calls).toEqual(["start native-menu"]);
  });

  test("a job a Mac took just as this script cancelled it fails, and its run is kept", async () => {
    const raced: Attempt = { open: () => [queued], cancelled: [mac({ conclusion: "cancelled" })] };
    // Neither a later pass nor later starvation may hide the attempt that started.
    for (const later of [passing, starved]) {
      const { api, clock, calls } = fakeGitHub([raced, later, later, later]);
      expect(await runLeg(api, clock, "native-menu")).toEqual({
        check: "native-menu",
        outcome: "failed",
        detail: `${MAC}: cancelled after it started`,
        runId: 7,
      });
      expect(calls).toEqual(["start native-menu", "cancel at 10m"]);
    }
    const second = fakeGitHub([starved, raced, passing]);
    expect((await runLeg(second.api, second.clock, "native-menu")).outcome).toBe("failed");
    expect(second.calls.filter((call) => call === "rerun")).toHaveLength(1);
    // One that finished and failed before the cancel arrived is a real failure.
    const finished = fakeGitHub([{ open: () => [queued], cancelled: [failed] }]);
    expect((await runLeg(finished.api, finished.clock, "native-menu")).outcome).toBe("failed");
    expect(finished.calls).not.toContain("rerun");
  });

  test("an attempt somebody else started is never judged by older jobs or deleted", async () => {
    // Attempt 4 got no Mac; attempt 5, started from the Actions page, failed.
    // It shows up before the script has judged attempt 4, or just afterwards.
    for (const seen of ["while following", "before the deletion"]) {
      const github = fakeGitHub(Array(MAX_ATTEMPTS).fill(starved));
      const { run } = github.api;
      let judged = false;
      github.api.run = async (id) => {
        const current = await run(id);
        if (current.attempt < MAX_ATTEMPTS || current.status !== "completed") return current;
        if (seen === "before the deletion" && !judged) {
          judged = true;
          return current;
        }
        return { status: "completed", conclusion: "failure", attempt: MAX_ATTEMPTS + 1 };
      };
      const result = await runLeg(github.api, github.clock, "native-menu");
      expect(result, seen).toEqual({
        check: "native-menu",
        outcome: "failed",
        detail: "somebody else started attempt 5 of this run, which this script did not follow",
        runId: 7,
      });
      expect(github.calls, seen).not.toContain("remove 7");
    }
  });

  test("a leg GitHub cannot start or follow fails, and an undeleted run does not", async () => {
    const refused = fakeGitHub([], {
      start: () => Promise.reject(new Error("GitHub answered 403")),
    });
    expect(await runLeg(refused.api, refused.clock, "native-menu")).toEqual({
      check: "native-menu",
      outcome: "failed",
      detail: "could not be followed: GitHub answered 403",
      runId: null,
    });
    const kept = fakeGitHub(Array(MAX_ATTEMPTS).fill(starved), {
      remove: () => Promise.reject(new Error("GitHub answered 403")),
    });
    const result = await runLeg(kept.api, kept.clock, "native-menu");
    expect({ outcome: result.outcome, runId: result.runId }).toEqual({
      outcome: "not-run",
      runId: 7,
    });
  });
});

describe("judging a run's jobs", () => {
  test("only a cancelled macOS job with no runner and no steps counts as never acquired", () => {
    expect(neverAcquiredMacosJob(neverAcquired)).toBe(true);
    const empty = { runner_id: null, runner_name: null, steps: null };
    expect(neverAcquiredMacosJob({ ...neverAcquired, ...empty })).toBe(true);
    for (const change of [
      { labels: ["ubuntu-24.04-arm"] },
      { runner_name: "GitHub Actions 3" },
      { runner_id: 3 },
      { steps: [{}] },
      { conclusion: "failure" },
      { conclusion: "timed_out" },
    ]) {
      expect(neverAcquiredMacosJob({ ...neverAcquired, ...change })).toBe(false);
    }
  });

  test("a run without a passing Mac job is never a pass", () => {
    expect(judgeAttempt("success", [mac(), skipped]).verdict).toBe("passed");
    expect(judgeAttempt("success", [skipped]).verdict).toBe("failed");
    expect(judgeAttempt("success", [linux()]).verdict).toBe("failed");
    expect(judgeAttempt("failure", []).verdict).toBe("failed");
    expect(judgeAttempt("failure", [mac()]).verdict).toBe("failed");
    // A Linux job that failed is not hidden by a Mac that never came.
    const both = judgeAttempt("failure", [linux({ conclusion: "failure" }), neverAcquired]);
    expect(both.verdict).toBe("failed");
    expect(both.detail).toContain("Stage preview worker context: failure");
  });

  test("the wait for a Mac starts only when nothing else is left to run", () => {
    expect(waitingForMac([queued, skipped])).toBe(true);
    expect(waitingForMac([linux(), queued])).toBe(true);
    expect(waitingForMac([linux({ status: "in_progress", conclusion: null }), queued])).toBe(false);
    expect(waitingForMac([running])).toBe(false);
    expect(waitingForMac([])).toBe(false);
  });
});

describe("the report", () => {
  test("a check that did not run is a warning, and only a failure fails the run", () => {
    const passed = {
      check: "bundled-bun-x64",
      outcome: "passed",
      detail: "passed",
      runId: 1,
    } as const;
    const notRun = {
      check: "native-menu",
      outcome: "not-run",
      detail: "no Mac",
      runId: null,
    } as const;
    const broken = {
      check: "packaged-log-controls",
      outcome: "failed",
      detail: "a | b\n100%",
      runId: 3,
    } as const;
    const url = (id: number) => `https://example.test/${id}`;
    const quiet = report([passed, notRun], url);
    expect(quiet.failed).toBe(false);
    expect(quiet.annotations).toEqual([`::warning title=macOS check did not run::${MAC}: no Mac`]);
    expect(quiet.summary).toContain(`| ${MAC} | Did not run | no Mac | none |`);
    expect(quiet.summary).toContain("| Bundled Bun (macos-x64) | Passed |");
    const loud = report([passed, notRun, broken], url);
    expect(loud.failed).toBe(true);
    expect(loud.annotations.at(-1)).toBe(
      "::error title=macOS check failed::Packaged log controls (macos-15): a | b%0A100%25",
    );
    expect(loud.summary).toContain("| Failed | a \\| b 100% | [3](https://example.test/3) |");
  });

  test("a selection is one known check or all of them", () => {
    expect(selectChecks("all")).toHaveLength(5);
    expect(selectChecks("native-menu")).toEqual(["native-menu"]);
    expect(() => selectChecks("menu")).toThrow("expected one of: all");
    expect(() => selectChecks(undefined)).toThrow();
  });
});

describe("the script", () => {
  test.each([
    { job: mac(), conclusion: "success", code: 0, line: `| ${MAC} | Passed |` },
    { job: failed, conclusion: "failure", code: 1, line: `| ${MAC} | Failed |` },
  ])("exits $code for a leg that ended as $conclusion", async ({ job, conclusion, code, line }) => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (request.headers.get("authorization") !== "Bearer test-token") {
          return new NativeResponse("{}", { status: 401 });
        }
        if (pathname.endsWith("/dispatches")) return NativeResponse.json({ workflow_run_id: 7 });
        if (pathname.endsWith("/jobs")) return NativeResponse.json({ jobs: [job, skipped] });
        return NativeResponse.json({ status: "completed", conclusion, run_attempt: 1 });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "macos-checks-"));
    const summary = join(dir, "summary.md");
    try {
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "../../scripts/macos-checks.ts"), "native-menu"],
        {
          env: {
            PATH: process.env.PATH,
            GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
            GITHUB_REPOSITORY: "owner/repo",
            GITHUB_REF_NAME: "main",
            GITHUB_SHA: SHA,
            GITHUB_TOKEN: "test-token",
            GITHUB_STEP_SUMMARY: summary,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ exitCode, stderr }).toEqual({ exitCode: code, stderr: "" });
      expect(readFileSync(summary, "utf8")).toContain(line);
      expect(stdout.includes("::error title=macOS check failed::")).toBe(code === 1);
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("GitHub's API", () => {
  test("sends each request GitHub documents, retrying reads but never a start", async () => {
    // The branch may have moved on, so the start names the commit to check.
    const start =
      "POST /repos/owner/repo/actions/workflows/macos-check-leg.yml/dispatches " +
      `{"ref":"main","inputs":{"check":"native-menu","sha":"${SHA}"}}`;
    const seen: string[] = [];
    let failures = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const { pathname, search } = new URL(request.url);
        const body = await request.text();
        // Never put an unexpected credential in an assertion diff.
        const authorized = request.headers.get("authorization") === "Bearer test-token";
        expect(authorized).toBe(true);
        expect(request.headers.get("x-github-api-version")).toBe("2026-03-10");
        seen.push(`${request.method} ${pathname}${search}${body ? ` ${body}` : ""}`);
        if (failures > 0) {
          failures -= 1;
          return new NativeResponse("{}", { status: 502 });
        }
        if (pathname.endsWith("/dispatches")) return NativeResponse.json({ workflow_run_id: 7 });
        if (pathname.endsWith("/jobs")) return NativeResponse.json({ jobs: [queued] });
        if (pathname.endsWith("/cancel")) return new NativeResponse("{}", { status: 409 });
        if (pathname.endsWith("/rerun")) return new NativeResponse("{}", { status: 201 });
        if (request.method === "DELETE") return new NativeResponse(null, { status: 204 });
        return NativeResponse.json({ status: "queued", conclusion: null, run_attempt: 2 });
      },
    });
    try {
      const api = githubActionsApi(
        {
          GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
          GITHUB_REPOSITORY: "owner/repo",
          GITHUB_REF_NAME: "main",
          GITHUB_SHA: SHA,
          GITHUB_TOKEN: "test-token",
        },
        async () => {},
        nativeFetch,
      );
      expect(await api.start("native-menu")).toBe(7);
      failures = 1;
      expect(await api.run(7)).toEqual({ status: "queued", conclusion: null, attempt: 2 });
      expect(await api.jobs(7, 2)).toEqual([queued]);
      await api.cancel(7);
      await api.rerun(7, 3);
      await api.remove(7);
      const runs = "/repos/owner/repo/actions/runs/7";
      expect(seen).toEqual([
        start,
        `GET ${runs}`,
        `GET ${runs}`,
        `GET ${runs}/attempts/2/jobs?per_page=100`,
        `POST ${runs}/cancel`,
        `GET ${runs}`,
        `POST ${runs}/rerun`,
        `DELETE ${runs}`,
      ]);
      failures = 1;
      seen.length = 0;
      await expect(api.start("native-menu")).rejects.toThrow("GitHub answered 502");
      expect(seen).toHaveLength(1);
    } finally {
      await server.stop(true);
    }
    expect(() => githubActionsApi({}, async () => {})).toThrow("GITHUB_REPOSITORY");
  });

  /** A GitHub at attempt 1 that gives each rerun request the next answer. */
  function rerunning(answers: { status: number; begins: boolean }[]) {
    let attempt = 1;
    let posts = 0;
    const answer = async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") {
        // Attempt 1 got no Mac, and attempt 2 passes.
        const jobs = attempt === 1 ? [neverAcquired] : [mac()];
        if (url.includes("/jobs")) return NativeResponse.json({ jobs });
        const conclusion = attempt === 1 ? "cancelled" : "success";
        return NativeResponse.json({ status: "completed", conclusion, run_attempt: attempt });
      }
      if (url.endsWith("/dispatches")) return NativeResponse.json({ workflow_run_id: 7 });
      const { status, begins } = answers[posts++] ?? { status: 403, begins: false };
      if (begins) attempt += 1;
      return new NativeResponse("{}", { status });
    };
    const api = githubActionsApi(
      {
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_REF_NAME: "main",
        GITHUB_SHA: SHA,
        GITHUB_TOKEN: "test-token",
      },
      async () => {},
      answer as typeof fetch,
    );
    return { api, posts: () => posts };
  }

  test("a rerun GitHub accepted but answered with an error is followed, not sent again", async () => {
    const clock: Clock = { now: () => 0, sleep: async () => {} };
    const accepted = rerunning([{ status: 502, begins: true }]);
    expect((await runLeg(accepted.api, clock, "native-menu")).outcome).toBe("passed");
    expect(accepted.posts()).toBe(1);
    // One that did not begin is sent again.
    const lost = rerunning([
      { status: 502, begins: false },
      { status: 201, begins: true },
    ]);
    expect((await runLeg(lost.api, clock, "native-menu")).outcome).toBe("passed");
    expect(lost.posts()).toBe(2);
    // One that never begins is a failure that says why.
    const refused = rerunning([]);
    const result = await runLeg(refused.api, clock, "native-menu");
    expect(result.outcome).toBe("failed");
    expect(result.detail).toContain("GitHub answered 403 to POST");
    expect(refused.posts()).toBe(4);
  });

  test("a rerun somebody else already started is not started twice", async () => {
    const { api, posts } = rerunning([{ status: 201, begins: true }]);
    await api.rerun(7, 2);
    await api.rerun(7, 2);
    expect(posts()).toBe(1);
  });
});
