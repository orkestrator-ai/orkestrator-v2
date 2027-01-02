import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

const preview = (name: string) => path.resolve("output/visual-previews", `${name}.png`);

async function openDesk(page: Page, restart: string) {
  await page.goto(`/machines-settings?machine=node&machineName=Desk&restart=${restart}`);
  await page.getByRole("button", { name: /^Settings for Desk/ }).click();
  return page.getByRole("dialog", { name: "Desk", exact: true }).getByTestId("machine-restart");
}

test("a busy machine says what a restart interrupts, can wait, and can be cancelled", async ({
  page,
}, testInfo) => {
  const section = await openDesk(page, "busy");
  await section.getByRole("button", { name: "Restart Orkestrator on Desk" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByTestId("machine-restart-impact")).toContainText(
    "2 agents working · 1 build pipeline · 3 host terminals · 2 host servers (they restart too)",
  );
  const box = (await confirm.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: preview(`machine-restart-confirm-${testInfo.project.name}`) });
  await confirm.getByRole("button", { name: "Restart when idle" }).click();
  await expect(confirm).toBeHidden();
  await expect(section.getByRole("status")).toContainText("Waits until no agent or pipeline");
  await page.screenshot({ path: preview(`machine-restart-waiting-${testInfo.project.name}`) });
  await section.getByRole("button", { name: "Cancel restart" }).click();
  await expect(section.getByRole("status")).toContainText("cancelled");
});

test("an idle machine restarts and the page says when it is back", async ({ page }, testInfo) => {
  const section = await openDesk(page, "idle");
  await section.getByRole("button", { name: "Restart Orkestrator on Desk" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByRole("button", { name: "Restart now" })).toHaveCount(0);
  await confirm.getByRole("button", { name: "Restart", exact: true }).click();
  await expect(section.getByRole("status")).toContainText("It is back: running since", {
    timeout: 15_000,
  });
  await page.screenshot({ path: preview(`machine-restart-back-${testInfo.project.name}`) });
});

for (const [mode, text] of [
  ["old", "which cannot be restarted from here"],
  ["by-hand", "nothing would start it again"],
] as const) {
  test(`a machine that cannot restart itself says so: ${mode}`, async ({ page }, testInfo) => {
    const section = await openDesk(page, mode);
    await expect(section.getByTestId("machine-restart-unavailable")).toContainText(text);
    await expect(
      section.getByRole("button", { name: "Restart Orkestrator on Desk" }),
    ).toBeDisabled();
    await page.screenshot({ path: preview(`machine-restart-${mode}-${testInfo.project.name}`) });
  });
}

for (const [button, decision] of [
  ["Restart now", "approve"],
  ["Do not restart", "reject"],
] as const) {
  test(`a coordinator's restart at once needs the user's answer: ${decision}`, async ({
    page,
  }, testInfo) => {
    await page.addInitScript(() =>
      sessionStorage.setItem("node-action-fixture-scenario", "restart"),
    );
    await page.goto("/node-action-requests");
    const dialog = page.getByTestId("machine-restart-request");
    await expect(dialog).toContainText("2 agents working");
    await expect(dialog).toContainText("What runs there could not be read.");
    // Escape must neither approve nor lose the request.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    if (decision === "approve") {
      await page.screenshot({
        path: preview(`machine-restart-approval-${testInfo.project.name}`),
      });
    }
    await dialog.getByRole("button", { name: button }).click();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => sessionStorage.getItem("decision:restart"))).toBe(decision);
  });
}
