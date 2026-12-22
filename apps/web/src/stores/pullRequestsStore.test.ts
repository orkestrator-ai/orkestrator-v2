import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import {
  gitHubPullRequestComparisonKey,
  gitHubPullRequestKey,
} from "@orkestrator/protocol/github-pull-requests";
import { usePullRequestDetail } from "@/hooks/usePullRequestData";
import {
  callsFor,
  comparisonBase,
  deferred,
  installBackend,
  makeDetail,
  makeFiles,
  makeList,
  makeListItem,
  prRef,
  resetBackend,
  resetPullRequestsStore,
} from "@/components/pull-requests/pull-request-test-fixtures";
import {
  installControlledTimeout,
  type ControlledTimeout,
} from "../../../../tests/helpers/controlled-timeout";
import type {
  GitHubPullRequestCheck,
  GitHubPullRequestFilePatch,
} from "@orkestrator/protocol/github-pull-requests";
import {
  MAX_CACHED_PULL_REQUESTS,
  MAX_CACHED_FILE_PATCHES,
  MAX_CACHED_FILE_PATCH_ROWS,
  PULL_REQUEST_DETAIL_POLL_MS,
  RERUN_CHECKS_PENDING_MS,
  filePatchKey,
  pullRequestListKey,
  pullRequestsStore,
  resourceKey,
  startPullRequestDetailPolling,
} from "./pullRequestsStore";
import { appCommandStore } from "@/test/app-command-store";

const key = gitHubPullRequestKey(prRef);

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}

beforeEach(() => {
  resetPullRequestsStore();
  setVisibility("visible");
});

afterEach(() => {
  resetBackend();
  setVisibility("visible");
});

describe("pullRequestsStore reads", () => {
  test("loadDetail tracks loading, stores the detail and clears a previous error", async () => {
    const pending = deferred<ReturnType<typeof makeDetail>>();
    let fail = true;
    installBackend({
      get_github_pull_request: () => (fail ? Promise.reject(new Error("boom")) : pending.promise),
    });

    await appCommandStore(pullRequestsStore).getState().loadDetail(prRef);
    expect(
      appCommandStore(pullRequestsStore).getState().errors.get(resourceKey("detail", key)),
    ).toBe("boom");
    expect(appCommandStore(pullRequestsStore).getState().details.has(key)).toBe(false);

    fail = false;
    const load = appCommandStore(pullRequestsStore).getState().loadDetail(prRef);
    expect(
      appCommandStore(pullRequestsStore).getState().loading.has(resourceKey("detail", key)),
    ).toBe(true);
    pending.resolve(makeDetail());
    await load;

    const state = appCommandStore(pullRequestsStore).getState();
    expect(state.loading.has(resourceKey("detail", key))).toBe(false);
    expect(state.errors.has(resourceKey("detail", key))).toBe(false);
    expect(state.details.get(key)?.title).toBe("feat: add usage history tab");
    expect(callsFor("get_github_pull_request").at(-1)).toEqual({
      owner: "acme",
      repo: "widget",
      number: 42,
      knownFingerprint: "",
    });
  });

  test("a stale response cannot overwrite a newer one", async () => {
    const first = deferred<ReturnType<typeof makeDetail>>();
    const second = deferred<ReturnType<typeof makeDetail>>();
    const queue = [first, second];
    installBackend({ get_github_pull_request: () => queue.shift()!.promise });

    const older = appCommandStore(pullRequestsStore).getState().loadDetail(prRef);
    const newer = appCommandStore(pullRequestsStore).getState().loadDetail(prRef);
    second.resolve(makeDetail({ title: "newer" }));
    await newer;
    first.resolve(makeDetail({ title: "older" }));
    await older;

    expect(appCommandStore(pullRequestsStore).getState().details.get(key)?.title).toBe("newer");
  });

  test("loadList keys results by project, filter and query", async () => {
    installBackend({
      list_github_pull_requests: (args) => ({
        repository: { owner: "acme", repo: "widget", fullName: "acme/widget", htmlUrl: "" },
        viewer: { login: "ada" },
        filter: args.filter,
        pullRequests: [],
        hasMore: false,
      }),
    });
    await appCommandStore(pullRequestsStore).getState().loadList("p1", "mine", " bug ");
    expect(callsFor("list_github_pull_requests")).toEqual([
      { projectId: "p1", filter: "mine", query: "bug", knownFingerprint: "" },
    ]);
    expect(appCommandStore(pullRequestsStore).getState().lists.has("p1:mine:bug")).toBe(true);
  });
});

describe("pullRequestsStore fingerprinted reads (plan item 2005)", () => {
  /** A backend that fingerprints: `fp-<n>` for the nth version of the body. */
  function fingerprintingBackend(command: string, body: () => unknown, version = () => 1) {
    return installBackend({
      [command]: (args) => {
        const fingerprint = `fp-${version()}`;
        return args.knownFingerprint === fingerprint
          ? { unchanged: true, fingerprint }
          : { unchanged: false, fingerprint, value: body() };
      },
    });
  }

  test("a detail poll with a current fingerprint keeps the state object", async () => {
    fingerprintingBackend("get_github_pull_request", () => makeDetail());
    const store = appCommandStore(pullRequestsStore);
    await store.getState().loadDetail(prRef);
    const before = store.getState();
    expect(before.details.get(key)?.title).toBe("feat: add usage history tab");

    await store.getState().loadDetail(prRef, { background: true });

    expect(callsFor("get_github_pull_request").at(-1)).toMatchObject({ knownFingerprint: "fp-1" });
    expect(store.getState()).toBe(before);
  });

  test("an unchanged poll restores a detail evicted in flight", async () => {
    const pending = deferred<{ unchanged: true; fingerprint: string }>();
    installBackend({
      get_github_pull_request: (args) =>
        args.knownFingerprint
          ? pending.promise
          : { unchanged: false, fingerprint: "fp", value: makeDetail() },
    });
    const store = appCommandStore(pullRequestsStore);
    await store.getState().loadDetail(prRef);
    const detail = store.getState().details.get(key);
    const poll = store.getState().loadDetail(prRef, { background: true });
    for (let i = 1; i <= MAX_CACHED_PULL_REQUESTS; i += 1) {
      await store.getState().loadDetail({ ...prRef, number: prRef.number + i });
    }
    expect(store.getState().details.has(key)).toBe(false);
    pending.resolve({ unchanged: true, fingerprint: "fp" });
    await poll;
    expect(store.getState().details.get(key)).toBe(detail);
  });

  test("a list poll with a current fingerprint keeps the state object", async () => {
    const list = () => ({
      repository: { owner: "acme", repo: "widget", fullName: "acme/widget", htmlUrl: "" },
      viewer: { login: "ada" },
      filter: "open",
      pullRequests: [],
      hasMore: false,
    });
    fingerprintingBackend("list_github_pull_requests", list);
    const store = appCommandStore(pullRequestsStore);
    await store.getState().loadList("p1", "open");
    const before = store.getState();

    await store.getState().loadList("p1", "open", "", { background: true });

    expect(callsFor("list_github_pull_requests").map((args) => args.knownFingerprint)).toEqual([
      "",
      "fp-1",
    ]);
    expect(store.getState()).toBe(before);
  });

  test("a changed fingerprint stores the new body; a foreground unchanged read keeps the entry", async () => {
    let version = 1;
    fingerprintingBackend(
      "get_github_pull_request",
      () => makeDetail({ title: `v${version}` }),
      () => version,
    );
    const store = appCommandStore(pullRequestsStore);
    await store.getState().loadDetail(prRef);
    version = 2;
    await store.getState().loadDetail(prRef, { background: true });
    const entry = store.getState().details.get(key);
    expect(entry?.title).toBe("v2");

    await store.getState().loadDetail(prRef);
    expect(callsFor("get_github_pull_request").at(-1)).toMatchObject({ knownFingerprint: "fp-2" });
    expect(store.getState().details.get(key)).toBe(entry);
    expect(store.getState().loading.has(resourceKey("detail", key))).toBe(false);
  });

  test("a backend without fingerprints answers the bare record, read in full each time", async () => {
    installBackend({ get_github_pull_request: () => makeDetail() });
    const store = appCommandStore(pullRequestsStore);
    await store.getState().loadDetail(prRef);
    await store.getState().loadDetail(prRef, { background: true });
    expect(callsFor("get_github_pull_request").map((args) => args.knownFingerprint)).toEqual([
      "",
      "",
    ]);
    expect(store.getState().details.get(key)?.title).toBe("feat: add usage history tab");
  });
});

describe("pullRequestsStore single-file patches", () => {
  const HEAD = "a".repeat(40);
  const comparison = { headSha: HEAD, comparisonBase };
  const revision = gitHubPullRequestComparisonKey(comparison);
  const patchOf = (path: string, rows = 1): GitHubPullRequestFilePatch => ({
    ref: prRef,
    path,
    ...comparison,
    outcome: "loaded",
    patchAvailable: true,
    hunks: [
      {
        header: "@@",
        oldStart: 1,
        oldLines: 0,
        newStart: 1,
        newLines: rows,
        lines: Array.from({ length: rows }, (_, index) => ({
          type: "add" as const,
          text: `${index}`,
          oldLine: null,
          newLine: index + 1,
        })),
      },
    ],
  });
  const store = () => appCommandStore(pullRequestsStore).getState();

  test("caches by comparison and path and does not repeat a read in flight", async () => {
    const pending = deferred<GitHubPullRequestFilePatch>();
    installBackend({ get_github_pull_request_file_patch: () => pending.promise });
    const file = { path: "a.ts", ...comparison, index: 3 };
    const first = store().loadFilePatch(prRef, file);
    const second = store().loadFilePatch(prRef, file);
    expect(callsFor("get_github_pull_request_file_patch")).toHaveLength(1);
    pending.resolve(patchOf("a.ts"));
    await Promise.all([first, second]);
    expect(store().filePatches.get(filePatchKey(key, revision, "a.ts"))?.outcome).toBe("loaded");
  });

  test("evicts the stalest patches by count and rows, never the newest", async () => {
    installBackend({
      get_github_pull_request_file_patch: (args) =>
        patchOf(String(args.path), args.path === "huge.ts" ? MAX_CACHED_FILE_PATCH_ROWS + 1 : 1),
    });
    for (let index = 0; index <= MAX_CACHED_FILE_PATCHES; index++) {
      await store().loadFilePatch(prRef, { path: `f${index}.ts`, ...comparison });
    }
    expect(store().filePatches.size).toBe(MAX_CACHED_FILE_PATCHES);
    expect(store().filePatches.has(filePatchKey(key, revision, "f0.ts"))).toBe(false);

    await store().loadFilePatch(prRef, { path: "huge.ts", ...comparison });
    expect(Array.from(store().filePatches.keys())).toEqual([
      filePatchKey(key, revision, "huge.ts"),
    ]);
  });

  test("a new file list drops patches read at an older head", async () => {
    installBackend({
      get_github_pull_request_file_patch: (args) => patchOf(String(args.path)),
      get_github_pull_request_files: () => makeFiles({ headSha: "b".repeat(40) }),
    });
    await store().loadFilePatch(prRef, { path: "a.ts", ...comparison });
    expect(store().filePatches.size).toBe(1);
    await store().loadFiles(prRef);
    expect(store().filePatches.size).toBe(0);
  });

  test.each([
    ["retarget", { headSha: HEAD, comparisonBase: { ref: "release", sha: "e".repeat(40) } }],
    ["push", { headSha: "b".repeat(40), comparisonBase }],
  ] as const)(
    "a %s invalidates cached patches and drops old in-flight successes",
    async (_, next) => {
      const pending = deferred<GitHubPullRequestFilePatch>();
      installBackend({
        get_github_pull_request_file_patch: (args) => {
          if (args.path === "pending.ts") return pending.promise;
          const patch = patchOf(String(args.path));
          return args.path === "current.ts" ? { ...patch, ...next } : patch;
        },
        get_github_pull_request_files: () => makeFiles(next),
      });
      await store().loadFilePatch(prRef, { path: "cached.ts", ...comparison });
      const oldRead = store().loadFilePatch(prRef, { path: "pending.ts", ...comparison });
      await store().loadFiles(prRef);
      const currentRead = store().loadFilePatch(prRef, { path: "current.ts", ...next });
      await currentRead;
      pending.resolve(patchOf("pending.ts"));
      await oldRead;

      expect(Array.from(store().filePatches.keys())).toEqual([
        filePatchKey(key, gitHubPullRequestComparisonKey(next), "current.ts"),
      ]);
    },
  );

  test.each([false, true])(
    "moved patch reads share a list refresh (poll already running: %s)",
    async (pollAlreadyRunning) => {
      const first = deferred<GitHubPullRequestFilePatch>();
      const second = deferred<GitHubPullRequestFilePatch>();
      const list = deferred<ReturnType<typeof makeFiles>>();
      const newHead = "b".repeat(40);
      installBackend({
        get_github_pull_request_file_patch: ({ path, headSha }) => {
          if (headSha === newHead) return { ...patchOf(String(path)), headSha: newHead };
          return path === "first.ts" ? first.promise : second.promise;
        },
        get_github_pull_request_files: () => list.promise,
      });

      const firstRead = store().loadFilePatch(prRef, { path: "first.ts", ...comparison });
      const secondRead = store().loadFilePatch(prRef, { path: "second.ts", ...comparison });
      const poll = pollAlreadyRunning ? store().loadFiles(prRef) : undefined;
      for (const [pending, path] of [
        [first, "first.ts"],
        [second, "second.ts"],
      ] as const) {
        pending.resolve({
          ...patchOf(path),
          headSha: newHead,
          outcome: "head-moved",
          patchAvailable: false,
          hunks: [],
        });
        await pending.promise;
      }
      await act(async () => {});
      expect(callsFor("get_github_pull_request_files")).toHaveLength(1);
      expect(store().errors.size).toBe(0);
      list.resolve(makeFiles({ headSha: newHead }));
      await Promise.all([firstRead, secondRead, poll]);
      expect(store().errors.size).toBe(0);
      expect(callsFor("get_github_pull_request_files")).toHaveLength(1);

      await store().loadFilePatch(prRef, { path: "first.ts", ...comparison, headSha: newHead });
      expect(Array.from(store().filePatches.values()).map((patch) => patch.headSha)).toEqual([
        newHead,
      ]);
    },
  );

  test("a superseded recovery stays pending until the newer file list settles", async () => {
    const recovery = deferred<ReturnType<typeof makeFiles>>();
    const poll = deferred<ReturnType<typeof makeFiles>>();
    const nextHead = "b".repeat(40);
    const loadKey = resourceKey("file-patch", filePatchKey(key, revision, "a.ts"));
    let reads = 0;
    installBackend({
      get_github_pull_request_file_patch: () => ({
        ...patchOf("a.ts"),
        headSha: nextHead,
        outcome: "head-moved",
        hunks: [],
      }),
      get_github_pull_request_files: () => (++reads === 1 ? recovery.promise : poll.promise),
    });
    const read = store().loadFilePatch(prRef, { ...comparison, path: "a.ts" });
    await act(async () => {});
    expect(reads).toBe(1);

    const newer = store().loadFiles(prRef);
    await act(async () => recovery.resolve(makeFiles(comparison)));
    expect(store().loading.has(loadKey)).toBe(true);
    expect(store().errors.has(loadKey)).toBe(false);
    poll.resolve(makeFiles({ headSha: nextHead }));
    await Promise.all([newer, read]);
    expect(store().loading.has(loadKey)).toBe(false);
    expect(store().errors.has(loadKey)).toBe(false);
    expect(store().files.get(key)?.headSha).toBe(nextHead);
  });
});

describe("pullRequestsStore mutations", () => {
  test("setFileViewed is optimistic and reverts when GitHub rejects it", async () => {
    appCommandStore(pullRequestsStore).setState({ files: new Map([[key, makeFiles()]]) });
    const pending = deferred<never>();
    installBackend({
      set_github_pull_request_file_viewed: () => pending.promise,
      get_github_pull_request_files: () => makeFiles(),
    });

    const write = appCommandStore(pullRequestsStore)
      .getState()
      .setFileViewed(prRef, "src/app.ts", true);
    expect(
      appCommandStore(pullRequestsStore).getState().files.get(key)?.files[0]?.viewedState,
    ).toBe("viewed");
    pending.reject(new Error("denied"));
    await expect(write).rejects.toThrow("denied");
    expect(
      appCommandStore(pullRequestsStore).getState().files.get(key)?.files[0]?.viewedState,
    ).toBe("unviewed");
  });

  test("a label toggle renders before GitHub answers and rolls back on failure (FB-10b)", async () => {
    const store = appCommandStore(pullRequestsStore);
    store.setState({ details: new Map([[key, makeDetail()]]) });
    const pending = deferred<never>();
    installBackend({
      change_github_pull_request_label: () => pending.promise,
      get_github_pull_request: () => makeDetail(),
    });

    const write = store
      .getState()
      .changeLabel(prRef, "bug", true, { name: "bug", color: "d73a4a" });
    expect(
      store
        .getState()
        .details.get(key)
        ?.labels.map((label) => label.name),
    ).toEqual(["enhancement", "bug"]);
    expect(store.getState().details.get(key)?.labels[1]?.color).toBe("d73a4a");
    pending.reject(new Error("denied"));
    await expect(write).rejects.toThrow("denied");
    expect(
      store
        .getState()
        .details.get(key)
        ?.labels.map((label) => label.name),
    ).toEqual(["enhancement"]);
  });

  test("removing a label shows at once and keeps GitHub's answer", async () => {
    const store = appCommandStore(pullRequestsStore);
    store.setState({ details: new Map([[key, makeDetail()]]) });
    const pending = deferred<{ name: string; color: string }[]>();
    installBackend({
      change_github_pull_request_label: () => pending.promise,
      get_github_pull_request: () => makeDetail({ labels: [] }),
    });
    const write = store.getState().changeLabel(prRef, "enhancement", false);
    expect(store.getState().details.get(key)?.labels).toEqual([]);
    pending.resolve([]);
    await write;
    expect(store.getState().details.get(key)?.labels).toEqual([]);
  });

  test("a reviewer toggle renders before GitHub answers and rolls back on failure (FB-10b)", async () => {
    const store = appCommandStore(pullRequestsStore);
    store.setState({ details: new Map([[key, makeDetail()]]) });
    const pending = deferred<never>();
    installBackend({
      set_github_pull_request_reviewers: () => pending.promise,
      get_github_pull_request: () => makeDetail(),
    });

    const write = store
      .getState()
      .setReviewers(prRef, { add: ["ada"], remove: ["linus"] }, [
        { login: "ada", avatarUrl: "https://avatars/ada" },
      ]);
    const shown = store.getState().details.get(key)?.reviewers;
    expect(shown?.map((reviewer) => [reviewer.login, reviewer.requested])).toEqual([
      ["grace", false],
      ["ada", true],
    ]);
    expect(shown?.[1]?.avatarUrl).toBe("https://avatars/ada");
    // Another person's toggle is not refused while this one is in flight.
    expect(store.getState().mutations.size).toBe(2);

    pending.reject(new Error("denied"));
    await expect(write).rejects.toThrow("denied");
    expect(store.getState().details.get(key)?.reviewers).toEqual(makeDetail().reviewers);
  });

  test("label replies and a detail poll preserve a second pending label", async () => {
    const store = appCommandStore(pullRequestsStore);
    const baseline = makeDetail();
    const first = deferred<typeof baseline.labels>();
    const second = deferred<typeof baseline.labels>();
    const bug = { name: "bug", color: "ff0000" };
    store.setState({ details: new Map([[key, baseline]]) });
    installBackend({
      change_github_pull_request_label: (args) =>
        args.name === "bug" ? first.promise : second.promise,
      get_github_pull_request: () => baseline,
    });
    const writeBug = store.getState().changeLabel(prRef, "bug", true, bug);
    const writeDocs = store.getState().changeLabel(prRef, "docs", true);
    const names = () =>
      store
        .getState()
        .details.get(key)
        ?.labels.map(({ name }) => name);
    await store.getState().loadDetail(prRef, { background: true });
    expect(names()).toEqual(["enhancement", "bug", "docs"]);
    first.resolve([...baseline.labels, bug]);
    await writeBug;
    expect(names()).toEqual(["enhancement", "bug", "docs"]);
    second.reject(new Error("denied"));
    await expect(writeDocs).rejects.toThrow("denied");
    expect(names()).toEqual(["enhancement", "bug"]);
  });

  test("reviewer replies arriving in reverse order only change their own entries", async () => {
    const store = appCommandStore(pullRequestsStore);
    const baseline = makeDetail();
    const older = deferred<typeof baseline>();
    const newer = deferred<typeof baseline>();
    const ada = { kind: "user", login: "ada", requested: true } as const;
    const alan = { kind: "user", login: "alan", requested: true } as const;
    store.setState({ details: new Map([[key, baseline]]) });
    let requests = 0;
    installBackend({
      set_github_pull_request_reviewers: () => (++requests === 1 ? older.promise : newer.promise),
      get_github_pull_request: () => baseline,
    });
    const writeAda = store.getState().setReviewers(prRef, { add: ["ada"], remove: [] }, []);
    const writeAlan = store.getState().setReviewers(prRef, { add: ["alan"], remove: [] }, []);
    const names = () =>
      store
        .getState()
        .details.get(key)
        ?.reviewers.map(({ login }) => login);
    await store.getState().loadDetail(prRef, { background: true });
    expect(names()).toEqual([...baseline.reviewers.map(({ login }) => login), "ada", "alan"]);
    newer.resolve(makeDetail({ reviewers: [...baseline.reviewers, ada, alan] }));
    await writeAlan;
    older.resolve(makeDetail({ reviewers: [...baseline.reviewers, ada] }));
    await writeAda;
    expect(names()).toEqual([...baseline.reviewers.map(({ login }) => login), "alan", "ada"]);
  });

  test("updateState stores the returned detail and re-fetches a loaded timeline", async () => {
    appCommandStore(pullRequestsStore).setState({
      details: new Map([[key, makeDetail()]]),
      timelines: new Map([[key, { ref: prRef, items: [], truncated: false }]]),
    });
    installBackend({
      update_github_pull_request_state: () => makeDetail({ state: "closed" }),
      get_github_pull_request_timeline: () => ({ ref: prRef, items: [], truncated: false }),
    });
    await appCommandStore(pullRequestsStore).getState().updateState(prRef, "close");
    expect(appCommandStore(pullRequestsStore).getState().details.get(key)?.state).toBe("closed");
    expect(callsFor("update_github_pull_request_state")).toEqual([
      { owner: "acme", repo: "widget", number: 42, action: "close" },
    ]);
    expect(callsFor("get_github_pull_request_timeline")).toHaveLength(1);
  });
});

describe("re-running failed checks", () => {
  const jobUrl = (run: number, job: number) =>
    `https://github.com/acme/widget/actions/runs/${run}/job/${job}`;
  const failed = (name: string, run: number, job: number): GitHubPullRequestCheck => ({
    name,
    conclusion: "failure",
    detailsUrl: jobUrl(run, job),
    githubActions: true,
  });
  const store = () => appCommandStore(pullRequestsStore).getState();
  const conclusions = () =>
    store()
      .details.get(key)
      ?.checks.map(({ name, conclusion }) => [name, conclusion]);

  function setup(rerun: () => unknown, initial: GitHubPullRequestCheck[]) {
    const github = { checks: initial };
    installBackend({
      get_github_pull_request: () =>
        makeDetail({ checks: github.checks, checksState: "failure" as const }),
      list_github_pull_requests: () => makeList([makeListItem(42, { checksState: "failure" })]),
      rerun_github_pull_request_failed_checks: rerun,
    });
    return github;
  }

  test("a new attempt that failed before the re-run answered stays failed", async () => {
    const answer = deferred<unknown>();
    const github = setup(() => answer.promise, [failed("unit", 50, 11)]);
    await store().loadDetail(prRef);
    const rerun = store().rerunFailedChecks(prRef);
    // GitHub accepted it, and its replacement ran and failed meanwhile.
    github.checks = [failed("unit", 50, 12)];
    await store().loadDetail(prRef);
    answer.resolve({ runIds: [50], attempts: [jobUrl(50, 11)], failures: [] });
    await rerun;
    expect(conclusions()).toEqual([["unit", "failure"]]);
    expect(store().details.get(key)?.checksState).toBe("failure");
  });

  test("only the attempts that were re-run show as running", async () => {
    setup(
      () => ({
        runIds: [50],
        attempts: [jobUrl(50, 11)],
        failures: [{ runId: 51, message: "already running" }],
      }),
      [failed("unit", 50, 11), failed("lint", 51, 12)],
    );
    await store().loadDetail(prRef);
    await store().rerunFailedChecks(prRef);
    expect(conclusions()).toEqual([
      ["unit", "pending"],
      ["lint", "failure"],
    ]);
    expect(store().details.get(key)?.checksState).toBe("failure");
  });

  test("the pull request's row in a loaded list shows running too", async () => {
    setup(
      () => ({ runIds: [50], attempts: [jobUrl(50, 11)], failures: [] }),
      [failed("unit", 50, 11)],
    );
    await store().loadDetail(prRef);
    await store().loadList("project-1", "open");
    const row = () =>
      Array.from(store().lists.values())
        .flatMap((list) => list.pullRequests)
        .find((item) => item.number === 42);
    expect(row()?.checksState).toBe("failure");
    await store().rerunFailedChecks(prRef);
    expect(row()?.checksState).toBe("pending");
  });

  test("shows the failure again when GitHub still reports the old attempt after the wait", async () => {
    setup(
      () => ({ runIds: [50], attempts: [jobUrl(50, 11)], failures: [] }),
      [failed("unit", 50, 11)],
    );
    await store().loadDetail(prRef);
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      await store().rerunFailedChecks(prRef);
      clock.mockReturnValue(start + RERUN_CHECKS_PENDING_MS - 1);
      await store().loadDetail(prRef);
      expect(conclusions()).toEqual([["unit", "pending"]]);
      clock.mockReturnValue(start + RERUN_CHECKS_PENDING_MS);
      await store().loadDetail(prRef);
      expect(conclusions()).toEqual([["unit", "failure"]]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("pull request polling", () => {
  let clock: ControlledTimeout;
  beforeEach(() => {
    clock = installControlledTimeout(PULL_REQUEST_DETAIL_POLL_MS, { label: "detail poll" });
    installBackend({ get_github_pull_request: () => makeDetail() });
  });
  afterEach(() => {
    clock.restore();
  });

  test("polls while visible, skips while hidden and stops cleanly", () => {
    const stop = startPullRequestDetailPolling(prRef);
    expect(clock.pendingCount()).toBe(1);

    clock.advance();
    expect(callsFor("get_github_pull_request")).toHaveLength(1);
    expect(clock.pendingCount()).toBe(1);

    setVisibility("hidden");
    clock.advance();
    expect(callsFor("get_github_pull_request")).toHaveLength(1);
    expect(clock.pendingCount()).toBe(1);

    stop();
    expect(clock.pendingCount()).toBe(0);
  });

  test("the detail hook polls only while active", async () => {
    const { rerender, unmount } = renderHookInAppCommandScope(
      ({ active }) => usePullRequestDetail(prRef, active),
      {
        initialProps: { active: true },
      },
    );
    expect(clock.pendingCount()).toBe(1);
    expect(callsFor("get_github_pull_request")).toHaveLength(1);

    rerender({ active: false });
    expect(clock.pendingCount()).toBe(0);

    rerender({ active: true });
    expect(clock.pendingCount()).toBe(1);
    unmount();
    expect(clock.pendingCount()).toBe(0);
    await act(async () => {});
  });
});

test("a files read predating a viewed write cannot undo acknowledged state", async () => {
  const old = deferred<ReturnType<typeof makeFiles>>();
  const refreshed = deferred<ReturnType<typeof makeFiles>>();
  const reads = [old, refreshed];
  appCommandStore(pullRequestsStore).setState({ files: new Map([[key, makeFiles()]]) });
  installBackend({
    get_github_pull_request_files: () => reads.shift()!.promise,
    set_github_pull_request_file_viewed: () => ({ viewedState: "viewed" }),
  });
  const read = appCommandStore(pullRequestsStore).getState().loadFiles(prRef);
  await appCommandStore(pullRequestsStore).getState().setFileViewed(prRef, "src/app.ts", true);
  old.resolve(makeFiles());
  await read;
  expect(appCommandStore(pullRequestsStore).getState().files.get(key)?.files[0]?.viewedState).toBe(
    "viewed",
  );
  refreshed.resolve(makeFiles({ files: [{ ...makeFiles().files[0]!, viewedState: "viewed" }] }));
  await act(async () => {});
  expect(appCommandStore(pullRequestsStore).getState().files.get(key)?.files[0]?.viewedState).toBe(
    "viewed",
  );
  expect(appCommandStore(pullRequestsStore).getState().loading.has(resourceKey("files", key))).toBe(
    false,
  );
});

test("retarget refreshes cached and in-flight comparisons without a mounted view or a new head", async () => {
  const store = appCommandStore(pullRequestsStore);
  const oldFiles = deferred<ReturnType<typeof makeFiles>>();
  const oldDetail = deferred<ReturnType<typeof makeDetail>>();
  const updated = makeDetail({ baseRef: "dev" });
  const files = makeFiles({ comparisonBase: { ...comparisonBase, ref: "dev" } });
  let reads = 0;
  let polls = 0;
  installBackend({
    change_github_pull_request_base: () => ({ baseRef: "dev" }),
    get_github_pull_request: () => (++polls === 1 ? oldDetail.promise : updated),
    get_github_pull_request_files: () => (++reads === 1 ? oldFiles.promise : files),
    get_github_pull_request_timeline: () => ({ ref: prRef, items: [], truncated: false }),
  });
  store.setState({
    details: new Map([[key, makeDetail()]]),
    timelines: new Map([[key, { ref: prRef, items: [], truncated: false }]]),
    lists: new Map([["list", makeList([makeListItem(prRef.number), makeListItem(2)])]]),
  });
  const pending = [store.getState().loadDetail(prRef), store.getState().loadFiles(prRef)];
  const change = store.getState().changeBase(prRef, "main", "dev");
  await expect(store.getState().changeBase(prRef, "main", "other")).rejects.toThrow(
    "already in progress",
  );
  await change;
  oldFiles.resolve(makeFiles());
  oldDetail.resolve(makeDetail());
  await Promise.all(pending);
  expect(store.getState().details.get(key)?.baseRef).toBe("dev");
  expect(
    store
      .getState()
      .lists.get("list")
      ?.pullRequests.map((item) => item.baseRef),
  ).toEqual(["dev", "main"]);
  expect(store.getState().files.get(key)?.comparisonBase?.ref).toBe("dev");
  expect(callsFor("get_github_pull_request_timeline")).toHaveLength(1);
  expect(callsFor("change_github_pull_request_base")).toHaveLength(1);
});

test("a confirmed target stays visible and merge is blocked if its detail refresh fails", async () => {
  const store = appCommandStore(pullRequestsStore);
  store.setState({ details: new Map([[key, makeDetail()]]) });
  const write = deferred<{ baseRef: string }>();
  installBackend({
    change_github_pull_request_base: () => write.promise,
    get_github_pull_request: () => Promise.reject(new Error("Unavailable")),
  });
  const change = store.getState().changeBase(prRef, "main", "release");
  await expect(
    store.getState().merge(prRef, { method: "merge", deleteBranch: false }),
  ).rejects.toThrow("target branch change");
  expect(callsFor("merge_github_pull_request")).toHaveLength(0);
  write.resolve({ baseRef: "release" });
  await change;
  await store.getState().loadDetail(prRef);
  expect(store.getState().details.get(key)).toMatchObject({
    baseRef: "release",
    mergeability: "unknown",
  });
  expect(store.getState().errors.get(resourceKey("detail", key))).toBe("Unavailable");
});

describe("after a retarget", () => {
  test("drops the old comparison so it cannot be acted on, and retries the new one", async () => {
    const store = appCommandStore(pullRequestsStore);
    const releaseFiles = makeFiles({ comparisonBase: { ...comparisonBase, ref: "release" } });
    const firstRead = deferred<ReturnType<typeof makeFiles>>();
    let reads = 0;
    const oldFiles = makeFiles();
    const patch: GitHubPullRequestFilePatch = {
      ref: prRef,
      path: "src/app.ts",
      headSha: oldFiles.headSha,
      comparisonBase,
      outcome: "loaded",
      patchAvailable: true,
      hunks: [],
    };
    const oldPatchKey = filePatchKey(
      key,
      gitHubPullRequestComparisonKey(makeFiles()),
      "src/app.ts",
    );
    store.setState({
      details: new Map([[key, makeDetail()]]),
      files: new Map([[key, makeFiles()]]),
      filePatches: new Map([[oldPatchKey, patch]]),
    });
    installBackend({
      change_github_pull_request_base: () => ({ baseRef: "release" }),
      get_github_pull_request: () => makeDetail({ baseRef: "release" }),
      get_github_pull_request_files: () => (++reads === 1 ? firstRead.promise : releaseFiles),
    });

    await store.getState().changeBase(prRef, "main", "release");
    expect(store.getState().files.has(key)).toBe(false);
    expect(store.getState().filePatches.has(oldPatchKey)).toBe(false);
    expect(store.getState().loading.has(resourceKey("files", key))).toBe(true);

    firstRead.reject(new Error("Unavailable"));
    await act(async () => {});
    expect(store.getState().files.has(key)).toBe(false);
    expect(store.getState().errors.get(resourceKey("files", key))).toBe("Unavailable");

    await store.getState().loadFiles(prRef);
    expect(store.getState().files.get(key)?.comparisonBase?.ref).toBe("release");
  });

  test("state changes and retargets never overlap, in either order", async () => {
    const store = appCommandStore(pullRequestsStore);
    store.setState({ details: new Map([[key, makeDetail({ isDraft: true })]]) });
    const stateWrite = deferred<ReturnType<typeof makeDetail>>();
    const baseWrite = deferred<{ baseRef: string }>();
    installBackend({
      update_github_pull_request_state: () => stateWrite.promise,
      change_github_pull_request_base: () => baseWrite.promise,
      get_github_pull_request: () => makeDetail({ baseRef: "release" }),
    });

    const ready = store.getState().updateState(prRef, "ready-for-review");
    await expect(store.getState().changeBase(prRef, "main", "release")).rejects.toThrow(
      "state change",
    );
    stateWrite.resolve(makeDetail({ isDraft: false }));
    await ready;

    const change = store.getState().changeBase(prRef, "main", "release");
    await expect(store.getState().updateState(prRef, "convert-to-draft")).rejects.toThrow(
      "target branch change",
    );
    baseWrite.resolve({ baseRef: "release" });
    await change;
    await act(async () => {});
    expect(store.getState().details.get(key)).toMatchObject({
      baseRef: "release",
      isDraft: false,
      mergeability: "clean",
    });
    expect(callsFor("update_github_pull_request_state")).toHaveLength(1);
    expect(callsFor("change_github_pull_request_base")).toHaveLength(1);
  });

  test("a label edit during the detail refresh does not leave mergeability unknown", async () => {
    const store = appCommandStore(pullRequestsStore);
    store.setState({ details: new Map([[key, makeDetail()]]) });
    const staleRead = deferred<ReturnType<typeof makeDetail>>();
    const label = deferred<{ name: string; color: string }[]>();
    let reads = 0;
    installBackend({
      change_github_pull_request_base: () => ({ baseRef: "release" }),
      get_github_pull_request: () =>
        ++reads === 1 ? staleRead.promise : makeDetail({ baseRef: "release" }),
      change_github_pull_request_label: () => label.promise,
    });

    await store.getState().changeBase(prRef, "main", "release");
    expect(store.getState().details.get(key)?.mergeability).toBe("unknown");
    const toggle = store.getState().changeLabel(prRef, "bug", true, { name: "bug", color: "" });
    staleRead.resolve(makeDetail({ baseRef: "release" }));
    await act(async () => {});
    // The edit discarded that read.
    expect(store.getState().details.get(key)?.mergeability).toBe("unknown");
    label.resolve([
      { name: "enhancement", color: "84b6eb" },
      { name: "bug", color: "" },
    ]);
    await toggle;
    await act(async () => {});
    expect(reads).toBe(2);
    expect(store.getState().details.get(key)).toMatchObject({
      baseRef: "release",
      mergeability: "clean",
    });
  });

  test("a list's first read that started before the write cannot publish the old target", async () => {
    const store = appCommandStore(pullRequestsStore);
    store.setState({ details: new Map([[key, makeDetail()]]) });
    const firstRead = deferred<ReturnType<typeof makeList>>();
    let reads = 0;
    let baseRef = "main";
    installBackend({
      list_github_pull_requests: () =>
        ++reads === 1 ? firstRead.promise : makeList([makeListItem(prRef.number, { baseRef })]),
      change_github_pull_request_base: () => {
        baseRef = "release";
        return { baseRef };
      },
      get_github_pull_request: () => makeDetail({ baseRef }),
    });
    const listKey = pullRequestListKey("project-1", "open");
    const load = store.getState().loadList("project-1", "open");

    await store.getState().changeBase(prRef, "main", "release");
    firstRead.resolve(makeList([makeListItem(prRef.number, { baseRef: "main" })]));
    await load;
    await act(async () => {});
    expect(reads).toBe(2);
    expect(store.getState().lists.get(listKey)?.pullRequests[0]?.baseRef).toBe("release");
    expect(store.getState().loading.has(resourceKey("list", listKey))).toBe(false);
  });

  test("base-qualified searches are re-read so GitHub recomputes their members", async () => {
    const store = appCommandStore(pullRequestsStore);
    let baseRef = "main";
    const item = () => makeListItem(prRef.number, { baseRef });
    installBackend({
      list_github_pull_requests: (args) =>
        makeList(String(args.query ?? "") === `base:${baseRef}` ? [item()] : []),
      change_github_pull_request_base: () => {
        baseRef = "release";
        return { baseRef };
      },
      get_github_pull_request: () => makeDetail({ baseRef }),
    });
    await store.getState().loadList("project-1", "open", "base:main");
    await store.getState().loadList("project-1", "open", "base:release");
    const mainKey = pullRequestListKey("project-1", "open", "base:main");
    const releaseKey = pullRequestListKey("project-1", "open", "base:release");
    expect(store.getState().lists.get(mainKey)?.pullRequests).toHaveLength(1);
    expect(store.getState().lists.get(releaseKey)?.pullRequests).toHaveLength(0);

    await store.getState().changeBase(prRef, "main", "release");
    await act(async () => {});
    expect(store.getState().lists.get(mainKey)?.pullRequests).toHaveLength(0);
    expect(
      store
        .getState()
        .lists.get(releaseKey)
        ?.pullRequests.map((pr) => pr.baseRef),
    ).toEqual(["release"]);
    expect(callsFor("list_github_pull_requests")).toHaveLength(4);
  });
});
