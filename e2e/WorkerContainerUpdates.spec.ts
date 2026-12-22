import { expect, test } from "@playwright/test";

const updater = {
  kind: "standalone",
  available: true,
  reason: null,
  latestVersion: "2.44.0-beta",
  updateAvailable: true,
  checkedAt: "2026-12-22T01:00:00.000Z",
  checkError: null,
};
const job = {
  id: "job-1",
  helper: true,
  state: "succeeded",
  fromVersion: "2.43.0-beta",
  requestedVersion: null,
  targetVersion: "2.44.0-beta",
  drain: "now",
  idleDeadline: null,
  progressPercent: null,
  restartAt: null,
  error: null,
  requestedAt: "2026-12-22T01:00:00.000Z",
  updatedAt: "2026-12-22T01:00:00.000Z",
  completedAt: null,
};
const worker = { containerVersion: "2.43.0-beta", containerOutdated: true, helper: true };
const base = { version: "2.43.0-beta", updateChannel: "beta", updater };

const STATES = {
  before: base,
  "helper-off": { ...base, worker: { ...worker, helper: false } },
  "helper-on": { ...base, worker },
  preparing: { ...base, worker, job: { ...job, state: "downloading", progressPercent: 0 } },
  replacing: { ...base, worker, job: { ...job, state: "restarting" } },
  failed: {
    ...base,
    worker,
    job: {
      ...job,
      state: "failed",
      error: "The new worker backend did not become ready. Restored the previous worker.",
    },
  },
  succeeded: {
    ...base,
    version: "2.44.0-beta",
    updater: { ...updater, updateAvailable: false },
    worker: { containerVersion: "2.44.0-beta", containerOutdated: false, helper: true },
    job,
  },
};

for (const [name, state] of Object.entries(STATES)) {
  test(`worker container updates fit the dialog: ${name}`, async ({ page }, testInfo) => {
    await page.goto(`/machines-settings?maintenance=${encodeURIComponent(JSON.stringify(state))}`);
    await page.getByRole("button", { name: /^Updates for Desk/ }).click();
    const body = page.getByTestId("machine-updates");
    await expect(body.getByRole("button", { name: "Check for updates" })).toBeVisible();
    await expect(body.getByTestId("worker-container-notice")).toHaveCount(
      name === "helper-off" ? 1 : 0,
    );
    // Nothing is cut off or scrolls sideways, also on a phone.
    expect(await body.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    if (name === "helper-off") {
      await expect(page.getByRole("button", { name: "Copy ork-worker update" })).toBeVisible();
    }
    const shots = process.env.ORKESTRATOR_SHOTS;
    const dialog = page.getByRole("dialog").last();
    if (shots) await dialog.screenshot({ path: `${shots}/${name}-${testInfo.project.name}.png` });
    if (name === "helper-on") {
      await body.getByRole("button", { name: "Install 2.44.0-beta" }).click();
      const confirm = page.getByRole("alertdialog");
      await expect(confirm).toContainText("replaces the container, the backend and the ork-worker");
      if (shots)
        await confirm.screenshot({ path: `${shots}/confirm-${testInfo.project.name}.png` });
    }
  });
}
