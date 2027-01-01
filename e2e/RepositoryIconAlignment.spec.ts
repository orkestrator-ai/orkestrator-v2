import { expect, test, type Locator, type Page } from "@playwright/test";

// The repository list's headings (design EL01) in `/sidebar-drag?alignment`:
// acme/source (this machine's p with a project image, p2 with a long name, and
// Remote's copy), acme/target (no image), and solo, a project with no
// repository and an image of its own. Remote's name is long too.
const URL = "/sidebar-drag?groups=1&merged=1&alignment=1";

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error("Expected a visible element");
  return bounds;
}

const heading = (page: Page, label: string) =>
  page.getByRole("button", { name: new RegExp(`^Open ${label} on `) });

async function open(page: Page) {
  await page.goto(URL);
  await expect(heading(page, "acme/source")).toBeVisible();
  await expect(heading(page, "solo")).toBeVisible();
}

test("every heading's icon leads it in one column", async ({ page }) => {
  await open(page);
  // A project image shows in its repository's heading, from this machine.
  await expect(
    heading(page, "acme/source").getByTestId("command-node-home-icon").getByTestId("project-icon"),
  ).toBeVisible();
  // With none, the heading shows the home.
  await expect(
    heading(page, "acme/target").getByTestId("command-node-home-icon").getByTestId("project-icon"),
  ).toHaveCount(0);
  // The sidebar edge stays fixed when padding moves between heading elements.
  const sidebar = await box(page.locator("main"));
  const lefts: number[] = [];
  for (const label of ["acme/source", "acme/target", "solo"]) {
    const button = heading(page, label);
    const icon = await box(button.getByTestId("command-node-home-icon"));
    expect(icon.x - sidebar.x, label).toBe(21);
    lefts.push(icon.x);
    // The icon spans the heading's two lines, centred on them.
    const lines = await box(button.locator("span.flex-col"));
    expect(Math.abs(icon.y + icon.height / 2 - (lines.y + lines.height / 2))).toBeLessThanOrEqual(
      1,
    );
  }
  expect(new Set(lefts).size).toBe(1);
});

test("a project with no repository is a heading of its own with its image", async ({ page }) => {
  await open(page);
  const solo = heading(page, "solo");
  await expect(solo).toHaveAccessibleName("Open solo on Self");
  await expect(solo.getByTestId("project-icon")).toBeVisible();
  await expect(solo).toContainText("1 machine · 0/3 environments");
  await expect(
    page.locator("[data-project-folder]").filter({ has: solo }).getByText("solo-env-1"),
  ).toBeVisible();
});

test("headings and rows fit the minimum sidebar width", async ({ page }) => {
  await open(page);
  await page.addStyleTag({ content: "main { width: 280px; max-width: 280px; }" });
  const main = await box(page.locator("main"));
  // Headings, rows, grips, menus and + buttons: every control stays in the column.
  const controls = page.locator("[data-project-folder]").getByRole("button");
  expect(await controls.count()).toBeGreaterThan(20);
  for (const control of await controls.all()) {
    if (!(await control.isVisible())) continue;
    const bounds = await box(control);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(main.x + main.width + 0.5);
  }
  const pageFits = await page.evaluate(
    () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
  );
  expect(pageFits).toBe(true);
});

async function colorToken(locator: Locator, token: string) {
  return locator.evaluate((element, token) => {
    const probe = document.createElement("span");
    probe.style.backgroundColor = `var(${token})`;
    element.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  }, token);
}

test("the repository coordinator ring animates around the tile without clipping or moving it", async ({
  page,
  hasTouch,
}) => {
  await page.goto(`${URL}&coordinator-activity`);
  await page.addStyleTag({ content: "main { max-width: 280px; }" });
  const button = heading(page, "acme/source");
  const row = button.locator("xpath=ancestor::div[1]");
  const tile = button.getByTestId("command-node-home-icon");
  const backing = tile.locator("..");
  const ring = button.getByTestId("coordinator-activity-ring");
  const text = button.locator("span.flex-col");
  const activity = page.getByRole("combobox", { name: "Fixture coordinator activity" });

  await expect(tile).toBeVisible();
  await expect(ring).toBeHidden();
  await expect(backing).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const tileBefore = await box(tile);
  const textBefore = await box(text);

  await activity.selectOption("working");
  await expect(button).toHaveAccessibleName(/Coordinator working/);
  await expect(button).toHaveAttribute("title", /Coordinator working/);
  await expect(ring).toBeVisible();
  await expect
    .poll(() =>
      ring.evaluate((element) => {
        const gradient = getComputedStyle(element, "::before");
        return (
          gradient.backgroundImage.startsWith("conic-gradient(") &&
          element
            .getAnimations({ subtree: true })
            .some(
              (animation) =>
                animation instanceof CSSAnimation &&
                animation.animationName === "environment-working-turn" &&
                animation.playState === "running",
            )
        );
      }),
    )
    .toBe(true);
  expect(await box(tile)).toEqual(tileBefore);
  expect(await box(text)).toEqual(textBefore);
  expect(await box(ring)).toEqual({
    x: tileBefore.x - 3,
    y: tileBefore.y - 3,
    width: tileBefore.width + 6,
    height: tileBefore.height + 6,
  });
  // The ring's box alone cannot tell us whether an ancestor clips it.
  expect(
    await ring.evaluate(
      (element) =>
        new Promise<number>((resolve) => {
          const observer = new IntersectionObserver(([entry]) => {
            observer.disconnect();
            resolve(entry!.intersectionRatio);
          });
          observer.observe(element);
        }),
    ),
  ).toBe(1);

  const sidebarColor = await colorToken(backing, "--color-sidebar");
  await expect(backing).toHaveCSS("background-color", sidebarColor);
  if (!hasTouch) {
    await button.hover();
    await expect(row).toHaveCSS("background-color", await colorToken(row, "--color-hover"));
    await expect(backing).toHaveCSS("background-color", sidebarColor);
  }
  await button.click();
  await expect(button).toHaveAttribute("aria-current", "page");
  await expect(row).toHaveCSS("background-image", /linear-gradient/);
  await expect(backing).toHaveCSS("background-color", sidebarColor);

  await activity.selectOption("waiting");
  await expect(button).toHaveAccessibleName(/Coordinator waiting for you/);
  await expect(ring).toHaveCSS("animation-name", "pulse");
  await expect(backing).toHaveCSS("background-color", sidebarColor);

  await activity.selectOption("idle");
  await expect(button).toHaveAccessibleName("Open acme/source on Self");
  await expect(ring).toBeHidden();
  await expect(backing).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});

test("the Orkestrator row leads the headings' icon column and shows the totals", async ({
  page,
}, testInfo) => {
  await open(page);
  const orkestrator = page.getByRole("button", { name: "Orkestrator", exact: true });
  const totals = "2 machines, 0 of 16 environments active";
  await expect(orkestrator).toContainText("2 machines · 0/16 environments");
  await expect(orkestrator).toHaveAttribute("aria-description", totals);
  await page.screenshot({
    path: `output/visual-previews/orkestrator-row-counts-${testInfo.project.name}.png`,
  });
  // Its icon is the headings' 32 px icon, in the same column.
  const icon = await box(orkestrator.locator("img").locator(".."));
  const headingIcon = await box(heading(page, "acme/source").getByTestId("command-node-home-icon"));
  expect(icon.width).toBe(32);
  expect(icon.height).toBe(32);
  expect(icon.width).toBe(headingIcon.width);
  expect(icon.x).toBe(headingIcon.x);
  // The scaled logo is cropped by its slot, never drawn past it.
  await expect(orkestrator.locator("img").locator("..")).toHaveCSS("overflow", "hidden");
  // The first repository's folder starts 6 px under the row: the list has
  // no top padding of its own.
  const row = await box(orkestrator);
  const first = await box(page.locator("[data-project-folder]").first());
  expect(Math.round(first.y - (row.y + row.height))).toBe(6);

  // Filtering to one machine hides rows, never the totals.
  await page.getByTestId("machine-tile").and(page.locator('[data-machine="bk_remote"]')).click();
  await expect(page.getByTestId("machine-tiles")).toHaveAttribute("data-filtered");
  await expect(orkestrator).toHaveAttribute("aria-description", totals);
  await page.reload();
  await expect(orkestrator).toHaveAttribute("aria-description", totals);

  // A machine whose summary was capped makes the total a lower bound.
  await page.goto(`${URL}&truncated=1`);
  await expect(orkestrator).toHaveAttribute(
    "aria-description",
    "2 machines, 0 of at least 16 environments active",
  );
  await expect(orkestrator).toContainText("2 machines · 0/16+ environments");
});

test("the phone drawer's Orkestrator row keeps the icon column and the totals", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/sidebar-drag?header&drawer&groups=1&merged=1&alignment=1");
  const drawer = page.getByRole("dialog", { name: "Projects and environments" });
  const orkestrator = drawer.getByRole("button", { name: "Orkestrator", exact: true });
  await expect(orkestrator).toContainText("2 machines · 0/16 environments");
  const icon = await box(orkestrator.locator("img").locator(".."));
  const headingIcon = await box(
    drawer
      .getByRole("button", { name: /^Open acme\/source on / })
      .getByTestId("command-node-home-icon"),
  );
  expect(icon.width).toBe(32);
  expect(icon.height).toBe(32);
  expect(icon.x).toBe(headingIcon.x);
  const row = await box(orkestrator);
  const first = await box(drawer.locator("[data-project-folder]").first());
  expect(Math.round(first.y - (row.y + row.height))).toBe(6);
  // The totals stay on one line inside the drawer.
  const subtitle = await box(orkestrator.getByText("2 machines · 0/16 environments"));
  expect(subtitle.x + subtitle.width).toBeLessThanOrEqual(row.x + row.width);
  await drawer.screenshot({
    path: `output/visual-previews/orkestrator-row-counts-phone-${testInfo.project.name}.png`,
  });
});
