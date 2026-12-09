import { expect, test, type Page } from "@playwright/test";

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
}) => {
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

  // The order is automatic: dragging a project does not move it.
  const handle = project(page, "p");
  const start = (await handle.boundingBox())!;
  const end = (await project(page, "s").boundingBox())!;
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2, end.y + end.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect.poll(() => renderedOrder(page, ["p", "q", "s"])).toEqual(["s", "q", "p"]);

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
test("Most recent orders the multi-machine repository headings too", async ({ page }) => {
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
  await chooseProjectOrder(page, "By project, most recent first", "Manual");
  await expect.poll(async () => (await top("p-env-1")) < (await top("q-env-1"))).toBe(true);
});
