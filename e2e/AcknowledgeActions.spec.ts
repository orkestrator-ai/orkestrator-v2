import { expect, test } from "@playwright/test";
import path from "node:path";

/**
 * ui-performance 1002: Stop and the mode picker acknowledge a press before the
 * backend answers. The fixture's backend holds each answer until asked.
 */
const preview = (name: string, project: string) =>
  path.resolve(`output/visual-previews/acknowledge-${name}-${project}.png`);

test("Stop and the mode picker acknowledge in the frame of the press", async ({
  page,
}, testInfo) => {
  await page.goto("/acknowledge-actions");
  const fixture = page.getByTestId("acknowledge-actions-fixture");
  const stop = page.getByRole("button", { name: "Stop current query" });
  const mode = page.getByTestId("fixture-mode-picker");
  const indicator = page.getByTestId("fixture-working-indicator");
  await expect(stop).toBeVisible();
  await expect(mode).toHaveAccessibleName("Mode: Build");
  await expect(indicator).toHaveText("Working…");
  // The pipeline box is already free while its message shows as sending.
  await expect(page.getByTestId("pipeline-composer-sending")).toContainText("Sending…");
  await fixture.screenshot({ path: preview("before", testInfo.project.name) });

  await stop.click();
  // The backend has not answered: the press alone changed the label.
  await expect(stop).toContainText("Stopping…");
  await expect(indicator).toHaveText("Stopping…");
  await expect(page.getByRole("button", { name: "Backend answers (1)" })).toBeVisible();

  await mode.click();
  await page.getByRole("menuitemradio", { name: "Plan" }).click();
  await expect(mode).toHaveAccessibleName("Mode: Plan");
  await expect(page.getByRole("button", { name: "Backend answers (2)" })).toBeVisible();
  await fixture.screenshot({ path: preview("pending", testInfo.project.name) });

  await page.getByRole("button", { name: "Backend answers (2)" }).click();
  // The turn is shown as stopped only once the backend says so.
  await expect(stop).toBeHidden();
  await expect(indicator).toHaveText("Idle");
  await expect(mode).toHaveAccessibleName("Mode: Plan");
  await fixture.screenshot({ path: preview("answered", testInfo.project.name) });
});

test("a retained failed draft can be loaded once the composer is free", async ({
  page,
}, testInfo) => {
  await page.goto("/acknowledge-actions?failed-draft");
  const fixture = page.getByTestId("fixture-pipeline-composer");
  const input = page.getByRole("textbox", { name: "Send a message to the agent" });
  const failed = page.getByText("Message failed to send");
  await expect(input).toHaveValue("A newer draft stays here.");
  await fixture.screenshot({ path: preview("recovery-collapsed", testInfo.project.name) });

  await failed.click();
  const load = page.getByRole("button", { name: "Load into composer" });
  await expect(load).toBeDisabled();
  await fixture.screenshot({ path: preview("recovery-occupied", testInfo.project.name) });

  await input.clear();
  await expect(load).toBeEnabled();
  await fixture.screenshot({ path: preview("recovery-empty", testInfo.project.name) });
  await load.focus();
  await expect(load).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(input).toHaveValue(
    "Please also update the release notes with the changes from this build.",
  );
  await expect(failed).toHaveCount(0);
  await expect(input).toBeFocused();
  await fixture.screenshot({ path: preview("recovery-loaded", testInfo.project.name) });
});
