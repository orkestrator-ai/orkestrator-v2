import { expect, test, type Page, type Request } from "./browser-test";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  appliedBackendTiming,
  PRODUCTION_CONTAINER_TREE_MAX_AGE_MS,
  setBackendTiming,
  setRendererTiming,
} from "./agent-test-timing-support";
import {
  POLL_BUDGET_MS,
  backendChangedPaths,
  containerName,
  fixtureEnvironment,
  inContainer,
  invoke,
  localName,
  login,
  openSecondWindow,
  profileStatus,
  reloadApp,
  selectEnvironment,
  setDocumentHidden,
} from "./container-wiring-support";
import { dismissUnreadToast, recordToasts, unreadToastsShown } from "./unread-toast-support";

/**
 * Container app wiring in a real browser (todo 0048, task 4), against a
 * profile started with `--fixture-environments local,container`. No provider
 * turns: every change is written straight into the container or worktree.
 *
 * - The Files panel on a container follows changes across an
 *   inactive-environment switch, a hidden document, a reload and a second
 *   window. Its Changes tab is the backend's change projection: the backend
 *   scans the container on its own clock (every 15 s, or on a worktree-signal
 *   ring) and pushes each revision, which the page applies even while hidden.
 *   Only the All files tab polls the container from the page (every 5 s), and
 *   that poll pauses while the document is hidden.
 * - A revert from the Files panel restores the file without a fetch: the
 *   comparison base of a new container is its creation commit.
 * - On a watched local worktree, a tree revision announced while the document
 *   was hidden (the final invalidation the panel skips) still shows after
 *   return.
 *
 * Merge from the UI, validation output and the coordinator view are in
 * `container-app-wiring.spec.ts`.
 */

// The direct invoke carries the gateway token; keep it out of artifacts.
test.use({ trace: "off", screenshot: "off", video: "off" });

type FetchCounters = { started: number; requested: number };

async function fetchCounters(): Promise<FetchCounters> {
  const diagnostics = await invoke<{
    metrics: { kinds: Record<string, { started: number; requested: number } | undefined> };
  }>("get_recurring_work_diagnostics");
  const kind = diagnostics.metrics.kinds["git-fetch-container"];
  return { started: kind?.started ?? 0, requested: kind?.requested ?? 0 };
}

async function openFilesPanel(page: Page) {
  const show = page.getByRole("button", { name: "Show file panel" });
  const hide = page.getByRole("button", { name: "Hide file panel" });
  await expect(show.or(hide)).toBeVisible({ timeout: 30_000 });
  if (await show.isVisible()) await show.click();
  await expect(hide).toBeVisible();
  await page.getByRole("tab", { name: /^Changes/ }).click();
}

/**
 * The commands the Files panel's 5 s poll sends. Only this page's requests are
 * recorded, so another client of the profile (the headless Electron window)
 * cannot make or hide a poll.
 */
const FILES_PANEL_POLL_COMMANDS = new Set([
  "get_git_status",
  "get_file_tree",
  "get_file_subtree",
  "get_local_git_status",
  "get_local_file_tree",
  "get_local_file_subtree",
]);

function recordFilesPanelPolls(page: Page) {
  const polls: string[] = [];
  page.on("request", (request: Request) => {
    if (!request.url().endsWith("/__orkestrator/invoke")) return;
    let command: unknown;
    try {
      command = (request.postDataJSON() as { command?: unknown } | null)?.command;
    } catch {
      return;
    }
    if (typeof command === "string" && FILES_PANEL_POLL_COMMANDS.has(command)) polls.push(command);
  });
  return polls;
}

type UnreadSnapshot = { hasUnreadWork?: boolean; unreadRevision?: number };

function unreadSnapshot(environmentId: string): Promise<UnreadSnapshot> {
  return invoke<UnreadSnapshot>("get_environment", { environmentId });
}

async function rendererHasRead(
  page: Page,
  environmentId: string,
  minimumRevision: number,
): Promise<boolean> {
  return page.evaluate(
    async ({ id, revision }) => {
      const { getWindowScope } = await import(
        /* @vite-ignore */ "/src/lib/node-scope/app-window-scope.ts" as string
      );
      const { scopeSnapshotSync } = await import(
        /* @vite-ignore */ "/src/lib/node-scope/snapshot-sync.ts" as string
      );
      const { environmentStore } = await import(
        /* @vite-ignore */ "/src/stores/environmentStore.ts" as string
      );
      const scope = getWindowScope().commandScope();
      const environment = scope.store(environmentStore).getState().getEnvironmentById(id);
      if (
        scopeSnapshotSync(scope).get().state !== "live" ||
        !environment ||
        environment.hasUnreadWork ||
        (environment.unreadRevision ?? 0) < revision
      ) {
        return false;
      }
      // The unread hook queues Sonner's render before its optimistic read.
      // Cross that queued task before the caller inspects the toast DOM.
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      return true;
    },
    { id: environmentId, revision: minimumRevision },
  );
}

/**
 * Selects an environment and dismisses the unread toast that can cover the
 * Files panel header (to-do 8348, retired). Sample before a reload or new page
 * and pass `loaded` so a toast shown during restored selection still counts.
 */
async function openEnvironment(
  target: Page,
  environment: { id: string; name: string },
  sampled: UnreadSnapshot,
  { loaded = false }: { loaded?: boolean } = {},
) {
  const { id, name } = environment;
  const shownBefore = loaded ? 0 : await unreadToastsShown(target, name);
  await selectEnvironment(target, name);
  await expect(target.locator(`[data-environment-selection-id="${id}"]`)).toHaveAttribute(
    "aria-current",
    "true",
  );
  const toast = await dismissUnreadToast(target, name, {
    activationIsRead: () => rendererHasRead(target, id, sampled.unreadRevision ?? 0),
    shownBefore,
  });
  test.info().annotations.push({
    type: "unread-toast",
    description: `${name}: unread ${sampled.hasUnreadWork === true}, toasts shown ${toast.shown}, clicked away ${toast.clicked}`,
  });
  return toast;
}

/** A changed-file row; both the projection and the legacy list title it by path. */
function changeRow(page: Page, file: string) {
  return page.getByTitle(file, { exact: false }).first();
}

test("Docker fixture unread toast support handles startup expiry and matching", async ({
  page,
}) => {
  await recordToasts(page.context());
  const html = `
    <ul>
      <li data-sonner-toast id="expired">
        <div data-title>Agent finished</div>
        <div data-description>fixture-container: Finished on startup.</div>
      </li>
      <li data-sonner-toast id="other">
        <div data-title>Agent finished</div>
        <div data-description>other-fixture-container: Finished.</div>
      </li>
      <li data-sonner-toast id="different-kind">
        <div data-title>Preview ready</div>
        <div data-description>fixture-container: Preview available.</div>
      </li>
    </ul>
    <script>setTimeout(() => document.querySelector("#expired").remove(), 0)</script>`;
  await page.goto(`data:text/html,${encodeURIComponent(html)}`);

  await expect(page.locator("#expired")).toHaveCount(0);
  expect(
    await dismissUnreadToast(page, "fixture-container", {
      activationIsRead: async () => false,
      shownBefore: 0,
    }),
  ).toEqual({ shown: 1, clicked: false });

  await page.locator("ul").evaluate((list) => {
    const toast = document.createElement("li");
    toast.id = "current";
    toast.setAttribute("data-sonner-toast", "");
    toast.innerHTML =
      "<div data-title>Agent finished</div><div data-description>fixture-container: Finished again.</div>";
    toast.addEventListener("click", () => toast.remove());
    list.append(toast);
  });
  expect(
    await dismissUnreadToast(page, "fixture-container", {
      activationIsRead: async () => false,
      shownBefore: 1,
    }),
  ).toEqual({ shown: 1, clicked: true });
  await expect(page.locator("#other")).toBeVisible();
  await expect(page.locator("#different-kind")).toBeVisible();
});

test("Docker fixture container Files panel follows changes across switch, hidden document, reload and two windows", async ({
  page,
}, testInfo) => {
  test.skip(process.env.ORKESTRATOR_AGENT_TEST_DOCKER !== "1", "Docker fixture profile required");
  test.setTimeout(6 * 60_000);
  const container = await fixtureEnvironment(containerName);
  const containerId = container.containerId;
  if (!containerId) throw new Error(`${containerName} has no container`);
  const local = await fixtureEnvironment(localName);
  const run = randomUUID().slice(0, 8);
  const files = ["visible", "inactive", "hidden", "hidden-tree", "second-window"].map(
    (label) => `qa-wiring-${label}-${run}.txt`,
  );
  const [visibleFile, inactiveFile, hiddenFile, hiddenTreeFile, secondWindowFile] = files as [
    string,
    string,
    string,
    string,
    string,
  ];
  const cleanup = () =>
    inContainer(
      containerId,
      `rm -f ${files.join(" ")}; git checkout -- README.md 2>/dev/null; true`,
    );

  // The hidden-document window is sized from these (to-do 7569 (retired), task 2):
  // a 1 s page poll and a 3 s container tree cache, the shortest the tree
  // bound gets while it also follows the 3 s file-list bound. Both are
  // honoured only by an agent-test profile.
  const dataDir = profileStatus().dataDir;
  if (!dataDir) throw new Error("dev:status reported no data directory");
  await setRendererTiming(page.context(), { filesPanelPollMs: 1_000 });

  await page.setViewportSize({ width: 1400, height: 900 });
  await recordToasts(page.context());
  const unreadAtLogin = await unreadSnapshot(container.id);
  await login(page, testInfo);
  const polls = recordFilesPanelPolls(page);
  const backend = setBackendTiming(dataDir, { containerTreeMaxAgeMs: 3_000 });
  try {
    await test.step("the Files panel on a container shows a change made in it", async () => {
      await openEnvironment(page, container, unreadAtLogin, { loaded: true });
      await openFilesPanel(page);
      inContainer(containerId, `echo visible > ${visibleFile}`);
      await expect(changeRow(page, visibleFile)).toBeVisible({ timeout: POLL_BUDGET_MS });
    });

    await test.step("a change made while another environment is open shows on return", async () => {
      await openEnvironment(page, local, await unreadSnapshot(local.id));
      await expect(changeRow(page, visibleFile)).toBeHidden({ timeout: 15_000 });
      const written = Date.now();
      inContainer(containerId, `echo inactive > ${inactiveFile}`);
      // Return only once the backend's own scan has the change, so it is
      // proven to have landed while the environment was not shown. Budget as
      // for the hidden document below: one 15 s scan interval, a skipped
      // tick and the scan.
      await expect
        .poll(async () => (await backendChangedPaths(container.id)).includes(inactiveFile), {
          timeout: 2 * POLL_BUDGET_MS,
          intervals: [500, 1_000],
        })
        .toBe(true);
      testInfo.annotations.push({
        type: "inactive-projection",
        description: `change in the backend projection ${Date.now() - written} ms after it was written, while inactive`,
      });
      await openEnvironment(page, container, await unreadSnapshot(container.id));
      await openFilesPanel(page);
      await expect(changeRow(page, inactiveFile)).toBeVisible({ timeout: POLL_BUDGET_MS });
      await expect(changeRow(page, visibleFile)).toBeVisible();
    });

    await test.step("a hidden document still applies the backend's change projection", async () => {
      // The Changes tab has no page poll: the backend scans the container on
      // its own clock and pushes the revision, so the row arrives while hidden.
      // Budget: one 15 s scan interval, a tick skipped after a recent scan
      // (half an interval) and the scan itself.
      await setDocumentHidden(page, true);
      const pollsBefore = polls.length;
      const written = Date.now();
      inContainer(containerId, `echo hidden > ${hiddenFile}`);
      await expect(changeRow(page, hiddenFile)).toBeVisible({ timeout: 2 * POLL_BUDGET_MS });
      testInfo.annotations.push({
        type: "hidden-projection",
        description: `change shown ${Date.now() - written} ms after it was written, while hidden`,
      });
      expect(polls.slice(pollsBefore)).toEqual([]);
      await setDocumentHidden(page, false);
    });

    await test.step("a hidden document pauses the All files poll and catches up on return", async () => {
      const treeEntry = () => page.getByText(hiddenTreeFile, { exact: true });
      await page.getByRole("tab", { name: "All files", exact: true }).click();
      await expect(page.getByText("README.md", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });
      // The poll interval the renderer actually runs with, not the one asked
      // for: a window sized from an ignored override would be shorter than
      // one poll and prove nothing.
      const pollMs = await page.evaluate(async () => {
        const modulePath = "/src/lib/agent-test-timing.ts";
        const { filesPanelPollIntervalMs } = await import(/* @vite-ignore */ modulePath);
        return (filesPanelPollIntervalMs as () => number)();
      });
      // Likewise the tree cache bound the backend applied, not the one asked
      // for. The tree read above made it read the timing file; without its
      // acknowledgement the production bound applies, so the window grows.
      const applied = await appliedBackendTiming(dataDir, backend.revision, 5_000);
      const treeCacheMs = Math.min(
        applied?.containerTreeMaxAgeMs ?? PRODUCTION_CONTAINER_TREE_MAX_AGE_MS,
        PRODUCTION_CONTAINER_TREE_MAX_AGE_MS,
      );
      // The visible tab polls the container from the page.
      const visiblePolls = polls.length;
      await expect
        .poll(() => polls.length, { timeout: POLL_BUDGET_MS })
        .toBeGreaterThan(visiblePolls);
      await setDocumentHidden(page, true);
      // A read already in flight when the document hid may still be sent.
      await page.waitForTimeout(1_000);
      const hiddenPolls = polls.length;
      inContainer(containerId, `echo hidden > ${hiddenTreeFile}`);
      // Three poll intervals, and past the container tree's cache by two
      // more: a page that kept polling would have read the new tree by now.
      // A negative check, so a timed window (to-do 7569 (retired), task 2): 5 s with
      // this test's 1 s poll and 3 s cache, 20 s with the production 5 s and
      // 10 s.
      const hiddenWindowMs = Math.max(3 * pollMs, treeCacheMs + 2 * pollMs);
      testInfo.annotations.push({
        type: "hidden-window",
        description: `${hiddenWindowMs} ms (poll ${pollMs} ms, tree cache ${treeCacheMs} ms${
          applied ? "" : ", backend override not acknowledged"
        })`,
      });
      await page.waitForTimeout(hiddenWindowMs);
      expect(polls.slice(hiddenPolls)).toEqual([]);
      await expect(treeEntry()).toHaveCount(0);
      const returned = Date.now();
      await setDocumentHidden(page, false);
      await expect(treeEntry()).toBeVisible({ timeout: POLL_BUDGET_MS });
      testInfo.annotations.push({
        type: "hidden-return",
        description: `tree entry shown ${Date.now() - returned} ms after the document became visible`,
      });
      await page.getByRole("tab", { name: /^Changes/ }).click();
      await expect(changeRow(page, hiddenTreeFile)).toBeVisible({ timeout: POLL_BUDGET_MS });
    });

    await test.step("a reload shows the same changes", async () => {
      const unread = await unreadSnapshot(container.id);
      await reloadApp(page, testInfo);
      await openEnvironment(page, container, unread, { loaded: true });
      await openFilesPanel(page);
      for (const file of [visibleFile, inactiveFile, hiddenFile, hiddenTreeFile]) {
        await expect(changeRow(page, file)).toBeVisible({ timeout: POLL_BUDGET_MS });
      }
    });

    await test.step("two windows on the same container both follow it", async () => {
      const unread = await unreadSnapshot(container.id);
      const second = await openSecondWindow(page.context(), testInfo);
      await openEnvironment(second, container, unread, { loaded: true });
      await openFilesPanel(second);
      await expect(changeRow(second, visibleFile)).toBeVisible({ timeout: POLL_BUDGET_MS });
      inContainer(containerId, `echo second > ${secondWindowFile}`);
      await expect(changeRow(page, secondWindowFile)).toBeVisible({ timeout: POLL_BUDGET_MS });
      await expect(changeRow(second, secondWindowFile)).toBeVisible({ timeout: POLL_BUDGET_MS });
      inContainer(containerId, `rm -f ${secondWindowFile}`);
      await expect(changeRow(page, secondWindowFile)).toHaveCount(0, { timeout: POLL_BUDGET_MS });
      await expect(changeRow(second, secondWindowFile)).toHaveCount(0, {
        timeout: POLL_BUDGET_MS,
      });
      await second.close();
    });

    await test.step("a revert from the Files panel restores the file without a fetch", async () => {
      inContainer(containerId, "echo qa-revert >> README.md");
      const row = changeRow(page, "README.md");
      await expect(row).toBeVisible({ timeout: POLL_BUDGET_MS });
      const before = await fetchCounters();
      await row.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Revert", exact: true }).click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog.getByText("Revert file?")).toBeVisible();
      await dialog.getByRole("button", { name: "Revert", exact: true }).click();
      await expect(page.getByText("File reverted").first()).toBeVisible({ timeout: 30_000 });
      await expect(changeRow(page, "README.md")).toHaveCount(0, { timeout: POLL_BUDGET_MS });
      expect(inContainer(containerId, "git status --porcelain -- README.md").trim()).toBe("");
      // The comparison base is the creation commit: nothing to fetch.
      expect((await fetchCounters()).started).toBe(before.started);
    });
  } finally {
    backend.restore();
    cleanup();
  }
});

test("Docker fixture local Files panel shows a file whose announcement arrived while hidden", async ({
  page,
}, testInfo) => {
  test.skip(process.env.ORKESTRATOR_AGENT_TEST_DOCKER !== "1", "Docker fixture profile required");
  test.setTimeout(3 * 60_000);
  const local = await fixtureEnvironment(localName);
  if (!local.worktreePath) throw new Error(`${localName} has no worktree`);
  const file = `qa-missed-final-${randomUUID().slice(0, 8)}.txt`;
  const filePath = path.join(local.worktreePath, file);
  const treeEntry = () => page.getByText(file, { exact: true });

  await page.setViewportSize({ width: 1400, height: 900 });
  await recordToasts(page.context());
  const unreadAtLogin = await unreadSnapshot(local.id);
  await login(page, testInfo);
  try {
    await openEnvironment(page, local, unreadAtLogin, { loaded: true });
    await openFilesPanel(page);
    // The Changes tab is the event-driven change projection, which applies
    // events while hidden. The tree re-reads on announced revisions, and
    // skips one that lands while the document is hidden: the final
    // invalidation is missed and nothing announces it again on return.
    await page.getByRole("tab", { name: "All files", exact: true }).click();
    await expect(page.getByText("README.md", { exact: true }).first()).toBeVisible({
      timeout: 30_000,
    });
    const observedTreeRevision = () =>
      page.evaluate(async (environmentId) => {
        const modulePath = "/src/stores/worktreeSnapshotStore.ts";
        const { useWorktreeSnapshotStore } = await import(/* @vite-ignore */ modulePath);
        const { getWindowScope } = await import(
          /* @vite-ignore */ "/src/lib/node-scope/app-window-scope.ts" as string
        );
        return (
          getWindowScope()
            .commandScope()
            .store(useWorktreeSnapshotStore.def)
            .getState()
            .entries.get(environmentId)?.treeRevision ?? 0
        );
      }, local.id);
    await expect.poll(observedTreeRevision).toBeGreaterThan(0);
    const beforeRevision = await observedTreeRevision();
    await setDocumentHidden(page, true);
    writeFileSync(filePath, "missed final invalidation\n");
    // Prove the renderer received the invalidation while hidden. A watcher
    // event delayed until after return must not satisfy this regression.
    await expect
      .poll(observedTreeRevision, { timeout: POLL_BUDGET_MS })
      .toBeGreaterThan(beforeRevision);
    await expect(treeEntry()).toHaveCount(0);
    // The hidden original window cannot acknowledge the mark before the
    // snapshot is taken. Returning to it clears the backend state before the
    // second window activates, while the test still holds the unread sample.
    await invoke("set_environment_unread", { environmentId: local.id, unread: false });
    await invoke("set_environment_unread", { environmentId: local.id, unread: true });
    const unread = await unreadSnapshot(local.id);
    expect(unread.hasUnreadWork).toBe(true);
    const returned = Date.now();
    await setDocumentHidden(page, false);
    await expect(treeEntry()).toBeVisible({ timeout: POLL_BUDGET_MS });
    testInfo.annotations.push({
      type: "missed-final-invalidation",
      description: `tree entry shown ${Date.now() - returned} ms after the document became visible`,
    });
    await test.step("another window opens Files after the original acknowledges unread work", async () => {
      await expect.poll(async () => (await unreadSnapshot(local.id)).hasUnreadWork).toBe(false);
      const second = await openSecondWindow(page.context(), testInfo);
      try {
        expect(await openEnvironment(second, local, unread, { loaded: true })).toEqual({
          shown: 0,
          clicked: false,
        });
        await openFilesPanel(second);
        await expect(changeRow(second, file)).toBeVisible({ timeout: POLL_BUDGET_MS });
      } finally {
        await second.close();
      }
    });
  } finally {
    rmSync(filePath, { force: true });
  }
});
