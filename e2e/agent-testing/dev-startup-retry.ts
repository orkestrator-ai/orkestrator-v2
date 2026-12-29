import { expect, type Page, type TestInfo } from "@playwright/test";
import { watchDockerCheck } from "./docker-startup-dialog";

/**
 * Loads the app and retries once only for the dev server's transient
 * "Failed to fetch dynamically imported module" on the renderer entry
 * (flake 0167, seen under Docker load). A production build serves a bundle,
 * so this cannot hide a user-facing failure; any other startup failure still
 * fails the case. The retry is recorded as an annotation. Returns once the app
 * that started, on either load, has its Docker answer and the dialog it may
 * open for it is gone.
 */
export async function loadAppWithDevRetry(
  page: Page,
  testInfo: Pick<TestInfo, "annotations">,
  load: () => Promise<unknown>,
): Promise<void> {
  const notice = page.getByRole("dialog", {
    name: "Docker containers can't reach Orkestrator",
    exact: true,
  });
  await page.addLocatorHandler(notice, async () => {
    await notice.getByRole("button", { name: "Close", exact: true }).first().click();
  });
  const console: string[] = [];
  const listener = (message: { text(): string }) => {
    const text = message.text();
    if (text.includes("DesktopStartup") || text.includes("[web.startup]")) {
      console.push(text.slice(0, 500));
    }
  };
  page.on("console", listener);
  let dockerCheck = watchDockerCheck(page);
  try {
    await load();
    const failed = page.getByText("Orkestrator couldn’t connect");
    const ready = page.getByRole("button", { name: /^(Expand|Collapse) project / }).first();
    await expect(failed.or(ready).first()).toBeVisible({ timeout: 30_000 });
    if (!(await failed.isVisible())) return await dockerCheck.settle();
    expect(
      console.some((line) => line.includes("Failed to fetch dynamically imported module")),
      "renderer failed to start for a reason other than 0167",
    ).toBe(true);
    testInfo.annotations.push({ type: "retry", description: "flake 0167: reloaded once" });
    // The reload gets a Docker answer of its own, so it needs a new watcher.
    dockerCheck.stop();
    dockerCheck = watchDockerCheck(page);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(ready).toBeVisible({ timeout: 30_000 });
    await dockerCheck.settle();
  } finally {
    page.off("console", listener);
    dockerCheck.stop();
  }
}
