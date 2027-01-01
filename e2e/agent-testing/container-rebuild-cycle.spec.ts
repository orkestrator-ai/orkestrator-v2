import { expect, test, type Page, type TestInfo } from "./browser-test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { loadAppWithDevRetry } from "./dev-startup-retry";
import {
  containerName,
  fixtureEnvironment,
  localName,
  invoke,
  waitForContainerOperationToSettle,
} from "./container-wiring-support";
import { watchRecoveryCopyReads } from "./recovery-copy-reads";
import { expandProjectUntilVisible } from "./sidebar-project";

/**
 * A preserving rebuild driven from the real renderer against a profile started
 * with `--fixture-environments local,container` (C29): the user starts it,
 * switches to another environment while it runs, comes back to backend-owned
 * progress, and after it completes sees the previous container as a recovery
 * copy — also after a reload. The Docker settings tab's reviewed cleanup lists
 * nothing it would remove from a live environment.
 */

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";

async function login(page: Page, testInfo: TestInfo) {
  // This host diagnostic can cover the sidebar even though local Docker reads
  // work. Acknowledge it without altering the host's firewall or probe result.
  await page.addLocatorHandler(
    page.getByRole("dialog", { name: "Docker containers can't reach Orkestrator", exact: true }),
    async (dialog) => {
      testInfo.annotations.push({
        type: "environment",
        description:
          "Acknowledged container-to-host connectivity warning; Docker Settings uses host-side reads.",
      });
      await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
    },
  );
  // The one-shot login URL is parsed in memory and never copied into output.
  const command = spawnSync("mise", ["run", "dev:login", "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  if (command.status !== 0) throw new Error(command.stderr || "dev:login failed");
  const { loginUrl } = JSON.parse(command.stdout) as { loginUrl?: unknown };
  if (typeof loginUrl !== "string") throw new Error("dev:login returned no login URL");
  await loadAppWithDevRetry(page, testInfo, () =>
    page.goto(loginUrl, { waitUntil: "domcontentloaded" }),
  );
}

async function environmentItem(page: Page, name: string) {
  const expand = page.getByRole("button", { name: /^Expand project / }).first();
  const collapse = page.getByRole("button", { name: /^Collapse project / }).first();
  await expect(expand.or(collapse)).toBeVisible({ timeout: 30_000 });
  await expandProjectUntilVisible(expand, collapse, { timeout: 30_000 });
  const item = page.getByText(name, { exact: true }).first();
  await expect(item).toBeVisible({ timeout: 15_000 });
  return item;
}

async function openContainerSection(page: Page) {
  const item = await environmentItem(page, containerName);
  await item.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Container", exact: true })
    .click();
  await expect(page.getByText("Rebuild container", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
}

async function openDockerTab(page: Page) {
  await page.getByRole("button", { name: "Global settings" }).click();
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Docker", exact: true })
    .click();
}

async function reviewDockerCleanup(page: Page) {
  await expect(page.getByText("System resources", { exact: true })).toBeVisible();
  // By its whole name: "Review cleanup (n)" shows beside it while the host has a
  // container no environment claims, such as one of another profile's.
  await page.getByRole("button", { name: "Review cleanup…", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Can be removed/ })).toBeVisible({
    timeout: 60_000,
  });
}

/**
 * How long the Docker tab may show "Loading Docker stats..." before it must
 * show the loaded or unavailable state. The tab waits on `get_docker_system_stats`,
 * whose slowest chain of bounded Docker reads is `docker info` (15 s) then
 * `docker system df` (60 s), then `docker images` (10 s): 85 s
 * (`apps/backend/src/core/commands/registry-docker.ts`, `containers/resources.ts`). On a Mac that
 * chain took 1.0 s with Docker idle and 3.0 s beside nine concurrent
 * `docker system df -v` reads (2026-11-14), and more than 5 s while Docker
 * served nine builds (to-do 8015 (retired)), so a fixed 5 s failed there.
 */
const DOCKER_STATS_LOAD_MS = 90_000;

test("Global settings opens the Docker tab and reviewed cleanup", async ({ page }, testInfo) => {
  // Two loads at most, then two cleanup reviews of up to 60 s each.
  test.setTimeout(2 * DOCKER_STATS_LOAD_MS + 2 * 60_000 + 60_000);
  await page.setViewportSize({ width: 1280, height: 860 });
  await login(page, testInfo);
  for (const pass of ["first", "after reload"]) {
    if (pass === "after reload") await page.reload({ waitUntil: "domcontentloaded" });
    await openDockerTab(page);
    // The tab shows its own notice when the app knows Docker is unavailable, and
    // Docker's own error when only the statistics are refused. On a host whose
    // session may not use the daemon that error is "permission denied while
    // trying to connect to the docker API". Neither state offers a cleanup.
    const unavailable = page
      .getByText("Docker is not running. Start Docker to see its resources and containers.")
      .or(page.getByText(/permission denied while trying to connect to the docker/i));
    await expect(page.getByText("System resources", { exact: true }).or(unavailable)).toBeVisible({
      timeout: DOCKER_STATS_LOAD_MS,
    });
    if (await unavailable.isVisible()) {
      await expect(page.getByRole("button", { name: /Review cleanup/ })).toHaveCount(0);
      return;
    }
    await reviewDockerCleanup(page);
    await expect(page.getByRole("heading", { name: "Review Docker cleanup" })).toBeVisible();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await expect(page.getByRole("alertdialog")).toBeHidden();
    await expect(page.getByText("System resources", { exact: true })).toBeVisible();
  }
});

test("Docker fixture rebuild keeps running while another environment is open and rehydrates", async ({
  page,
}, testInfo) => {
  test.skip(process.env.ORKESTRATOR_AGENT_TEST_DOCKER !== "1", "Docker fixture profile required");
  test.setTimeout(8 * 60_000);
  await page.setViewportSize({ width: 1280, height: 860 });
  await login(page, testInfo);

  await openContainerSection(page);
  // Earlier runs may have left copies; this rebuild must add exactly one.
  // Count them from the backend: the section shows none while it is still
  // loading, so a count read from the page could start from zero.
  const containerId = (await fixtureEnvironment(containerName)).id;
  const copiesBefore = (
    await invoke<{ copies: Array<{ reason: string }> }>("list_recovery_copies", {
      environmentId: containerId,
    })
  ).copies.filter((copy) => copy.reason === "rebuild-source").length;
  await page.getByRole("button", { name: "Rebuild (keeps files)…" }).click();
  await expect(page.getByText("Rebuild container and keep its files?")).toBeVisible({
    timeout: 30_000,
  });
  const grokPreservation = page.getByRole("listitem").filter({ hasText: /^grok sessions/ });
  await expect(grokPreservation).toContainText("partly:");
  await expect(grokPreservation).toContainText("worktrees.db");
  await expect(grokPreservation).toContainText("memory-v2");
  await expect(page.getByRole("listitem").filter({ hasText: /^codex sessions/ })).toContainText(
    "thread-name index",
  );
  await expect(page.getByRole("listitem").filter({ hasText: /^opencode sessions/ })).toContainText(
    "earlier turns cannot be reverted",
  );
  // The confirmation closes the settings; the rebuild runs in the backend.
  await page.getByRole("button", { name: "Rebuild", exact: true }).click();

  // Switch away at once: the initiating settings view is gone.
  await (await environmentItem(page, localName)).click();
  await page.waitForTimeout(2_000);

  // Back: the section reads progress (or the finished result) from the
  // backend's record, not from the view that started it.
  await openContainerSection(page);
  await expect(page.getByText("Before a rebuild")).toHaveCount(copiesBefore + 1, {
    timeout: 4 * 60_000,
  });
  await expect(page.getByRole("button", { name: "Rebuild (keeps files)…" })).toBeVisible({
    timeout: 60_000,
  });
  // Both of those can show before the rebuild's operation has finished. Let it
  // finish, so the reload reads its settled result and the next spec is not
  // refused by an operation this one started.
  await waitForContainerOperationToSettle(containerId, 4 * 60_000);

  // A reload rehydrates the same state from the backend. A failure here also
  // says what the page's reads returned (flake case 0953).
  const copyReads = watchRecoveryCopyReads(page, testInfo);
  await loadAppWithDevRetry(page, testInfo, () => page.reload({ waitUntil: "domcontentloaded" }));
  await openContainerSection(page);
  await copyReads.explain(containerId, () =>
    expect(page.getByText("Before a rebuild").first()).toBeVisible({ timeout: 15_000 }),
  );
  await page.keyboard.press("Escape");

  // Reviewed cleanup never offers the live environment's resources.
  await openDockerTab(page);
  await reviewDockerCleanup(page);
  await expect(
    page.getByText(/Review Docker cleanup|Nothing to clean up|can be removed/i).first(),
  ).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("In use by an environment").first()).toBeVisible();
});
