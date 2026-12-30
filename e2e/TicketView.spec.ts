import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page, type TestInfo } from "@playwright/test";

/**
 * The ticket view's Ticket and Notes tabs in a real browser
 * (`e2e/fixture/TicketViewFixture.tsx`): the tab a ticket opens on, each
 * tab's action bar staying in view while its column scrolls, and Merge
 * enabled only for a ready pull request. Screenshots land in
 * `output/visual-previews/`.
 */

async function preview(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const dir = path.resolve("output/visual-previews");
  await mkdir(dir, { recursive: true });
  await page.screenshot({
    path: path.join(dir, `ticket-view-${name}-${testInfo.project.name}.png`),
  });
}

test("a failed ticket body read can be retried with the keyboard", async ({ page }, testInfo) => {
  await page.goto("/ticket-view?body-retry&nonotes");
  const dialog = page.getByRole("dialog");
  const edit = dialog.getByRole("button", { name: "Edit" });
  await expect(dialog.getByRole("status", { name: "Loading the ticket" })).toBeVisible();
  await expect(edit).toBeDisabled();
  await preview(page, testInfo, "body-retry-loading");

  await page.evaluate(() => window.dispatchEvent(new Event("ticket-body-fail")));
  await expect(
    dialog.getByRole("status").filter({ hasText: "Could not load the ticket." }),
  ).toBeVisible();
  const retry = dialog.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeVisible();
  await expect(edit).toBeDisabled();
  await preview(page, testInfo, "body-retry-failure");

  await retry.press("Enter");
  await expect(edit).toBeEnabled();
  await expect(dialog.getByRole("heading", { name: "Acceptance criteria" })).toBeVisible();
  await preview(page, testInfo, "body-retry-recovered");
});

test.describe("the ticket view", () => {
  test("opens on the Ticket tab, indexes its sections and keeps its bar while scrolling", async ({
    page,
  }, testInfo) => {
    await page.goto("/ticket-view?column=in-progress");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("tab", { name: "Ticket" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const bar = dialog.getByRole("toolbar", { name: "Ticket actions" });
    await expect(bar.getByRole("button", { name: "Build…" })).toBeVisible();
    await expect(bar.getByRole("button", { name: "Edit" })).toBeEnabled();
    await preview(page, testInfo, "ticket-tab");

    const index = dialog.getByRole("navigation", { name: "Ticket sections" });
    if (await index.isVisible()) {
      await index.getByRole("link", { name: "Comments and activity" }).click();
      await expect(dialog.getByRole("region", { name: "Comments and activity" })).toBeInViewport();
    } else {
      await dialog.getByTestId("ticket-view-scroll").evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
    }
    await expect(bar).toBeInViewport();
    await preview(page, testInfo, "ticket-tab-scrolled");
  });

  test("a Review ticket with Notes opens on Notes, whose bar shows the PR and gates merging", async ({
    page,
  }, testInfo) => {
    await page.goto("/ticket-view?column=review");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("tab", { name: "Notes" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const bar = dialog.getByRole("toolbar", { name: "Pull request actions" });
    await expect(bar.getByTestId("ticket-pr-state")).toHaveText("Checks running");
    await expect(bar.getByRole("button", { name: "Auto-merge" })).toBeEnabled();
    await preview(page, testInfo, "notes-tab-review");

    await dialog.getByTestId("ticket-notes-scroll").evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await expect(bar).toBeInViewport();
    await preview(page, testInfo, "notes-tab-scrolled");

    // Merge opens the options while checks run: merging waits, Auto-merge &
    // Cleanup is offered.
    await bar.getByRole("button", { name: "Merge", exact: true }).click();
    const options = page
      .getByRole("alertdialog", { name: "Merge pull request" })
      .getByRole("group", { name: "Merge options" });
    await expect(options.getByRole("button", { name: "Merge PR" })).toBeDisabled();
    await expect(options.getByRole("button", { name: "Auto-merge & Cleanup" })).toBeEnabled();
    await expect(options.getByRole("button", { name: "Resolve" })).toHaveCount(0);
    await preview(page, testInfo, "notes-tab-merge-options");
  });

  test("Merge is enabled when the pull request is ready, and opens the options before merging", async ({
    page,
  }, testInfo) => {
    await page.goto("/ticket-view?column=review&ready");
    const bar = page.getByRole("toolbar", { name: "Pull request actions" });
    await expect(bar.getByTestId("ticket-pr-state")).toHaveText("Ready to merge");
    await expect(bar.getByRole("button", { name: "Merge", exact: true })).toBeEnabled();
    await preview(page, testInfo, "notes-tab-ready");
    await bar.getByRole("button", { name: "Merge", exact: true }).click();
    const dialog = page.getByRole("alertdialog", { name: "Merge pull request" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Merge PR" })).toBeEnabled();
    await expect(
      dialog.getByRole("link", { name: /^#2113 feat\(tickets\): keep the notes bar in view/ }),
    ).toBeVisible();
    await preview(page, testInfo, "merge-window-pull-request");
  });

  test("a ticket with no build has Notes disabled with the reason", async ({ page }, testInfo) => {
    await page.goto("/ticket-view?column=review&nonotes");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("tab", { name: "Notes" })).toBeDisabled();
    await expect(dialog.getByTestId("ticket-notes-unavailable")).toHaveText(
      "No build has run for this ticket yet.",
    );
    await expect(dialog.getByRole("tab", { name: "Ticket" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await preview(page, testInfo, "no-notes");
  });
});

test("a ticket whose environment was deleted keeps its test results", async ({
  page,
}, testInfo) => {
  await page.goto("/ticket-view?nonotes&kept");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "Test results" }).click();
  const results = dialog.getByTestId("ticket-test-results-tab");
  await expect(results.getByText("46 tests passed, 0 failed, 1 skipped.")).toBeVisible();
  await expect(results.getByText(/Exit code 101/)).toBeVisible();
  const command = results.getByText("cargo test --workspace").first();
  await command.click();
  await expect(results.getByText("46 passed; 0 failed; 1 ignored")).toBeVisible();
  const width = await results.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(width).toBeLessThanOrEqual(0);
  await preview(page, testInfo, "kept-test-results");
});

test("a ticket with many deleted builds loads its earlier test results", async ({
  page,
}, testInfo) => {
  await page.goto("/ticket-view?nonotes&kept&earlier");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "Test results" }).click();
  const results = dialog.getByTestId("ticket-test-results-tab");
  const more = results.getByRole("button", { name: "Load earlier results" });
  await more.scrollIntoViewIfNeeded();
  await preview(page, testInfo, "kept-test-results-earlier");
  await more.click();
  await expect(results.getByText("31 tests passed, 0 failed, 0 skipped.")).toBeVisible();
  await expect(results.getByText("46 tests passed, 0 failed, 1 skipped.")).toHaveCount(1);
  await expect(more).toHaveCount(0);
});

test("ticket merge and both auto-merge controls ask for the ticket project's destination", async ({
  page,
}, testInfo) => {
  await page.goto("/ticket-view?column=review&ready&base=release");
  const bar = page.getByRole("toolbar", { name: "Pull request actions" });
  await bar.getByRole("button", { name: "Merge", exact: true }).click();
  const options = page.getByRole("alertdialog", { name: "Merge pull request" });
  await expect(options.locator('[data-target-mismatch="true"]')).toHaveText("release");
  const warning = page.getByRole("alertdialog", { name: "Merge into non-target branch?" });
  await options.getByRole("button", { name: "Merge PR" }).click();
  await expect(warning).toContainText("pull request #2113 into release");
  await warning.getByRole("button", { name: "Cancel" }).click();
  await options.getByRole("button", { name: "Auto-merge & Cleanup" }).click();
  await expect(
    warning.getByRole("button", { name: "Accept and turn on auto-merge" }),
  ).toBeVisible();
  await warning.getByRole("button", { name: "Cancel" }).click();
  await options.getByRole("button", { name: "Cancel" }).click();
  const toggle = bar.getByRole("button", { name: "Auto-merge" });
  await toggle.click();
  await expect(warning).toContainText("pull request #2113 into release");
  await preview(page, testInfo, "review-auto-merge-confirmation");
  await warning.getByRole("button", { name: "Cancel" }).click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
});
