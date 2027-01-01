import { expect, test, type Page } from "@playwright/test";

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "narrow", width: 390, height: 844 },
];

const open = async (page: Page, scenario?: string) => {
  if (scenario)
    await page.addInitScript(
      (name) => sessionStorage.setItem("node-action-fixture-scenario", name),
      scenario,
    );
  await page.goto("/node-action-requests");
  return page.getByRole("alertdialog");
};
const decisions = (page: Page) =>
  page.evaluate(() => JSON.parse(sessionStorage.getItem("node-action-fixture-decisions") ?? "[]"));
const decision = (page: Page, requestId: string) =>
  page.evaluate((id) => sessionStorage.getItem(`decision:${id}`), requestId);
const capture = async (page: Page, state: string) => {
  if (process.env.ORKESTRATOR_CAPTURE_NODE_ACTION_REQUESTS === "1") {
    await page.screenshot({
      path: `output/visual-previews/node-action-${state}.png`,
      animations: "disabled",
    });
  }
};

test("two clicks delete every queued environment, and a double click decides once", async ({
  page,
}, info) => {
  const dialog = await open(page);
  await expect(dialog.getByRole("heading")).toHaveText("Delete 2 environments?");
  await expect(dialog.getByRole("listitem")).toHaveText([/worker-a/, /worker-b/]);
  const remove = dialog.getByRole("button", { name: "Delete 2 environments" });
  await expect(remove).toBeDisabled();
  const confirm = dialog.getByRole("checkbox", { name: "I confirm these 2 deletions" });
  await confirm.focus();
  await page.keyboard.press("Space");
  await expect(confirm).toBeChecked();

  // A request that arrives now joins the list and needs a new tick.
  await page.evaluate(() => window.dispatchEvent(new Event("node-action-fixture-late-request")));
  await expect(dialog.getByRole("heading")).toHaveText("Delete 3 environments?");
  const all = dialog.getByRole("checkbox", { name: "I confirm these 3 deletions" });
  await expect(all).not.toBeChecked();
  await expect(dialog.getByRole("status")).toContainText("tick the box again");
  await capture(page, `late-request-${info.project.name}`);

  await all.click();
  const button = (await dialog
    .getByRole("button", { name: "Delete 3 environments" })
    .boundingBox())!;
  await page.mouse.dblclick(button.x + button.width / 2, button.y + button.height / 2);
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Deleted 3 environments.")).toBeVisible();
  expect((await decisions(page)).sort()).toEqual(["late", "worker-a", "worker-b"]);

  await page.reload();
  await expect(dialog).toHaveCount(0);
});

test("a single deletion has the same popup and tick box", async ({ page }, info) => {
  const dialog = await open(page, "one");
  await expect(dialog.getByRole("heading")).toHaveText("Delete 1 environment?");
  await expect(dialog.getByRole("listitem")).toContainText("Storefront · Build box");
  await expect(dialog.getByRole("button", { name: "Delete 1 environment" })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "I confirm this deletion" }).click();
  await capture(page, `one-${info.project.name}`);
  await dialog.getByRole("button", { name: "Delete 1 environment" }).click();
  await expect(page.getByText("Deleted 1 environment.")).toBeVisible();
  expect(await decisions(page)).toEqual(["worker-a"]);
});

for (const viewport of VIEWPORTS) {
  test(`a deletion that outlasts its answer is followed in one message (${viewport.name})`, async ({
    page,
  }, info) => {
    await page.setViewportSize(viewport);
    const dialog = await open(page, "slow");
    const slow = (detail: object) =>
      page.evaluate(
        (state) =>
          window.dispatchEvent(
            new CustomEvent("node-action-fixture-slow-state", { detail: state }),
          ),
        detail,
      );
    await dialog.getByRole("checkbox").focus();
    await page.keyboard.press("Space");
    const remove = dialog.getByRole("button", { name: "Delete 3 environments" });
    await remove.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);

    const message = page.locator("[data-sonner-toast]");
    await expect(message).toContainText("Still deleting on Build box…");
    await expect(message).toContainText(
      "“storefront” (Storefront · Build box): Still being deleted: removing the worktree.",
    );
    // The other machine's results are there already.
    await expect(message).toContainText("2 of 3 finished.");
    await expect(message).toContainText("“search” (Storefront · Desk): It started running");
    // A screen reader hears the title, and not each step after it.
    await expect(message.locator("[aria-live=off]")).toContainText("removing the worktree");
    await expect.poll(() => message.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(message).toBeInViewport({ ratio: 1 });
    await capture(page, `slow-deleting-${viewport.name}-${info.project.name}`);

    await slow({ waiting: { deleting: true, step: "worktree", unreachable: true } });
    await expect(message).toContainText("Build box does not answer. Asking again until it does.");
    await expect(message).toHaveCount(1);
    await capture(page, `slow-away-${viewport.name}-${info.project.name}`);

    await slow({ status: "failed", reason: "Disk is read-only." });
    await expect(message).toContainText("Deleted 1 of 3 environments");
    await expect(message).toContainText(
      "“storefront” (Storefront · Build box): Disk is read-only.",
    );
    await expect(message).toHaveCount(1);
    await expect(message).toBeInViewport({ ratio: 1 });
    await capture(page, `slow-failed-${viewport.name}-${info.project.name}`);
    expect(await decisions(page)).toEqual(["slow"]);
  });
}

for (const viewport of VIEWPORTS) {
  test(`a blocked request points at the row that already lists its environment (${viewport.name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const dialog = await open(page, "blocked-duplicate");
    await expect(dialog.getByRole("listitem")).toHaveText([/worker-a/]);
    const apart = dialog.getByTestId("blocked-deletion");
    await expect(apart).toContainText("It names “worker-a” (Build box), listed above.");
    await capture(page, `blocked-duplicate-${viewport.name}`);
    await apart.getByRole("button", { name: "Reject this request" }).click();
    await expect(apart).toHaveCount(0);
    await expect(dialog.getByRole("heading")).toHaveText("Delete 1 environment?");
    expect(await decision(page, "stuck")).toBe("reject");
    expect(await decisions(page)).toEqual(["stuck"]);
  });
}

for (const viewport of [...VIEWPORTS, { name: "landscape", width: 740, height: 360 }]) {
  test(`a long list scrolls while the tick box and buttons stay in reach (${viewport.name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const dialog = await open(page, "many");
    await expect(dialog.getByRole("listitem")).toHaveCount(30);
    const controls = [
      dialog.getByRole("checkbox"),
      dialog.getByRole("button", { name: "Cancel" }),
      dialog.getByRole("button", { name: "Delete 30 environments" }),
    ];
    for (const control of controls) await expect(control).toBeInViewport({ ratio: 1 });
    await capture(page, `many-${viewport.name}`);
    const last = dialog.getByText("review-environment-30");
    await expect(last).not.toBeInViewport();
    const list = dialog.getByRole("group", { name: "Requested deletions" });
    await list.hover();
    await list.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await expect(last).toBeInViewport();
    for (const control of controls) await expect(control).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await controls[0]!.click();
    await controls[2]!.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Deleted 30 environments.")).toBeVisible();
    expect(await decisions(page)).toHaveLength(30);
  });
}

for (const viewport of VIEWPORTS) {
  test(`a request its owner cannot carry out offers only Reject, and a newer kind is announced (${viewport.name})`, async ({
    page,
  }, info) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() =>
      sessionStorage.setItem("node-action-fixture-scenario", "route-blocked"),
    );
    await page.goto("/node-action-requests");
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("It cannot be approved here");
    await expect(dialog.getByRole("button", { name: "Approve" })).toBeDisabled();
    await expect(page.getByText("A coordinator request needs a newer Orkestrator")).toBeVisible();
    if (process.env.ORKESTRATOR_CAPTURE_NODE_ACTION_REQUESTS === "1") {
      await page.screenshot({
        path: `output/visual-previews/node-action-route-blocked-${viewport.name}-${info.project.name}.png`,
        animations: "disabled",
      });
    }
    await dialog.getByRole("button", { name: "Reject" }).click();
    await expect(dialog).toHaveCount(0);
    expect(
      await page.evaluate(() =>
        JSON.parse(sessionStorage.getItem("node-action-fixture-decisions") ?? "[]"),
      ),
    ).toEqual(["patch"]);
  });
}

test("a review whose code fails to load keeps the request pending", async ({ page }, info) => {
  await page.addInitScript(() =>
    sessionStorage.setItem("node-action-fixture-scenario", "editor-failed"),
  );
  await page.goto("/node-action-requests");
  const failed = page.getByTestId("node-action-request-load-failed");
  await expect(failed).toContainText("This review could not load");
  await expect(failed.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(failed.getByRole("button", { name: "Reload application" })).toBeVisible();
  if (process.env.ORKESTRATOR_CAPTURE_NODE_ACTION_REQUESTS === "1") {
    await page.screenshot({
      path: `output/visual-previews/node-action-editor-failed-${info.project.name}.png`,
      animations: "disabled",
    });
  }
  expect(
    await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("node-action-fixture-decisions") ?? "[]"),
    ),
  ).toEqual([]);
});

for (const viewport of VIEWPORTS) {
  for (const choice of ["approve", "reject"]) {
    test(`requests of every kind share one review (${choice}, ${viewport.name})`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const dialog = await open(page, "mixed");
      await expect(dialog.getByRole("heading", { level: 2 })).toHaveText("Delete 4 environments?");
      const rows = dialog
        .getByRole("list", { name: "Environments to delete" })
        .getByRole("listitem");
      await expect(rows).toHaveCount(5);
      await expect(rows.nth(0)).toContainText("Running");
      await expect(rows.nth(1)).toContainText("Storefront · Build box");
      await expect(rows.nth(1)).toContainText("Uncommitted changes");
      await expect(rows.nth(1)).toContainText("Open PR");
      await expect(rows.nth(3)).toContainText("Will be skipped");
      await expect(rows.nth(4)).toContainText("Status unknown");
      const apart = dialog.getByTestId("blocked-deletion");
      await expect(apart).toContainText("not a machine this command node controls");
      await expect(apart).toContainText("Gateway · Laptop");
      await expect(dialog).toContainText("Cancel deletes nothing and rejects all 3 requests.");
      const cancel = dialog.getByRole("button", { name: "Cancel" });
      await expect(cancel).toBeFocused();
      await expect.poll(() => dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

      if (choice === "reject") {
        await page.keyboard.press("Enter");
        await expect(dialog).toHaveCount(0);
        for (const id of ["batch", "old-node", "route"])
          expect(await decision(page, id)).toBe("reject");
        return;
      }
      await capture(page, `mixed-${viewport.name}`);
      await apart.scrollIntoViewIfNeeded();
      await capture(page, `mixed-blocked-${viewport.name}`);
      await dialog.getByRole("checkbox").click();
      await dialog.getByRole("button", { name: "Delete 4 environments" }).click();
      await expect(page.getByText("Deleted 3 of 5 environments")).toBeVisible();
      await expect(
        page.getByText("“Checkout fixes” (Storefront · Build box): Merge in progress."),
      ).toBeVisible();
      // What cannot be approved is still waiting for its rejection.
      await expect(dialog.getByRole("heading", { level: 2 })).toHaveText(
        "1 deletion request cannot be approved here",
      );
      expect((await decisions(page)).sort()).toEqual(["batch", "old-node"]);
      await capture(page, `mixed-settled-${viewport.name}`);
      await cancel.click();
      await expect(dialog).toHaveCount(0);
      expect(await decision(page, "route")).toBe("reject");
    });
  }
}
