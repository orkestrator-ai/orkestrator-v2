import { expect, test, type Locator, type Page } from "@playwright/test";
import path from "node:path";

const block = (page: Page) => page.locator('[data-rich-block="test-list"]');
const line = (page: Page) => block(page).getByRole("button", { name: /test list/i });

// The app ships one theme, the dark one (tests/unit/dark-mode-theme.test.ts). A
// light palette in the same tokens shows that every colour here follows them.
const LIGHT_TOKENS = `:root {
  color-scheme: light;
  --color-background: #ffffff !important;
  --color-foreground: #14161b !important;
  --color-muted: #eef0f4 !important;
  --color-muted-foreground: #5b606b !important;
  --color-border: #d5d8df !important;
}`;

async function screenshot(page: Page, name: string) {
  await page.screenshot({
    path: path.resolve(
      "output/visual-previews",
      `test-list-${name}-${test.info().project.name}.png`,
    ),
  });
}

const rgb = (hex: string) =>
  `rgb(${[1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)).join(", ")})`;

/** Where `target` is once the layout has settled. */
async function settledTop(page: Page, target: Locator) {
  const top = async () => (await target.boundingBox())!.y;
  let last = await top();
  await expect(async () => {
    const before = last;
    await page.waitForTimeout(250);
    last = await top();
    expect(last).toBe(before);
  }).toPass();
  return last;
}

/** Nothing of the block reaches past the transcript or scrolls it sideways. */
async function expectNoOverflow(page: Page) {
  const overflow = await block(page).evaluate((element) => {
    const scroller = element.closest<HTMLElement>("[data-transcript-scroller]")!;
    const right = scroller.getBoundingClientRect().right;
    return {
      sideways: scroller.scrollWidth - scroller.clientWidth,
      past: Math.max(
        ...[element, ...element.querySelectorAll("*")].map(
          (child) => child.getBoundingClientRect().right - right,
        ),
      ),
    };
  });
  expect(overflow.sideways).toBeLessThanOrEqual(0);
  expect(overflow.past).toBeLessThanOrEqual(0);
}

for (const theme of ["dark", "light"] as const) {
  test(`the list opens and closes by keyboard without overflow (${theme})`, async ({ page }) => {
    await page.goto("/test-list-block");
    await expect(line(page)).toHaveText("Test list handed over: 3 tests, 2 checks");
    if (theme === "light") await page.addStyleTag({ content: LIGHT_TOKENS });
    await expect(line(page)).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByText('"tests"')).toBeHidden();
    await expectNoOverflow(page);
    await screenshot(page, `closed-${theme}`);

    await line(page).focus();
    await page.keyboard.press("Enter");
    await expect(line(page)).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("Covers rounding for each currency.")).toBeVisible();
    await expect(page.getByRole("list", { name: "Not covered" })).toContainText("printed receipt");
    const [entry, note] = theme === "light" ? ["#14161b", "#5b606b"] : ["#e7e9ee", "#8d929e"];
    await expect(block(page).getByText("bun run lint")).toHaveCSS("color", rgb(entry));
    await expect(block(page).getByText("Drives the changed screen.")).toHaveCSS("color", rgb(note));
    await expectNoOverflow(page);
    await screenshot(page, `open-${theme}`);

    await page.keyboard.press("Space");
    await expect(line(page)).toHaveAttribute("aria-expanded", "false");
  });
}

test("an empty list gives its reason and an unreadable one opens its text", async ({ page }) => {
  await page.goto("/test-list-block?state=empty");
  await expect(line(page)).toContainText("no tests needed");
  await expect(line(page)).toContainText("Only a comment in the checkout screen changed.");
  await expectNoOverflow(page);
  await screenshot(page, "empty");

  await page.goto("/test-list-block?state=unreadable");
  await expect(line(page)).toHaveText("The test list could not be read");
  await line(page).click();
  await expect(block(page).locator("pre")).toContainText('{"tests"');
  await expectNoOverflow(page);
  await screenshot(page, "unreadable");
});

test("a reply being written waits, and finishing it keeps the line in place", async ({ page }) => {
  await page.goto("/test-list-block?state=writing");
  const waiting = block(page).getByRole("status");
  await expect(waiting).toHaveText("Writing the test list…");
  await expect(page.getByText('"tests"')).toBeHidden();
  await screenshot(page, "writing");
  const before = (await block(page).boundingBox())!;
  await page.getByRole("button", { name: "Finish the reply" }).click();
  await expect(line(page)).toHaveText("Test list handed over: 3 tests, 2 checks");
  const after = (await block(page).boundingBox())!;
  expect(after.height).toBeCloseTo(before.height, 0);
});

test("finishing a reply leaves a reader who scrolled back where they are", async ({ page }) => {
  await page.goto("/test-list-block?state=writing&rows=30");
  const scroller = page.locator('[data-transcript-scroller="true"]');
  const waiting = page.getByText("Writing the test list…");
  await expect(waiting).toBeVisible();
  const fromEnd = () =>
    scroller.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);
  await settledTop(page, waiting);
  // Scroll back only a little, so the row that changes is still mounted below.
  await scroller.hover();
  await expect(async () => {
    await page.mouse.wheel(0, -100);
    expect(await fromEnd()).toBeGreaterThan(100);
  }).toPass();
  const earlier = page.getByText("earlier reply 28:");
  await expect(earlier).toBeInViewport();
  const start = await settledTop(page, earlier);
  await expect(waiting).toBeAttached();

  await page.getByRole("button", { name: "Finish the reply" }).click();
  await expect(line(page)).toHaveText("Test list handed over: 3 tests, 2 checks");
  expect(Math.abs((await settledTop(page, earlier)) - start)).toBeLessThanOrEqual(1);
  expect(await fromEnd()).toBeGreaterThan(50);
});

test("a command keeps its line breaks and repeated spaces", async ({ page }) => {
  await page.goto("/test-list-block");
  await line(page).click();
  const command = block(page).getByText("bun run test:browser");
  await expect(command).toBeVisible();
  expect(await command.evaluate((element) => (element as HTMLElement).innerText)).toBe(
    'bun run test:browser -- checkout \\\n  --grep "total  with tax"',
  );
  await expectNoOverflow(page);
});

test("opening and closing leaves the text above the list where it is", async ({ page }) => {
  await page.goto("/test-list-block?rows=30");
  const scroller = page.locator('[data-transcript-scroller="true"]');
  await expect(scroller).toBeVisible();
  // Read back up to the list as a person does, then let the list settle.
  await scroller.hover();
  await expect(async () => {
    await page.mouse.wheel(0, -200);
    await expect(line(page)).toBeInViewport({ timeout: 200 });
  }).toPass();
  const above = page.getByText("I corrected both findings");
  const start = await settledTop(page, above);
  // The browser rounds a scroll position to a device pixel, so up to one is rest.
  const moved = async () => Math.abs((await above.boundingBox())!.y - start);
  await line(page).click();
  await expect(line(page)).toHaveAttribute("aria-expanded", "true");
  await expect.poll(moved).toBeLessThanOrEqual(1);
  await line(page).click();
  await expect(line(page)).toHaveAttribute("aria-expanded", "false");
  await expect.poll(moved).toBeLessThanOrEqual(1);
});

test("find reaches a file name inside the closed list", async ({ page }) => {
  await page.goto("/test-list-block?rows=30");
  await expect(page.locator('[data-transcript-scroller="true"]')).toBeVisible();
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("cart-rounding.test.ts");
  await expect(line(page)).toHaveAttribute("aria-expanded", "true");
  await expect(block(page).getByText("cart-rounding.test.ts")).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(line(page)).toHaveAttribute("aria-expanded", "false");
});
