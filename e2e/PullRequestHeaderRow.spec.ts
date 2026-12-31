import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

/**
 * The first row of the pull request header in a real browser
 * (`e2e/fixture/PullRequestEnvironmentsFixture.tsx`): the number, its link
 * icon, the state badge and the actions never cover one another. Screenshots
 * land in `output/visual-previews/`.
 */
const LONG_NUMBER = 1234567;
const STATES = { open: "Open", draft: "Draft", merged: "Merged", closed: "Closed" };
/** The parts in every row here, and those an open pull request adds. */
const ALWAYS = ["number", "icon", "badge", "menu", "expand"];
const OPEN = [...ALWAYS, "merge"];

async function preview(page: Page, testInfo: TestInfo, name: string) {
  const dir = path.resolve("output/visual-previews");
  await mkdir(dir, { recursive: true });
  const { name: project, use } = testInfo.project;
  await page.screenshot({
    path: path.join(dir, `pull-request-header-row-${name}-${project}-${use.browserName}.png`),
    clip: { x: 0, y: 0, width: page.viewportSize()!.width, height: 200 },
  });
}

const link = (page: Page) => page.getByTitle("Open on GitHub", { exact: true });

const repositoryName = (page: Page) =>
  link(page).getByText("acme/widget-dashboard", { exact: true });

/** Everything in the row that must stay whole. The repository name may be cut. */
function parts(page: Page, number: number): Record<string, Locator> {
  return {
    number: link(page).getByText(`#${number}`, { exact: true }),
    icon: link(page).locator("svg"),
    badge: page.getByTestId("pull-request-state-badge"),
    merge: page.getByTestId("pull-request-merge"),
    spinner: page.getByLabel("Refreshing"),
    menu: page.getByRole("button", { name: "More actions" }),
    expand: page.getByRole("button", { name: "Open in main area" }),
  };
}

async function open(page: Page, width: number, number: number, query = "") {
  await page.setViewportSize({ width, height: 720 });
  await page.goto(`/pull-request-environments?case=none&expand&number=${number}${query}`);
  await expect(page.getByText("feat: add usage history tab")).toBeVisible();
  // A turning icon's box grows and shrinks with its angle.
  await page.addStyleTag({ content: ".animate-spin { animation: none !important; }" });
}

/**
 * The box of each part in `shown`, after checking that exactly those are on
 * show and that all are whole and apart.
 */
async function expectApart(page: Page, width: number, number: number, shown: string[]) {
  const boxes: { name: string; x: number; y: number; width: number; height: number }[] = [];
  for (const [name, part] of Object.entries(parts(page, number))) {
    await expect(part, name).toHaveCount(shown.includes(name) ? 1 : 0);
    if (!shown.includes(name)) continue;
    const box = (await part.boundingBox())!;
    expect(box.width, name).toBeGreaterThan(0);
    // Inside the header's own padding, so nothing is cut or scrolled away.
    expect(box.x, name).toBeGreaterThanOrEqual(16 - 0.5);
    expect(box.x + box.width, name).toBeLessThanOrEqual(width - 16 + 0.5);
    for (const other of boxes) {
      const apart =
        box.x >= other.x + other.width ||
        other.x >= box.x + box.width ||
        box.y >= other.y + other.height ||
        other.y >= box.y + box.height;
      expect(apart, `${name} overlaps ${other.name}`).toBe(true);
    }
    boxes.push({ name, ...box });
  }
  return Object.fromEntries(boxes.map((box) => [box.name, box]));
}

for (const [state, label] of Object.entries(STATES)) {
  test(`at 260px a long number, its icon and ${label} are whole and apart`, async ({
    page,
  }, testInfo) => {
    await open(page, 260, LONG_NUMBER, `&state=${state}`);
    await expect(page.getByTestId("pull-request-state-badge")).toHaveText(label);
    // A draft is an open pull request too, so it keeps its Merge button.
    const mergeable = state === "open" || state === "draft";
    await expectApart(page, 260, LONG_NUMBER, mergeable ? OPEN : ALWAYS);
    await preview(page, testInfo, `260-${state}`);
  });
}

test("no width between the narrowest panel and a wide one makes them overlap", async ({ page }) => {
  for (const refreshing of [false, true]) {
    await open(page, 240, LONG_NUMBER, refreshing ? "&refreshing" : "");
    const shown = refreshing ? [...OPEN, "spinner"] : OPEN;
    for (let width = 240; width <= 440; width += 5) {
      await page.setViewportSize({ width, height: 720 });
      await expectApart(page, width, LONG_NUMBER, shown);
    }
  }
});

test("a refresh does not move the actions to another line", async ({ page }) => {
  const menuTops = async (query: string) => {
    await open(page, 280, LONG_NUMBER, query);
    const tops: number[] = [];
    for (let width = 280; width <= 440; width += 5) {
      await page.setViewportSize({ width, height: 720 });
      tops.push((await parts(page, LONG_NUMBER).menu!.boundingBox())!.y);
    }
    return tops;
  };
  const idle = await menuTops("");
  expect(new Set(idle).size).toBe(2);
  expect(await menuTops("&refreshing")).toEqual(idle);
});

for (const width of [390, 900]) {
  test(`at ${width}px the row stays on one line`, async ({ page }, testInfo) => {
    await open(page, width, 3116);
    const boxes = await expectApart(page, width, 3116, OPEN);
    const middle = (name: string) => boxes[name]!.y + boxes[name]!.height / 2;
    for (const name of Object.keys(boxes)) {
      expect(Math.abs(middle(name) - middle("menu")), name).toBeLessThanOrEqual(1);
    }
    // The badge follows the link by the row's gap; the actions end the row.
    expect(boxes.badge!.x - (boxes.icon!.x + boxes.icon!.width)).toBeCloseTo(8, 0);
    expect(boxes.expand!.x + boxes.expand!.width).toBeCloseTo(width - 16, 0);
    // The name is whole where there is room, and cut but still readable at 390px.
    const name = await repositoryName(page).evaluate((element) => ({
      shown: element.clientWidth,
      whole: element.scrollWidth,
    }));
    expect(name.shown).toBeGreaterThan(30);
    if (width === 900) expect(name.whole).toBeLessThanOrEqual(name.shown + 1);
    await preview(page, testInfo, String(width));
  });
}

test("at 260px the link icon opens the pull request by tap and by keyboard", async ({
  page,
}, testInfo) => {
  await open(page, 260, LONG_NUMBER);
  await page.evaluate(() => {
    const opened: string[] = [];
    const shell = { openExternal: async (url: string) => void opened.push(url) };
    const bridge = (window as { orkestrator?: object }).orkestrator;
    Object.assign(window, { opened, orkestrator: { ...bridge, shell } });
  });
  const opened = () => page.evaluate(() => (window as unknown as { opened: string[] }).opened);
  const url = `https://github.com/acme/widget-dashboard/pull/${LONG_NUMBER}`;

  // By position, so that anything covering the icon would take the press.
  const icon = (await link(page).locator("svg").boundingBox())!;
  const at = [icon.x + icon.width / 2, icon.y + icon.height / 2] as const;
  if (testInfo.project.use.hasTouch) await page.touchscreen.tap(...at);
  else await page.mouse.click(...at);
  await expect.poll(opened).toEqual([url]);

  await link(page).evaluate((element) => {
    // Start just before the link, then let Tab find it.
    const start = document.createElement("span");
    start.tabIndex = -1;
    element.closest("header")!.before(start);
    start.focus();
  });
  await page.keyboard.press("Tab");
  await expect(link(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(opened).toEqual([url, url]);
});
