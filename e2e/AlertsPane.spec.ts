import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/** Screenshots for the change's review; git-ignored. */
const PREVIEWS = path.resolve(import.meta.dirname, "../output/visual-previews");
async function shot(page: Page, name: string, project: string) {
  if (process.env.ALERTS_PANE_SCREENSHOTS !== "1") return;
  await page.getByTestId("alerts-panel").screenshot({
    path: path.join(PREVIEWS, `alerts-pane-${name}-${project}.png`),
    animations: "disabled",
  });
}

const FILTERS = [
  [
    "Needs you",
    9,
    ["sign-in-flow", "flaky-ci", "old-checkout", "Codex · Work", "“Watch the release” was paused"],
    ["billing-export"],
  ],
  ["Questions", 3, ["sign-in-flow", "rate-limits"], ["flaky-ci"]],
  [
    "Failures",
    4,
    ["flaky-ci", "search-index", "old-checkout", "docs · woken 3 times"],
    ["sign-in-flow"],
  ],
  ["Accounts", 1, ["Codex · Work"], ["flaky-ci"]],
  ["Automations", 1, ["“Watch the release” was paused"], ["flaky-ci", "Codex · Work"]],
  ["Finished", 2, ["billing-export", "release-notes"], ["sign-in-flow"]],
] as const;
const EMPTY = [
  ["Needs you", "Nothing needs you"],
  ["Questions", "No open questions"],
  ["Failures", "No failures"],
  ["Accounts", "No accounts need signing in"],
  ["Automations", "Nothing from your automations"],
  ["Finished", "No finished work to view"],
] as const;
const slug = (name: string) => name.toLowerCase().replace(" ", "-");
const filterBar = (page: Page) => page.getByRole("group", { name: "Filter alerts" });

test("each filter shows its count and only its own kind", async ({ page }, testInfo) => {
  await page.goto("/alerts-pane");
  const filters = filterBar(page).getByRole("button");
  await expect(filters).toHaveText(FILTERS.map(([name, count]) => `${name} ${count}`));
  await expect(filters.first()).toHaveAttribute("aria-pressed", "true");
  // Finished work is in no count but its own.
  await expect(page.getByRole("button", { name: "Alerts, 9 need you" })).toBeVisible();
  for (const [name, count, listed, absent] of FILTERS) {
    await filterBar(page)
      .getByRole("button", { name: `${name} ${count}` })
      .click();
    const list = page.getByRole("region", { name: `Alerts: ${name}` });
    for (const text of listed) await expect(list.getByText(text)).toBeVisible();
    for (const text of absent) await expect(list.getByText(text)).toHaveCount(0);
    await shot(page, slug(name), testInfo.project.name);
  }
});

test("the chosen filter survives a reload", async ({ page }) => {
  await page.goto("/alerts-pane");
  await filterBar(page).getByRole("button", { name: "Failures 4" }).click();
  await page.reload();
  await expect(filterBar(page).getByRole("button", { name: "Failures 4" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("an empty filter names its kind, and loading or failed reads never look empty", async ({
  page,
}, testInfo) => {
  await page.goto("/alerts-pane?state=empty");
  await expect(page.getByRole("button", { name: "Alerts", exact: true })).toBeVisible();
  for (const [name, text] of EMPTY) {
    await filterBar(page)
      .getByRole("button", { name: `${name} 0` })
      .click();
    await expect(page.getByText(text, { exact: true })).toBeVisible();
    await shot(page, `empty-${slug(name)}`, testInfo.project.name);
  }
  for (const state of ["loading", "failed"]) {
    await page.goto(`/alerts-pane?state=${state}`);
    for (const [name, text] of EMPTY) {
      await filterBar(page)
        .getByRole("button", { name: `${name} 0` })
        .click();
      await expect(page.getByText(text, { exact: true })).toHaveCount(0);
      await expect(
        state === "loading"
          ? page.getByRole("status", { name: "Loading alerts" })
          : page.getByRole("alert"),
      ).toBeVisible();
    }
    await filterBar(page).getByRole("button", { name: "Needs you 0" }).click();
    await shot(page, state, testInfo.project.name);
  }
});

test("a machine that went away keeps its rows, marked, and an opened question still counts", async ({
  page,
}, testInfo) => {
  await page.goto("/alerts-pane?state=unavailable");
  await expect(page.getByText("Machine unavailable")).toHaveCount(3);
  await expect(page.getByRole("note")).toContainText("Mac mini is unavailable");
  await shot(page, "unavailable", testInfo.project.name);
  await page.goto("/alerts-pane?read");
  // Two questions and a failure were opened: only the failure is dealt with.
  await expect(page.getByRole("button", { name: "Alerts, 8 need you" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Earlier" }).getByRole("button")).toHaveCount(1);
  await shot(page, "opened", testInfo.project.name);
});

test("a machine that listed only some environments is named and never reads as all clear", async ({
  page,
}, testInfo) => {
  await page.goto("/alerts-pane?state=partial");
  await expect(page.getByText(/Mac mini has more environments/)).toBeVisible();
  await expect(page.getByText("Nothing needs you", { exact: true })).toHaveCount(0);
  await shot(page, "partial", testInfo.project.name);
});

test("an open question cannot be cleared from the list, a failure can", async ({ page }) => {
  await page.goto("/alerts-pane");
  await page.getByText("Credential request").click({ button: "right" });
  await expect(page.getByText("Credential request")).toBeVisible();
  await page.getByText("webapp · flaky-ci").click({ button: "right" });
  await expect(page.getByText("webapp · flaky-ci")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Alerts, 8 need you" })).toBeVisible();
});

test("the filters stay whole and reachable in the narrowest panel", async ({ page }, testInfo) => {
  await page.goto("/alerts-pane?width=240");
  const panel = (await page.getByTestId("alerts-panel").boundingBox())!;
  for (const [name, count] of FILTERS) {
    const button = filterBar(page).getByRole("button", { name: `${name} ${count}` });
    const box = (await button.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(panel.x);
    expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width);
    // Nothing is cut off, the count least of all.
    expect(
      await button
        .locator("span")
        .first()
        .evaluate((span) => span.scrollWidth - span.clientWidth),
    ).toBeLessThanOrEqual(0);
  }
  await filterBar(page).getByRole("button", { name: "Needs you 9" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(filterBar(page).getByRole("button", { name: "Questions 3" })).toBeFocused();
  await shot(page, "narrow", testInfo.project.name);
});
