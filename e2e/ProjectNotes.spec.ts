import { expect, test, type Locator, type Page } from "@playwright/test";
import path from "node:path";
import { WARNING_TEXT_COLOR, renderedContrast } from "./rendered-contrast";

/**
 * The project's Notes tab: line length, scrolling and wrapping, which need real
 * layout, and the ways of saving, discarding and finding text that depend on it.
 */

/** `PROJECT_NOTES_SCREENSHOT_DIR` saves the History dialog for review. */
const screenshotDir = process.env.PROJECT_NOTES_SCREENSHOT_DIR;

const LAST_LINE = "This is the last line of the notes.";

const reader = (page: Page) => page.getByRole("region", { name: "Project notes" });
const editor = (page: Page) => page.getByRole("textbox", { name: "Project notes" });
const saveButton = (page: Page) => page.getByRole("button", { name: "Save", exact: true });
/** What moves to the start and the end of the text in Edit: a Mac's Control+Home and Control+End do not. */
const [TEXT_START, TEXT_END] =
  process.platform === "darwin"
    ? ["Meta+ArrowUp", "Meta+ArrowDown"]
    : ["Control+Home", "Control+End"];
/** The same for Read, which scrolls: a Mac laptop has no Home and End keys, so its keys count too. */
const READ_KEYS =
  process.platform === "darwin"
    ? [
        ["Home", "End"],
        ["Meta+ArrowUp", "Meta+ArrowDown"],
      ]
    : [["Home", "End"]];
const mode = (page: Page, name: "Read" | "Edit") => page.getByRole("button", { name, exact: true });

async function open(page: Page, query = "") {
  await page.goto(`/project-notes${query}`);
  await expect(mode(page, "Edit")).toBeEnabled();
}

const scrolledToEnd = (area: Locator) =>
  area.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);

/**
 * The cursor sits at the start or the end of the text with nothing selected, so
 * typing goes there: scrolling alone does not show where the cursor is.
 */
async function expectCursorAt(page: Page, end: "start" | "end") {
  await expect
    .poll(() =>
      editor(page).evaluate((element: HTMLTextAreaElement, where) => {
        const place = where === "start" ? 0 : element.value.length;
        return [element.selectionStart - place, element.selectionEnd - place];
      }, end),
    )
    .toEqual([0, 0]);
}

/** Nothing on the page is wider than its place, so nothing scrolls sideways. */
async function expectNoSidewaysScroll(page: Page, area: Locator) {
  expect(await area.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThan(
    1,
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBe(0);
}

/** Characters on the fullest line of the first paragraph as it is laid out. */
function longestLine(area: Locator): Promise<number> {
  return area.locator("p", { hasText: "These notes say how we work" }).evaluate((paragraph) => {
    const text = paragraph.firstChild as Text;
    const range = document.createRange();
    const lines = new Map<number, number>();
    for (let index = 0; index < text.length; index++) {
      range.setStart(text, index);
      range.setEnd(text, index + 1);
      const top = Math.round(range.getBoundingClientRect().top);
      lines.set(top, (lines.get(top) ?? 0) + 1);
    }
    return Math.max(...lines.values());
  });
}

test.describe("on a very wide window", () => {
  test.use({ viewport: { width: 2560, height: 1200 }, hasTouch: false });
  test.beforeEach(({ page: _page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium", "this asserts the wide layout");
  });

  test("both views keep a comfortable line length", async ({ page }) => {
    await open(page);
    const line = await longestLine(reader(page));
    expect(line).toBeGreaterThanOrEqual(75);
    expect(line).toBeLessThanOrEqual(95);
    await expectNoSidewaysScroll(page, reader(page));

    await mode(page, "Edit").click();
    const characters = await editor(page).evaluate((element) => {
      const style = getComputedStyle(element);
      const context = document.createElement("canvas").getContext("2d")!;
      context.font = `${style.fontSize} ${style.fontFamily}`;
      const width =
        element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return width / context.measureText("0").width;
    });
    expect(characters).toBeGreaterThanOrEqual(80);
    expect(characters).toBeLessThanOrEqual(90);
    await expectNoSidewaysScroll(page, editor(page));
  });

  test("the pane itself scrolls, so the wheel works beside the column", async ({ page }) => {
    await open(page, "?notes=long");
    for (const view of ["Read", "Edit"] as const) {
      await mode(page, view).click();
      const area = view === "Read" ? reader(page) : editor(page);
      const box = (await area.boundingBox())!;
      expect(box.x).toBe(0);
      expect(box.width).toBe(2560);
      await page.mouse.move(60, box.y + 300);
      await page.mouse.wheel(0, 100_000);
      await expect.poll(() => scrolledToEnd(area)).toBeLessThanOrEqual(1);
      await expect(saveButton(page)).toBeInViewport();
    }
  });

  test("a heading in the contents scrolls the notes to it", async ({ page }) => {
    await open(page, "?notes=long");
    const contents = page.getByRole("navigation", { name: "Contents" });
    await contents.getByRole("button", { name: "Rule 40", exact: true }).click();
    const heading = reader(page).getByRole("heading", { name: "Rule 40", exact: true });
    await expect(heading).toBeFocused();
    const top = (await heading.boundingBox())!.y - (await reader(page).boundingBox())!.y;
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top).toBeLessThan(40);
    // The list stays beside the text and never outgrows the pane.
    const list = (await contents.boundingBox())!;
    const pane = (await reader(page).boundingBox())!;
    expect(list.y).toBeGreaterThanOrEqual(pane.y);
    expect(list.y + list.height).toBeLessThanOrEqual(pane.y + pane.height);
    await expect(saveButton(page)).toBeInViewport();
  });
});

for (const view of ["Read", "Edit"] as const) {
  test(`the keyboard reaches the last line in ${view}`, async ({ page }) => {
    await open(page, "?notes=long");
    await mode(page, view).click();
    const area = view === "Read" ? reader(page) : editor(page);
    await area.focus();
    for (const [toStart, toEnd] of view === "Read" ? READ_KEYS : [[TEXT_START, TEXT_END]]) {
      await page.keyboard.press(toEnd!);
      // The cursor on the last line leaves the editor's bottom padding (24px) and half a line gap below it.
      await expect.poll(() => scrolledToEnd(area)).toBeLessThanOrEqual(view === "Read" ? 1 : 30);
      if (view === "Read") await expect(area.getByText(LAST_LINE)).toBeInViewport();
      else await expectCursorAt(page, "end");
      await expect(saveButton(page)).toBeInViewport();
      await expectNoSidewaysScroll(page, area);
      await page.keyboard.press(toStart!);
      // Likewise the editor's top padding above the first line.
      await expect
        .poll(() => area.evaluate((element) => element.scrollTop))
        .toBeLessThanOrEqual(view === "Read" ? 1 : 30);
      if (view === "Edit") await expectCursorAt(page, "start");
    }
  });
}

test("notes too long for one Markdown pass are shown whole", async ({ page }) => {
  await open(page, "?notes=over");
  const last = reader(page).getByText(LAST_LINE);
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await expect(reader(page).getByRole("heading", { name: "Rule 240", exact: true })).toBeVisible();
  await expect(reader(page).getByText(/characters omitted/)).toHaveCount(0);
  await expect(page.getByTestId("project-notes-length")).toContainText("KB too long");
});

test("a part too long to format wraps like the rest", async ({ page }) => {
  await open(page, "?notes=block");
  await expect(reader(page).getByText(/This part is too long to format/)).toBeVisible();
  const part = reader(page).locator("pre").last();
  await part.scrollIntoViewIfNeeded();
  await expect(part).toContainText("Settings live in packages/checkout/");
  expect(await part.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThan(
    1,
  );
  await expectNoSidewaysScroll(page, reader(page));
  await expect(reader(page).getByText(LAST_LINE)).toBeVisible();
});

test("opening the tab loads nothing from the network", async ({ page, baseURL }) => {
  const elsewhere: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (/^https?:/.test(url) && !url.startsWith(baseURL!)) elsewhere.push(url);
  });
  await open(page);
  await expect(reader(page).getByText("[Image: The checkout flow]")).toBeVisible();
  await expect(reader(page).locator("img")).toHaveCount(0);
  expect(elsewhere).toEqual([]);
});

test("the save shortcut saves, and an edit leaves the text it was made in", async ({ page }) => {
  await open(page, "?save-ms=700");
  await expect(page.getByTestId("project-notes-last-saved")).toContainText(
    /Last saved by you on Workshop, /,
  );
  await mode(page, "Edit").click();
  const before = await editor(page).inputValue();
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  // The cursor starts at the top, where the page is.
  await page.keyboard.type("Hello. ");
  await expect(editor(page)).toHaveValue(`Hello. ${before}`);
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByText("Saving…")).toBeVisible();
  await expect(page.getByTestId("project-notes-last-saved")).toContainText("by you on Workshop");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(editor(page)).toBeFocused();
  await expect(saveButton(page)).toBeDisabled();
});

test("a draft comes back after a reload and can be discarded", async ({ page }) => {
  await open(page);
  await mode(page, "Edit").click();
  await editor(page).fill("Only a draft");
  await mode(page, "Read").click();
  await expect(reader(page).getByText(/your unsaved draft/)).toBeVisible();
  await mode(page, "Edit").click();
  await page.waitForFunction(() =>
    sessionStorage.getItem("project-notes-fixture")!.includes("Only a draft"),
  );
  await page.reload();
  await expect(editor(page)).toHaveValue("Only a draft");
  await expect(page.getByText("Unsaved changes")).toBeVisible();

  await page.getByRole("button", { name: "Discard changes" }).click();
  await page.getByRole("button", { name: "Keep my changes" }).click();
  await expect(editor(page)).toHaveValue("Only a draft");
  await page.getByRole("button", { name: "Discard changes" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard changes" }).click();
  await expect(editor(page)).toHaveValue(/^# Acme Storefront/);
  await expect(editor(page)).toBeFocused();
  await expect(page.getByRole("button", { name: "Discard changes" })).toHaveCount(0);
});

test("an empty page takes the typing at once", async ({ page }) => {
  await open(page, "?notes=empty");
  await expect(editor(page)).toBeFocused();
  const hint = page.getByText(/Notes are good for what every agent should know/);
  await expect(hint).toBeVisible();
  const top = (await editor(page).boundingBox())!.y;
  await page.keyboard.type("First note");
  await expect(editor(page)).toHaveValue("First note");
  await expect(hint).toHaveCount(0);
  expect((await editor(page).boundingBox())!.y).toBe(top);
});

test("every warning at once leaves the notes in view and its choices usable", async ({ page }) => {
  await page.goto("/project-notes?notes=over&undecided=2&conflict&fail-load");
  await expect(page.getByRole("alert")).toContainText("The machine did not answer");
  await expect(editor(page)).toHaveCount(0);
  await page.evaluate(() => {
    const key = "project-notes-fixture";
    const state = JSON.parse(sessionStorage.getItem(key)!) as object;
    sessionStorage.setItem(key, JSON.stringify({ ...state, refusing: false }));
  });
  await page.getByRole("button", { name: "Retry" }).click();
  await mode(page, "Edit").click();
  await editor(page).press(TEXT_START);
  await page.keyboard.type("Mine. ");
  await saveButton(page).click();
  await expect(page.getByText(/Review saved revision 5/)).toBeVisible();
  await page.getByRole("button", { name: "Learn more" }).click();
  const box = (await editor(page).boundingBox())!;
  const pane = (await page.getByRole("tabpanel").boundingBox())!;
  expect(box.height).toBeGreaterThan(pane.height * 0.35);
  await expect(page.getByRole("button", { name: "Compare" })).toHaveCount(1);
  await page.getByRole("button", { name: "Keep my draft" }).click();
  await saveButton(page).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(editor(page)).toHaveValue(/^Mine\. /);
});

test("every control is reachable at this size, and a phone gets touch targets", async ({
  page,
}, testInfo) => {
  await open(page);
  await mode(page, "Edit").click();
  await editor(page).press(TEXT_START);
  await page.keyboard.type("x");
  for (const name of ["Read", "Edit", "History", "Discard changes", "Save"]) {
    const button = page.getByRole("button", { name, exact: true });
    await expect(button).toBeInViewport({ ratio: 1 });
    if (testInfo.project.name === "mobile-chromium") {
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    }
  }
  if (testInfo.project.name === "mobile-chromium") {
    await mode(page, "Read").click();
    await expect(page.getByRole("navigation", { name: "Contents" })).toHaveCount(0);
    await expectNoSidewaysScroll(page, reader(page));
  }
});

test("an earlier version wraps in History", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "History" }).click();
  const text = page.getByLabel("Notes text");
  await expect(text).toContainText("An earlier version");
  await expectNoSidewaysScroll(page, text);
});

test("a version that was set aside is marked in the warning colour", async ({ page }, testInfo) => {
  await open(page, "?undecided=1");
  await page.getByRole("button", { name: "Compare" }).click();
  await expect(page.getByLabel("Notes text")).toContainText("An earlier version");
  const mark = page.getByRole("dialog", { name: "Notes history" }).getByText("Set aside: choose");
  await expect(mark).toBeVisible();
  if (screenshotDir) {
    const viewport = testInfo.project.name.split("-")[0];
    await page.screenshot({ path: path.join(screenshotDir, `notes-set-aside-${viewport}.png`) });
  }
  await expect(mark).toHaveCSS("color", WARNING_TEXT_COLOR);
  const entry = page.getByRole("button", { name: /Set aside: choose/ });
  // The dialog opens on this version, so its entry is the selected one; then the other state.
  await expect(entry).toHaveAttribute("aria-pressed", "true");
  expect(await renderedContrast(entry, mark)).toBeGreaterThanOrEqual(4.5);
  await page.getByRole("button", { name: /^Current notes/ }).click();
  await expect(entry).toHaveAttribute("aria-pressed", "false");
  expect(await renderedContrast(entry, mark)).toBeGreaterThanOrEqual(4.5);
});
