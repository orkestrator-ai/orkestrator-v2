import { expect, test, type Locator, type Page } from "@playwright/test";

const project = (page: Page, name: string) =>
  page.getByRole("button", { name: new RegExp(`^${name} 3$`) });

/** The project headings from top to bottom, as the browser laid them out. */
async function renderedOrder(page: Page, names: readonly string[]) {
  const tops = await Promise.all(
    names.map(async (name) => ({ name, top: (await project(page, name).boundingBox())!.y })),
  );
  return tops.sort((left, right) => left.top - right.top).map(({ name }) => name);
}

/** The menu's project order; with other machines the menu has a second "Manual". */
const projectOrderGroup = (page: Page) =>
  page.getByRole("menu").getByRole("group", { name: "Order projects" });

async function chooseSort(page: Page, current: string, label: string) {
  await page.getByRole("button", { name: `Sort environments: ${current}` }).click();
  await page.getByRole("menuitemradio", { name: label }).click();
}

async function chooseProjectOrder(page: Page, current: string, label: string) {
  await page.getByRole("button", { name: `Sort environments: ${current}` }).click();
  await projectOrderGroup(page).getByRole("menuitemradio", { name: label }).click();
}

// This window's own sidebar, with no other machine. p, q and s are in manual
// order; q has the newest environment activity and s the newest coordinator
// prompt (`?project-recency` in SidebarDragFixture).
test("Most recent orders projects by their latest interaction, and Manual restores the order", async ({
  page,
}, testInfo) => {
  await page.goto("/sidebar-drag?project-recency");
  await expect(project(page, "s")).toBeVisible();
  await expect.poll(() => renderedOrder(page, ["p", "q", "s"])).toEqual(["p", "q", "s"]);

  await page.getByRole("button", { name: "Sort environments: By project" }).click();
  await expect(
    projectOrderGroup(page).getByRole("menuitemradio", { name: "Manual" }),
  ).toHaveAttribute("aria-checked", "true");
  await projectOrderGroup(page).getByRole("menuitemradio", { name: "Most recent" }).click();
  await expect(
    page.getByRole("button", { name: "Sort environments: By project, most recent first" }),
  ).toBeVisible();
  await expect.poll(() => renderedOrder(page, ["p", "q", "s"])).toEqual(["s", "q", "p"]);
  await expect(project(page, "p")).toBeEnabled();
  await page.screenshot({
    path: `output/visual-previews/project-order-review-after-${testInfo.project.name}.png`,
  });

  // The order is automatic: dragging a project does not move it.
  const handle = project(page, "p");
  const start = (await handle.boundingBox())!;
  const end = (await project(page, "s").boundingBox())!;
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2, end.y + end.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect.poll(() => renderedOrder(page, ["p", "q", "s"])).toEqual(["s", "q", "p"]);
  await expect(page.getByTestId("sidebar-writes")).toHaveText("[]");

  await handle.press("Enter");
  await expect(handle).toHaveAttribute("aria-current", "page");

  // Manual brings the stored order back.
  await chooseProjectOrder(page, "By project, most recent first", "Manual");
  await expect.poll(() => renderedOrder(page, ["p", "q", "s"])).toEqual(["p", "q", "s"]);
});

test("the project order is offered only while sorting by project", async ({ page }) => {
  await page.goto("/sidebar-drag?project-recency");
  await expect(project(page, "s")).toBeVisible();
  await chooseSort(page, "By project", "By activity");
  await page.getByRole("button", { name: "Sort environments: By activity" }).click();
  await expect(page.getByRole("menuitemradio", { name: "Priority order" })).toBeVisible();
  await expect(page.getByRole("menuitemradio", { name: "Most recent" })).toHaveCount(0);
});

// With another machine known, the sidebar is the repository list (design EL01):
// p is acme/source, q and s share acme/target, so Most recent lifts acme/target.
test("Most recent orders the multi-machine repository headings too", async ({ page }, testInfo) => {
  await page.goto("/sidebar-drag?merged=1&project-recency");
  const row = (name: string) => page.getByText(name, { exact: true });
  const top = async (name: string) => (await row(name).boundingBox())!.y;
  await expect(row("s-env-1")).toBeVisible();
  await expect.poll(async () => (await top("p-env-1")) < (await top("q-env-1"))).toBe(true);
  await chooseProjectOrder(page, "By project", "Most recent");
  await expect(page.getByTestId("federated-repository-list")).toHaveAttribute(
    "data-project-order",
    "recent",
  );
  await expect.poll(async () => (await top("q-env-1")) < (await top("p-env-1"))).toBe(true);
  const source = page.getByRole("button", { name: /^Open acme\/source/ });
  await expect(source).toBeEnabled();
  await source.press("ArrowLeft");
  await expect(row("p-env-1")).toHaveCount(0);
  await page.screenshot({
    path: `output/visual-previews/project-order-review-repository-collapsed-${testInfo.project.name}.png`,
  });
  await source.press("ArrowRight");
  await expect(row("p-env-1")).toBeVisible();
  await source.press("Enter");
  await expect(source).toHaveAttribute("aria-current", "page");
  await chooseProjectOrder(page, "By project, most recent first", "Manual");
  await expect.poll(async () => (await top("p-env-1")) < (await top("q-env-1"))).toBe(true);
});

test("Most recent keeps local folder headings enabled and keyboard-actionable", async ({
  page,
}) => {
  await page.goto("/sidebar-drag?groups=1&project-recency");
  await chooseProjectOrder(page, "By project", "Most recent");
  const folder = page.getByRole("button", { name: /^Source/ });
  await expect(folder).toBeEnabled();
  await folder.press("Enter");
  await expect(folder).toHaveAttribute("aria-expanded", "false");
  await expect(project(page, "p")).toHaveCount(0);
  await folder.press("Enter");
  await expect(project(page, "p")).toBeVisible();
  await expect(page.getByTestId("sidebar-writes")).toHaveText("[]");
});

for (const kind of ["project", "folder"] as const) {
  test(`switching to Most recent during a ${kind} drag preserves manual order`, async ({
    page,
  }) => {
    await page.goto("/sidebar-drag?groups=1&project-recency");
    const folder = (name: string) =>
      page.getByRole("button", { name: new RegExp(`^${name} [23]$`) });
    const source = kind === "folder" ? folder("Source") : project(page, "p");
    const target = kind === "folder" ? folder("Target") : project(page, "p2");
    const center = async (heading: Locator) => {
      await heading.scrollIntoViewIfNeeded();
      const box = (await heading.boundingBox())!;
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const start = await center(source);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 12, start.y, { steps: 3 });
    await expect(page.getByTestId("sidebar-drag-overlay")).toBeVisible();
    const end = await center(target);
    await page.mouse.move(end.x, end.y, { steps: 12 });
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-project-order-recent")));
    await expect(
      page.getByRole("button", { name: "Sort environments: By project, most recent first" }),
    ).toBeVisible();
    await page.mouse.up();
    await expect(page.getByTestId("sidebar-drag-overlay")).toHaveCount(0);
    await expect(page.getByTestId("sidebar-writes")).toHaveText("[]");
  });
}

for (const merged of [false, true]) {
  test(`the ${merged ? "repository list" : "project tree"} animates only entries that change position`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(
      `/sidebar-drag?project-recency&reorder-animation${merged ? "&merged=1" : "&groups=1"}`,
    );
    const repository = (name: string) =>
      page.getByRole("button", { name: new RegExp(`^Open acme/${name}`) });
    const entries: [string, Locator][] = merged
      ? [
          ["source", repository("source")],
          ["target", repository("target")],
        ]
      : [
          ["Source", page.getByRole("button", { name: /^Source/ })],
          ["Target", page.getByRole("button", { name: /^Target/ })],
          ...["p", "p2", "q", "q2", "s"].map((name): [string, Locator] => [
            name,
            project(page, name),
          ]),
        ];
    for (const [name, heading] of entries) {
      await heading.evaluate((element, label) => {
        element.closest("[data-reorder-item]")!.setAttribute("data-test-reorder-label", label);
      }, name);
    }
    await page.evaluate(() => {
      const animate = HTMLElement.prototype.animate;
      HTMLElement.prototype.animate = function (...args) {
        if (this.hasAttribute("data-test-reorder-label")) {
          this.setAttribute("data-test-reorder-animated", "");
        }
        return animate.apply(this, args);
      };
    });

    await chooseProjectOrder(page, "By project", "Most recent");
    const animated = page.locator("[data-test-reorder-animated]");
    const expected = merged ? ["source", "target"] : ["Source", "Target", "p", "p2", "q", "s"];
    await expect(animated).toHaveCount(expected.length);
    expect(
      await animated.evaluateAll((items) =>
        items.map((item) => item.getAttribute("data-test-reorder-label")).sort(),
      ),
    ).toEqual(expected.sort());
  });
}
