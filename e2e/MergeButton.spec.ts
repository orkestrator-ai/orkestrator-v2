import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { PULL_REQUEST_TITLES } from "./fixture/pull-request-titles";

/**
 * The action bar's single Merge PR button in a real browser
 * (`e2e/fixture/AutoMergeErrorFixture.tsx`): green when GitHub reports the PR
 * mergeable, green with a spinner while it is still checking, red for
 * conflicts, and one dialog holding merge, resolve and Auto-merge & Cleanup.
 * Screenshots land in `output/visual-previews/`.
 */

async function preview(target: Page | Locator, testInfo: TestInfo, name: string) {
  const dir = path.resolve("output/visual-previews");
  await mkdir(dir, { recursive: true });
  await target.screenshot({
    path: path.join(dir, `merge-button-${name}-${testInfo.project.name}.png`),
  });
}

function mergeButton(page: Page) {
  return page.locator("[data-mobile-toolbar]").getByRole("button", { name: "Merge PR" });
}

const STATES = [
  { mergeable: "yes", state: "mergeable" },
  { mergeable: "checking", state: "checking" },
  { mergeable: "conflicts", state: "conflicts" },
] as const;

for (const { mergeable, state } of STATES) {
  test(`one Merge PR button shows the ${state} state and opens every option`, async ({
    page,
  }, testInfo) => {
    const grid = testInfo.project.name === "mobile-chromium";
    await page.goto(
      `/auto-merge-error?message=none&autoMerge=off&mergeable=${mergeable}${grid ? "&presentation=grid" : ""}`,
    );
    const button = mergeButton(page);
    await expect(button).toBeEnabled();
    await expect(button).toHaveAttribute("data-mergeability", state);
    await expect(button.getByTestId("merge-pr-checking")).toHaveCount(state === "checking" ? 1 : 0);
    // Only one merge-ish control: no separate Resolve, Checking or Integrate button.
    const bar = page.locator("[data-mobile-toolbar]");
    await expect(bar.getByRole("button", { name: /^Resolve$|Checking|Integrate/ })).toHaveCount(0);
    await expect(bar.getByRole("button", { name: "Auto-merge" })).toBeVisible();
    await preview(page.locator("[data-mobile-toolbar]").first(), testInfo, `${state}-bar`);

    await button.click();
    const options = page.getByRole("group", { name: "Merge options" });
    await expect(options).toBeVisible();
    await expect(options.getByRole("button", { name: "Merge PR" })).toBeEnabled({
      enabled: state === "mergeable",
    });
    await expect(options.getByRole("button", { name: "Resolve" })).toBeEnabled({
      enabled: state !== "mergeable",
    });
    await expect(options.getByRole("button", { name: "Auto-merge & Cleanup" })).toBeEnabled();
    await preview(page, testInfo, `${state}-dialog`);
  });
}

test("focuses Cancel after a keyboard merge request into a non-target branch", async ({
  page,
}, testInfo) => {
  const presentation = testInfo.project.name === "mobile-chromium" ? "&presentation=grid" : "";
  await page.goto(`/auto-merge-error?message=none&autoMerge=off&base=release${presentation}`);
  await mergeButton(page).click();
  const options = page.getByRole("group", { name: "Merge options" });
  await options.getByRole("button", { name: "Merge PR" }).press("Enter");
  const warning = page.getByRole("alertdialog", { name: "Merge into non-target branch?" });
  await expect(warning).toContainText("pull request #7 into release");
  const cancel = warning.getByRole("button", { name: "Cancel" });
  await expect(cancel).toBeFocused();
  await preview(page, testInfo, "review-confirmation");
  await cancel.press("Enter");
  await expect(options).toBeVisible();
});

test("describes an unknown base and withholds merge actions", async ({ page }, testInfo) => {
  await page.goto("/auto-merge-error?message=none&autoMerge=off&unknownBase");
  await mergeButton(page).click();
  const dialog = page.getByRole("alertdialog", { name: "Merge pull request" });
  await expect(dialog).toContainText("Waiting for GitHub to report the destination branch.");
  await expect(dialog.getByRole("button", { name: "Merge PR" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Auto-merge & Cleanup" })).toBeDisabled();
  await preview(page, testInfo, "review-unknown-base");
});

const PULL_REQUEST_URL = "https://github.com/fixture/project/pull/7";
const LONG_BRANCH = "test-wait-optimization-80530541e1d5-r1";

/** How many lines a run of text takes; a word broken in the middle takes two. */
function lineCount(target: Locator): Promise<number> {
  return target.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top))).size;
  });
}

for (const title of ["short", "long", "none"] as const) {
  test(`names the pull request and links to GitHub (${title} title)`, async ({
    page,
  }, testInfo) => {
    const phone = testInfo.project.name === "mobile-chromium";
    if (phone) await page.setViewportSize({ width: 320, height: 720 });
    await page.goto(
      `/auto-merge-error?message=none&autoMerge=off&title=${title}&branch=${LONG_BRANCH}${phone ? "&presentation=grid" : ""}`,
    );
    await mergeButton(page).click();
    const dialog = page.getByRole("alertdialog", { name: "Merge pull request" });
    const label = title === "none" ? "#7" : `#7 ${PULL_REQUEST_TITLES[title]}`;
    const link = dialog.getByRole("link", {
      name: `${label} (opens the pull request on GitHub)`,
      exact: true,
    });
    await expect(link).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    const overflow = await dialog.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    // The base branch keeps to one line wherever the sentence wraps.
    expect(await lineCount(dialog.locator("code", { hasText: /^main$/ }))).toBe(1);
    await preview(page, testInfo, `pull-request-${title}`);

    await link.press("Enter");
    await expect(page.locator("body")).toHaveAttribute("data-opened-url", PULL_REQUEST_URL);
    await expect(dialog).toBeVisible();
    expect(page.context().pages()).toHaveLength(1);
  });
}

test("the non-target confirmation names the pull request too", async ({ page }, testInfo) => {
  const phone = testInfo.project.name === "mobile-chromium";
  await page.goto(
    `/auto-merge-error?message=none&autoMerge=off&title=short&base=dev${phone ? "&presentation=grid" : ""}`,
  );
  await mergeButton(page).click();
  const options = page.getByRole("group", { name: "Merge options" });
  await options.getByRole("button", { name: "Merge PR" }).click();
  const warning = page.getByRole("alertdialog", { name: "Merge into non-target branch?" });
  const link = warning.getByRole("link", { name: /^#7 fix\(tests\)/ });
  await expect(link).toBeVisible();
  await expect(warning.getByRole("button", { name: "Cancel" })).toBeFocused();
  await preview(page, testInfo, "pull-request-confirmation");
  await link.click();
  await expect(page.locator("body")).toHaveAttribute("data-opened-url", PULL_REQUEST_URL);
  await expect(warning).toBeVisible();
});
