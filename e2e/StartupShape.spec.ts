import { expect, test, type Locator } from "@playwright/test";

async function boxes(locator: Locator) {
  return Promise.all((await locator.all()).map((element) => element.boundingBox()));
}

for (const filesPanel of ["open", "closed"] as const) {
  test(`the saved remote layout matches the live pane bounds with the files panel ${filesPanel}`, async ({
    page,
  }, testInfo) => {
    const phone = testInfo.project.name === "mobile-chromium";
    test.skip(
      phone && filesPanel === "open",
      "the phone shows the files panel as a separate sheet",
    );
    await page.goto(`/startup-shape${filesPanel === "open" ? "?files" : ""}`);
    const region = page.getByTestId("in-tree-workspace");
    const replica = region.getByTestId("snapshot-layout-replica");
    await expect(replica).toBeVisible();
    await expect(region.locator("[data-pane-leaf]")).toHaveCount(0);
    const replicaPanes = replica.locator("[data-replica-pane]");
    const replicaStrips = replica.locator("[data-replica-tab-strip]");
    await expect(replicaPanes).toHaveCount(phone ? 1 : 2);
    if (phone) {
      await expect(replica.locator("[data-replica-pane-switcher]")).toBeVisible();
      await expect(replicaStrips).toHaveText("Terminal 2");
    }
    const replicaPanel = replica.locator("xpath=ancestor::main");
    if (filesPanel === "open") {
      const divider = region.locator("[data-separator]");
      await expect(divider).toHaveAttribute("aria-hidden", "true");
      await expect(divider).toHaveAttribute("inert", "");
      await expect.poll(async () => (await replicaPanel.boundingBox())?.width).toBeCloseTo(716, 0);
    }
    const before = [...(await boxes(replicaPanes)), ...(await boxes(replicaStrips))];
    await region.screenshot({ path: testInfo.outputPath("replica.png"), animations: "disabled" });
    await page.getByRole("button", { name: "Finish environment read" }).click();
    await expect(replica).toHaveCount(0);
    const visible = phone ? region.locator('[role="tabpanel"][data-state="active"]') : region;
    const livePanes = visible.locator("[data-pane-leaf]");
    const liveStrips = visible.getByRole("tablist", { name: "Environment tabs" });
    await expect(livePanes).toHaveCount(phone ? 1 : 2);
    await expect(liveStrips).toHaveCount(phone ? 1 : 2);
    await expect(async () => {
      const after = [...(await boxes(livePanes)), ...(await boxes(liveStrips))];
      for (const [index, rect] of before.entries()) {
        const live = after[index];
        expect(rect).not.toBeNull();
        expect(live).not.toBeNull();
        for (const side of ["x", "y", "width", "height"] as const) {
          expect(Math.abs(live![side] - rect![side])).toBeLessThanOrEqual(1);
        }
      }
    }).toPass();
    await region.screenshot({ path: testInfo.outputPath("live.png"), animations: "disabled" });
  });
}

test("the live remote toolbar hides the left panel toggle and divider at phone width", async ({
  page,
}) => {
  await page.setViewportSize({ width: 768, height: 844 });
  await page.goto("/startup-shape");
  const workspace = page.getByTestId("in-tree-workspace");
  await expect(workspace.getByTestId("snapshot-layout-replica")).toBeVisible();
  await page.getByRole("button", { name: "Finish environment read" }).click();

  const toggle = workspace.getByRole("button", { name: /^(Show|Hide) left panel$/ });
  const divider = workspace.getByTestId("left-panel-toggle-divider");
  const newAgent = workspace.getByRole("button", { name: "New native agent tab" });

  await expect(toggle).toBeVisible();
  await expect(divider).toBeVisible();

  await page.setViewportSize({ width: 767, height: 844 });
  await expect(toggle).toHaveCount(0);
  await expect(divider).toBeHidden();
  await expect(newAgent).toBeVisible();

  await page.setViewportSize({ width: 768, height: 844 });
  await expect(toggle).toBeVisible();
  await expect(divider).toBeVisible();
});

test("an open xterm gets the regular font's grid while bold is blocked and then fails", async ({
  page,
}) => {
  const regular = /FiraCodeNerdFont-Regular[^/]*\.woff2(?:\?|$)/;
  const bold = /FiraCodeNerdFont-Bold[^/]*\.woff2(?:\?|$)/;
  const releaseRegular = Promise.withResolvers<void>();
  const rejectBold = Promise.withResolvers<void>();
  await page.route(regular, async (route) => {
    await releaseRegular.promise;
    await route.fallback();
  });
  await page.route(bold, async (route) => {
    await rejectBold.promise;
    await route.abort();
  });
  try {
    // Both browser projects use a fixed desktop pane to isolate font changes from resize.
    await page.setViewportSize({ width: 1024, height: 840 });
    const requested = Promise.all([page.waitForRequest(regular), page.waitForRequest(bold)]);
    await page.goto("/pane-breakpoint");
    await requested;
    const terminal = page.locator(".xterm");
    const grid = () => page.evaluate(() => window.breakpointTerminalState?.()?.cols ?? 0);
    await expect(terminal).toBeVisible();
    await expect.poll(grid).toBeGreaterThan(2);
    const fallbackColumns = await grid();
    const pane = page.locator("[data-pane-leaf]").filter({ has: terminal });
    const paneBefore = await pane.boundingBox();
    await terminal.evaluate((element) => {
      element.dataset.fontTestTerminal = "original";
    });
    releaseRegular.resolve();
    await expect.poll(grid).not.toBe(fallbackColumns);
    const loadedColumns = await grid();
    const boldFailed = page.waitForEvent("requestfailed", (request) => bold.test(request.url()));
    rejectBold.resolve();
    await boldFailed;
    await expect(terminal).toHaveAttribute("data-font-test-terminal", "original");
    expect(await pane.boundingBox()).toEqual(paneBefore);
    expect(await grid()).toBe(loadedColumns);
  } finally {
    releaseRegular.resolve();
    rejectBold.resolve();
  }
});
