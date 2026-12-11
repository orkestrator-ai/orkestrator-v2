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
