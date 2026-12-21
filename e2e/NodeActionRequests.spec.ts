import { expect, test } from "@playwright/test";

test("a double-click on Delete cannot approve the next queued deletion", async ({ page }, info) => {
  await page.goto("/node-action-requests");
  const dialog = page.getByRole("alertdialog");
  const remove = dialog.getByRole("button", { name: "Delete on Build box" });
  const decisions = () =>
    page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("node-action-fixture-decisions") ?? "[]"),
    );
  const capture = async (state: string) => {
    if (process.env.ORKESTRATOR_CAPTURE_NODE_ACTION_REQUESTS === "1") {
      await page.screenshot({
        path: `output/visual-previews/node-action-${state}-${info.project.name}.png`,
        animations: "disabled",
      });
    }
  };

  await expect(dialog.getByRole("heading")).toContainText("worker-a");
  await remove.click({ trial: true });
  await capture("before-handoff");
  const button = (await remove.boundingBox())!;
  await page.mouse.dblclick(button.x + button.width / 2, button.y + button.height / 2);

  await expect(dialog.getByRole("heading")).toContainText("worker-b");
  await expect(remove).toBeDisabled();
  expect(await decisions()).toEqual(["worker-a"]);
  await capture("queued");

  const confirm = dialog.getByRole("checkbox", { name: "I confirm this deletion" });
  await expect(confirm).not.toBeChecked();
  await confirm.focus();
  await page.keyboard.press("Space");
  await expect(confirm).toBeChecked();
  await expect(remove).toBeEnabled();
  await capture("confirmed");
  await remove.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Deleted worker-b.")).toBeVisible();
  expect(await decisions()).toEqual(["worker-a", "worker-b"]);
  await capture("finished");

  await page.reload();
  await expect(dialog).toHaveCount(0);
  expect(await decisions()).toEqual(["worker-a", "worker-b"]);
});

for (const viewport of [
  { name: "desktop", width: 1280, height: 800 },
  { name: "narrow", width: 390, height: 844 },
]) {
  test(`a request its owner cannot carry out offers only Reject, and a newer kind is announced (${viewport.name})`, async ({
    page,
  }, info) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() =>
      sessionStorage.setItem("node-action-fixture-scenario", "route-blocked"),
    );
    await page.goto("/node-action-requests");
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("It cannot be approved here");
    await expect(dialog.getByRole("button", { name: "Approve" })).toBeDisabled();
    await expect(page.getByText("A coordinator request needs a newer Orkestrator")).toBeVisible();
    if (process.env.ORKESTRATOR_CAPTURE_NODE_ACTION_REQUESTS === "1") {
      await page.screenshot({
        path: `output/visual-previews/node-action-route-blocked-${viewport.name}-${info.project.name}.png`,
        animations: "disabled",
      });
    }
    await dialog.getByRole("button", { name: "Reject" }).click();
    await expect(dialog).toHaveCount(0);
    expect(
      await page.evaluate(() =>
        JSON.parse(sessionStorage.getItem("node-action-fixture-decisions") ?? "[]"),
      ),
    ).toEqual(["patch"]);
  });
}

test("a review whose code fails to load keeps the request pending", async ({ page }, info) => {
  await page.addInitScript(() =>
    sessionStorage.setItem("node-action-fixture-scenario", "editor-failed"),
  );
  await page.goto("/node-action-requests");
  const failed = page.getByTestId("node-action-request-load-failed");
  await expect(failed).toContainText("This review could not load");
  await expect(failed.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(failed.getByRole("button", { name: "Reload application" })).toBeVisible();
  if (process.env.ORKESTRATOR_CAPTURE_NODE_ACTION_REQUESTS === "1") {
    await page.screenshot({
      path: `output/visual-previews/node-action-editor-failed-${info.project.name}.png`,
      animations: "disabled",
    });
  }
  expect(
    await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("node-action-fixture-decisions") ?? "[]"),
    ),
  ).toEqual([]);
});

for (const decision of ["approve", "reject"]) {
  test(`a mixed-machine deletion has one review and one decision (${decision})`, async ({
    page,
  }, info) => {
    await page.addInitScript(() => sessionStorage.setItem("node-action-fixture-scenario", "batch"));
    await page.goto("/node-action-requests");
    const dialog = page.getByRole("alertdialog");
    await expect(dialog.getByRole("heading")).toHaveText("Delete 4 environments?");
    const rows = dialog.getByRole("listitem");
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(0)).toContainText("Running");
    await expect(rows.nth(1)).toContainText("Storefront · Build box");
    await expect(rows.nth(1)).toContainText("Uncommitted changes");
    await expect(rows.nth(1)).toContainText("Open PR");
    await expect(rows.nth(3)).toContainText("Will be skipped");
    const cancel = dialog.getByRole("button", { name: "Cancel" });
    await expect(cancel).toBeFocused();
    await expect.poll(() => dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (decision === "approve" && process.env.ORKESTRATOR_CAPTURE_NODE_ACTION_REQUESTS === "1") {
      await page.screenshot({
        path: `output/visual-previews/node-action-batch-review-${info.project.name}.png`,
        animations: "disabled",
      });
    }
    if (decision === "approve") {
      await dialog.getByRole("button", { name: "Confirm deletion" }).focus();
    }
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    if (decision === "approve") {
      await expect(page.getByText("Deleted 3 of 4 environments.")).toBeVisible();
      if (process.env.ORKESTRATOR_CAPTURE_NODE_ACTION_REQUESTS === "1") {
        await page.screenshot({
          path: `output/visual-previews/node-action-batch-settled-${info.project.name}.png`,
          animations: "disabled",
        });
      }
    }
    await page.reload();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => sessionStorage.getItem("batch-decision"))).toBe(decision);
    expect(await page.evaluate(() => sessionStorage.getItem("node-action-fixture-decisions"))).toBe(
      '["batch"]',
    );
  });
}
