import { expect, test, type Page } from "@playwright/test";

function row(page: Page, command: string) {
  return page
    .getByRole("button", { name: `View terminal output for ${command}`, exact: true })
    .locator("xpath=ancestor::tr");
}

test("a failing command's row expands to its failing tests, grouped by file and describe", async ({
  page,
}) => {
  await page.goto("/review-validation-tests");
  await expect(row(page, "mise run test")).toContainText("2 failed · 20 passed · 1 skipped");

  await row(page, "mise run test").click();
  const toggle = page.getByRole("button", { name: "Hide tests for mise run test", exact: true });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");

  const filters = page.getByRole("group", { name: "Show tests" });
  await expect(filters.getByRole("button", { name: /^Failed 2/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // Failing groups open on their own; the error and the triage verdict show.
  await expect(page.getByText("formats a queued wait under a minute")).toBeVisible();
  await expect(page.getByText('Received: "0:42"')).toBeVisible();
  await expect(page.getByText("related · test file changed")).toBeVisible();
  await expect(page.getByText("pre-existing on merge base")).toBeVisible();
  await expect(page.getByText("From the command's JUnit reports")).toBeVisible();

  // "View in output" opens the same terminal output the icon does.
  await page.getByRole("button", { name: "View in output" }).first().click();
  await expect(page.getByRole("dialog", { name: "Terminal output" })).toBeVisible();
  await page.keyboard.press("Escape");

  await filters.getByRole("button", { name: /^All 23/ }).click();
  await expect(
    page.getByText("apps/web/src/components/review/ReviewValidationStatus.test.tsx", {
      exact: true,
    }),
  ).toBeVisible();
  await toggle.click();
  await expect(
    page.getByRole("button", { name: "Show tests for mise run test", exact: true }),
  ).toHaveAttribute("aria-expanded", "false");
});

test("rows with no tests, or still running, say why", async ({ page }) => {
  await page.goto("/review-validation-tests");
  await row(page, "mise run typecheck").click();
  await expect(
    page.getByText("No individual tests were found in this command's output."),
  ).toBeVisible();
  await row(page, "mise run test:browser").click();
  await expect(page.getByText("Tests are listed when this command finishes.")).toBeVisible();
});

test("a slow read shows that the tests are loading", async ({ page }) => {
  await page.goto("/review-validation-tests?loading");
  await row(page, "uv run pytest -v").click();
  await expect(page.getByText("Loading tests…")).toBeVisible();
});

test("the nested error stays in view while its table scrolls sideways", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 860 });
  await page.goto("/review-validation-tests");
  await page
    .getByRole("button", { name: "Show tests for mise run test", exact: true })
    .press("Enter");
  const snippet = page.getByText('Received: "0:42"');
  await expect(snippet).toBeVisible();
  const tree = page.locator("[data-slot='validation-tests']");
  const geometry = await tree.evaluate((panel) => {
    const scroller = panel.closest(".overflow-x-auto")!;
    scroller.scrollLeft = scroller.scrollWidth;
    const viewport = scroller.getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    const error = panel.querySelector("pre")!.getBoundingClientRect();
    return {
      scrollLeft: scroller.scrollLeft,
      leftInset: bounds.left - viewport.left,
      rightInset: viewport.right - bounds.right,
      errorFits: error.left >= viewport.left && error.right <= viewport.right,
    };
  });
  expect(geometry.scrollLeft).toBeGreaterThan(0);
  expect(Math.abs(geometry.leftInset)).toBeLessThan(3);
  expect(Math.abs(geometry.rightInset)).toBeLessThan(3);
  expect(geometry.errorFits).toBe(true);
});
