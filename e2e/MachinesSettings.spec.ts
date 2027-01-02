import { expect, test, type Locator, type Page } from "@playwright/test";

const name = "🖥️".repeat(32); // 64 code points, 96 UTF-16 code units.
const unbreakableName = "W".repeat(64);

async function expectNoHorizontalOverflow(dialog: Locator) {
  expect(
    await dialog.evaluate((element) =>
      [element, ...element.querySelectorAll("*")].some(
        (node) =>
          (node === element ||
            ["dialog-header", "dialog-title"].includes(node.getAttribute("data-slot") ?? "") ||
            ["auto", "scroll"].includes(getComputedStyle(node).overflowX)) &&
          node.scrollWidth > node.clientWidth + 1,
      ),
    ),
  ).toBe(false);
}

for (const width of [390, 639, 640, 1024, 1735]) {
  test(`every machine keeps its actions on screen at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/machines-settings");
    const rows = page.getByTestId("machine-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText("Studio");
    for (const label of ["Settings for", "Open", "Updates for"]) {
      for (const index of [0, 1]) {
        const button = rows.nth(index).getByRole("button", { name: new RegExp(`^${label}`) });
        const box = (await button.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
      }
    }
    // The machine with an Orkestrator update has a red Updates button.
    await expect(rows.nth(1).getByRole("button", { name: /^Updates for/ })).toHaveAttribute(
      "data-outdated",
      "true",
    );
  });

  for (const { trigger, title, cap, machineName } of [
    { trigger: /^Add machine$/, title: "Add machine", cap: 512 },
    { trigger: /^Settings for Desk/, title: /^Desk with/, cap: 1280 },
    { trigger: /^Updates for Desk/, title: /^Updates for Desk/, cap: 672 },
    {
      trigger: new RegExp(`^Settings for ${unbreakableName}$`),
      title: unbreakableName,
      cap: 1280,
      machineName: unbreakableName,
    },
    {
      trigger: new RegExp(`^Updates for ${unbreakableName}`),
      title: `Updates for ${unbreakableName}`,
      cap: 672,
      machineName: unbreakableName,
    },
  ]) {
    test(`${trigger.source} keeps the viewport gutter and responsive cap at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        machineName ? `/machines-settings?machineName=${machineName}` : "/machines-settings",
      );
      await page.getByRole("button", { name: trigger }).click();
      const dialog = page.getByRole("dialog", { name: title });
      await expect(dialog).toBeVisible();

      // Poll the real bounding box until the opening zoom animation settles.
      // Below sm, inherit DialogContent's 8px gutters; at sm, its 16px ones and the cap.
      const expectedWidth = width < 640 ? width - 16 : Math.min(cap, width - 32);
      await expect
        .poll(async () => (await dialog.boundingBox())?.width)
        .toBeCloseTo(expectedWidth, 0);
      const box = (await dialog.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(8);
      expect(width - box.x - box.width).toBeGreaterThanOrEqual(8);

      // The header keeps its inset and nothing in the dialog scrolls sideways.
      const heading = (await dialog.getByRole("heading", { name: title }).boundingBox())!;
      expect(heading.x - box.x).toBeGreaterThanOrEqual(16);
      expect(heading.y - box.y).toBeGreaterThanOrEqual(16);
      await expectNoHorizontalOverflow(dialog);

      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    });
  }
}

for (const width of [390, 1024]) {
  for (const height of [300, 400]) {
    for (const kind of ["settings", "updates"] as const) {
      test(`${kind} pins its header and scrolls to the end at ${width}x${height}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height });
        await page.goto(`/machines-settings?machineName=${unbreakableName}`);
        const title = kind === "settings" ? unbreakableName : `Updates for ${unbreakableName}`;
        await page
          .getByRole("button", {
            name: new RegExp(
              `^${kind === "settings" ? "Settings" : "Updates"} for ${unbreakableName}`,
            ),
          })
          .click();
        const dialog = page.getByRole("dialog", { name: title, exact: true });
        const header = dialog.locator('[data-slot="dialog-header"]');
        const body = dialog.getByTestId(`machine-${kind}`);
        const lastControl =
          kind === "settings"
            ? body.getByRole("button", { name: `Remove ${unbreakableName}`, exact: true })
            : body.getByRole("button", { name: "Pull the release image", exact: true });
        await expect(lastControl).toBeAttached();
        // The settings use the whole height less the dialog's own gutter.
        const maxHeight =
          kind === "updates" ? height * 0.88 : width < 640 ? height - 16 : height - 32;
        // Wait for the opening animation before comparing header positions.
        await expect
          .poll(async () => (await dialog.boundingBox())?.height)
          .toBeCloseTo(maxHeight, 0);
        const box = (await dialog.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(height);
        await expectNoHorizontalOverflow(dialog);
        const headerBefore = (await header.boundingBox())!;
        await expect(body).toBeInViewport({ ratio: 1 });
        await expect(lastControl).not.toBeInViewport();

        await body.hover();
        await page.mouse.wheel(0, 10_000);
        await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        await expect(lastControl).toBeInViewport({ ratio: 1 });
        const headerAfter = (await header.boundingBox())!;
        expect(headerAfter.y).toBeCloseTo(headerBefore.y, 1);
        expect(headerAfter.height).toBeCloseTo(headerBefore.height, 1);
        await expect(header).toBeInViewport({ ratio: 1 });
        expect(await dialog.evaluate((element) => element.scrollTop)).toBe(0);
        // The final control must fit inside the body, below the pinned header.
        const bodyBox = (await body.boundingBox())!;
        const controlBox = (await lastControl.boundingBox())!;
        expect(controlBox.y).toBeGreaterThanOrEqual(bodyBox.y);
        expect(controlBox.y + controlBox.height).toBeLessThanOrEqual(bodyBox.y + bodyBox.height);
        await dialog.getByRole("button", { name: "Close", exact: true }).click();
        await expect(dialog).toBeHidden();
      });
    }
  }
}

const columnBoxes = (dialog: Locator) =>
  dialog
    .getByTestId("machine-settings-column")
    .evaluateAll((elements) =>
      elements.map((element) => element.getBoundingClientRect().toJSON() as DOMRect),
    );

for (const [machine, viewport] of [
  ["worker", { width: 1735, height: 1197 }],
  ["worker", { width: 1440, height: 900 }],
  ["node", { width: 1440, height: 900 }],
] as const) {
  test(`a ${machine}'s settings fit two columns without scrolling at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto(`/machines-settings?machine=${machine}&machineName=ork-worker`);
    await page.getByRole("button", { name: /^Settings for ork-worker/ }).click();
    const dialog = page.getByRole("dialog", { name: "ork-worker" });
    await expect(
      dialog.getByRole("combobox", { name: "Claude Code account on ork-worker" }),
    ).toBeVisible();
    const [first, second] = await columnBoxes(dialog);
    expect(second!.left).toBeGreaterThanOrEqual(first!.right);
    expect(second!.top).toBeCloseTo(first!.top, 0);
    const body = dialog.getByTestId("machine-settings");
    expect(await body.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
    await expectNoHorizontalOverflow(dialog);
  });
}

async function openWorker(page: Page, query = "", viewport = { width: 1440, height: 900 }) {
  await page.setViewportSize(viewport);
  await page.goto(`/machines-settings?machine=worker&machineName=ork-worker${query}`);
  await page.getByRole("button", { name: /^Settings for ork-worker/ }).click();
  return page.getByRole("dialog", { name: "ork-worker" });
}

const TOKEN_WARNING = /Anyone with admin access to this Docker host can read the token/;

for (const [state, message] of [
  ["off", "Off by default. Without it, this worker has no GitHub access."],
  ["pending", "Waiting for this worker to sync."],
  ["failed", /^Sync failed\./],
  ["unavailable", /^No usable GitHub credential/],
] as const) {
  test(`GitHub access that is ${state} shows its state and options on a laptop without scrolling`, async ({
    page,
  }) => {
    const section = (await openWorker(page, `&github=${state}`)).getByTestId("worker-github");
    for (const item of [
      section.getByText(message),
      section.getByText(TOKEN_WARNING),
      section.getByRole("switch", { name: "Trust this host with GitHub access" }),
    ]) {
      await expect(item).toBeInViewport({ ratio: 1 });
    }
    await expect(section.getByRole("button", { name: "Edit GitHub access" })).toHaveCount(0);
  });
}

for (const input of ["mouse", "keyboard"] as const) {
  test(`summarised GitHub access opens every option by ${input}, and folds again`, async ({
    page,
  }) => {
    const section = (await openWorker(page)).getByTestId("worker-github");
    const press = async (button: Locator) => {
      if (input === "mouse") return button.click();
      await button.focus();
      await page.keyboard.press("Enter");
    };
    const edit = section.getByRole("button", { name: "Edit GitHub access" });
    await expect(section).toContainText("On and synced");
    await press(edit);
    await expect(
      section.getByRole("switch", { name: "Trust this host with GitHub access" }),
    ).toBeFocused();
    await expect(section.getByText(TOKEN_WARNING)).toBeInViewport({ ratio: 1 });
    await expect(section.getByRole("switch", { name: "Share with containers" })).toBeVisible();
    await press(section.getByRole("button", { name: "Dedicated token" }));
    await expect(section.getByLabel("GitHub personal access token")).toBeVisible();
    await expect(section.getByRole("button", { name: "Save GitHub access" })).toBeVisible();
    await press(section.getByRole("button", { name: "Cancel" }));
    await expect(edit).toBeFocused();
    await expect(section.getByText(TOKEN_WARNING)).toHaveCount(0);
  });
}

for (const [sync, message] of [
  ["synced", "On and synced"],
  ["pending", "Waiting for this worker to sync."],
  ["failed", /^Sync failed\./],
] as const) {
  test(`saving GitHub access that is then ${sync} says so and keeps the keyboard focus`, async ({
    page,
  }) => {
    const section = (await openWorker(page, `&savedSync=${sync}`)).getByTestId("worker-github");
    const edit = section.getByRole("button", { name: "Edit GitHub access" });
    await edit.press("Enter");
    await section.getByRole("switch", { name: "Share with containers" }).press("Space");
    await section.getByRole("button", { name: "Save GitHub access" }).press("Enter");
    // The fixture's list never catches up, so this is the save's own answer.
    await expect(section.getByText(message)).toBeVisible();
    if (sync === "synced") {
      await expect(section).toContainText("Not shared with containers");
      await expect(edit).toBeFocused();
    } else {
      await expect(edit).toHaveCount(0);
      await expect(section.getByRole("status")).toBeFocused();
    }
  });
}

test("a dropped device connection shows in the folded section and still fits a laptop", async ({
  page,
}) => {
  const dialog = await openWorker(page, "&reconnecting");
  const section = dialog.getByTestId("machine-device-connection");
  await expect(section.getByText("Connection lost; reconnecting.")).toBeInViewport({ ratio: 1 });
  await expect(section.getByRole("button", { name: "On this device" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  const settings = dialog.getByTestId("machine-settings");
  expect(await settings.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(0);
});

for (const access of ["summarised", "edited", "failed"] as const) {
  test(`a phone stacks the settings in one column, with Remove last and GitHub access ${access}`, async ({
    page,
  }) => {
    const dialog = await openWorker(page, access === "failed" ? "&github=failed" : "", {
      width: 390,
      height: 844,
    });
    await expect(
      dialog.getByRole("combobox", { name: "Claude Code account on ork-worker" }),
    ).toBeVisible();
    if (access === "edited") {
      await dialog.getByRole("button", { name: "Edit GitHub access" }).click();
      await dialog.getByRole("button", { name: "Dedicated token" }).click();
      for (const name of ["Address and connection", "On this device"]) {
        await dialog.getByRole("button", { name, exact: true }).click();
      }
    }
    const [first, second] = await columnBoxes(dialog);
    expect(second!.left).toBeCloseTo(first!.left, 0);
    expect(second!.top).toBeGreaterThanOrEqual(first!.bottom);
    await expectNoHorizontalOverflow(dialog);
    const remove = dialog.getByRole("button", { name: "Remove ork-worker", exact: true });
    await remove.scrollIntoViewIfNeeded();
    await expect(remove).toBeInViewport({ ratio: 1 });
  });
}

for (const inputMethod of ["typing", "paste"] as const) {
  test(`adding a machine accepts the Unicode name boundary through ${inputMethod}`, async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/machines-settings");
    await page.getByRole("button", { name: "Add machine", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add machine" });
    await dialog.getByLabel("Machine name or HTTPS address").fill("workstation");
    await dialog.getByLabel("Gateway token of that machine").fill("gateway-token-123456");
    const input = dialog.getByLabel(/^Name/);
    await input.focus();
    if (inputMethod === "typing") {
      await input.pressSequentially(name);
    } else {
      await page.evaluate((value) => navigator.clipboard.writeText(value), name);
      await page.keyboard.press("ControlOrMeta+V");
    }
    await expect(input).toHaveValue(name);
    // An over-limit name stays editable and reports an error before dispatch.
    await input.pressSequentially("x");
    const submit = dialog.getByRole("button", { name: "Add machine", exact: true });
    await submit.click();
    await expect(dialog.getByText("Use a machine name of 64 characters or fewer.")).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("machines-fixture-add-node"))).toBeNull();
    // On macOS End scrolls the dialog; explicitly move the caret to the line end.
    await input.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
    await input.press("Backspace");
    await expect(input).toHaveValue(name);
    await submit.click();
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("machines-fixture-add-node")))
      .not.toBeNull();
    const added = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("machines-fixture-add-node")!),
    );
    // The bare name takes the tailnet of the machine already known.
    expect(added).toEqual({
      routes: [
        {
          id: "https",
          kind: "https",
          enabled: true,
          origin: "https://workstation.tailnet.ts.net",
        },
      ],
      token: "gateway-token-123456",
      displayName: name,
    });
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("machines-fixture-connect")))
      .not.toBeNull();
    const saved = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("machines-fixture-connect")!),
    );
    expect(saved).toMatchObject({ select: false });
    expect(saved).not.toHaveProperty("nickname");
  });
}

test("self Rebuild with no node id waits for its snapshot and repeated requests return to Container", async ({
  page,
}, testInfo) => {
  await page.goto("/machines-settings?rebuild");
  await page.getByRole("button", { name: /^Updates for Studio/ }).click();
  await page.getByRole("button", { name: "Rebuild Old environment", exact: true }).click();
  await expect(page.getByRole("dialog", { name: /^Updates for Studio/ })).toHaveCount(0);
  const settings = page.getByRole("dialog", { name: "Environment settings" });
  await expect(settings).toHaveCount(0);
  await expect(page.getByTestId("machine-row")).toHaveCount(0);
  await page.getByRole("button", { name: "Load environment snapshot" }).click();
  await expect(
    settings.getByRole("button", { name: "Rebuild (keeps files)…", exact: true }),
  ).toBeVisible();
  if (testInfo.project.name === "mobile-chromium") {
    await settings.getByRole("combobox", { name: "Settings section" }).click();
    await page.getByRole("option", { name: "Ports", exact: true }).click();
  } else await settings.getByRole("button", { name: "Ports", exact: true }).click();
  await expect(
    settings.getByRole("button", { name: "Rebuild (keeps files)…", exact: true }),
  ).toHaveCount(0);
  // Exercise another request without closing the already mounted dialog.
  await page.evaluate(() => {
    const button = Array.from(document.querySelectorAll("button")).find(
      (entry) => entry.textContent === "Request Rebuild again",
    );
    if (!button) throw new Error("Missing fixture request control");
    button.click();
  });
  await expect(
    settings.getByRole("button", { name: "Rebuild (keeps files)…", exact: true }),
  ).toBeVisible();
});

test("agent accounts fit their columns up to the settings pane and scroll locally beyond it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 2400, height: 1000 });
  await page.goto("/machines-settings?accountLayout");
  const table = page.getByTestId("machine-agent-accounts-table");
  await expect(page.getByRole("combobox", { name: "Claude Code account on Studio" })).toContainText(
    "developer@long-company-name.example",
  );

  async function geometry() {
    return table.evaluate((element) => {
      const container = element.closest(".\\@container")!;
      const pageColumn = container.firstElementChild!;
      const pane = document.querySelector('[data-slot="settings-content-scrollport"]')!;
      const rect = element.getBoundingClientRect();
      const bounds = container.getBoundingClientRect();
      return {
        width: rect.width,
        pageWidth: pageColumn.getBoundingClientRect().width,
        containerWidth: bounds.width,
        right: rect.right,
        containerRight: bounds.right,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        paneScrollWidth: pane.scrollWidth,
        paneClientWidth: pane.clientWidth,
      };
    });
  }

  const wide = await geometry();
  expect(wide.pageWidth).toBe(1024);
  expect(wide.width).toBeGreaterThan(wide.pageWidth);
  expect(wide.width).toBeLessThan(wide.containerWidth);
  expect(wide.scrollWidth).toBeLessThanOrEqual(wide.clientWidth + 1);

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    const narrow = await geometry();
    expect(narrow.width).toBeCloseTo(narrow.containerWidth, 0);
    expect(narrow.right).toBeLessThanOrEqual(narrow.containerRight + 1);
    expect(narrow.scrollWidth).toBeGreaterThan(narrow.clientWidth);
    expect(narrow.paneScrollWidth).toBeLessThanOrEqual(narrow.paneClientWidth + 1);
    await table.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
    });
    expect(await table.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  }
});

test.describe("machine order", () => {
  const FLEET = ["Studio", "Build box", "Laptop", "Rack", "Spare", "Attic"];

  const machineNames = (page: Page) =>
    page
      .getByTestId("machine-row")
      .evaluateAll((rows) => rows.map((row) => row.querySelector(".font-medium")?.textContent));

  const accountNames = (page: Page) =>
    page
      .getByTestId("machine-agent-accounts-row")
      .evaluateAll((rows) => rows.map((row) => row.textContent));

  const readings = (page: Page) =>
    page
      .getByRole("group", { name: "CPU usage by machine" })
      .getByRole("img")
      .evaluateAll((items) => items.map((item) => item.getAttribute("aria-label")));

  async function drag(page: Page, handle: Locator, target: Locator) {
    const start = (await handle.boundingBox())!;
    const end = (await target.boundingBox())!;
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2 + 12, { steps: 3 });
    await page.mouse.move(start.x + start.width / 2, end.y + end.height / 2, { steps: 12 });
    await page.mouse.up();
  }

  test("a machine is dragged under the command node, and every list follows", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/machines-settings?fleet");
    await expect.poll(() => machineNames(page)).toEqual(FLEET);
    await expect
      .poll(() => readings(page))
      .toEqual([
        "Studio CPU usage: 45%",
        "Build box CPU usage: 12%",
        "Laptop CPU usage: 3%",
        "Rack CPU usage: 80%",
        "Spare CPU usage: 27%",
        "Attic CPU usage: unavailable",
      ]);

    // The command node has no grip, and nothing can land above it.
    await expect(page.getByRole("button", { name: "Reorder Studio" })).toHaveCount(0);
    const rows = page.getByTestId("machine-row");
    await drag(page, page.getByRole("button", { name: "Reorder Rack" }), rows.first());
    const moved = ["Studio", "Rack", "Build box", "Laptop", "Spare", "Attic"];
    await expect.poll(() => machineNames(page)).toEqual(moved);
    expect(await page.evaluate(() => localStorage.getItem("machines-fixture-machine-order"))).toBe(
      "bk_self,bk_rack,bk_build,bk_laptop,bk_spare,bk_attic",
    );

    await expect
      .poll(async () => (await readings(page)).map((label) => label?.split(" CPU")[0]))
      .toEqual(moved);
    await expect
      .poll(async () =>
        (await accountNames(page)).map((text) => moved.find((name) => text?.startsWith(name))),
      )
      .toEqual(moved);

    // The keyboard reaches the same order.
    const attic = page.getByRole("button", { name: "Reorder Attic" });
    await attic.focus();
    await page.keyboard.press("Space");
    await expect(attic).toHaveAttribute("aria-pressed", "true");
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
    await page.keyboard.press("ArrowUp");
    await expect(page.locator('[id^="DndLiveRegion"]')).toContainText(
      "over droppable area bk_spare",
    );
    await page.keyboard.press("Space");
    await expect
      .poll(() => machineNames(page))
      .toEqual(["Studio", "Rack", "Build box", "Laptop", "Attic", "Spare"]);
  });
});

for (const width of [390, 1280]) {
  test(`ticked machines update to the latest release together at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/machines-settings?fleet");
    const rows = page.getByTestId("machine-row");
    await expect(rows).toHaveCount(6);
    const row = (name: string) => rows.filter({ hasText: name });
    const update = page.getByRole("button", { name: "Update app to latest" });
    await expect(update).toBeDisabled();
    // Attic is unreachable, so it cannot be ticked.
    await expect(row("Attic").getByRole("checkbox")).toBeDisabled();

    for (const name of ["Studio", "Build box", "Laptop", "Rack"]) {
      await row(name)
        .getByRole("checkbox", { name: `Select ${name}` })
        .click();
    }
    await expect(page.getByText("4 of 5 selected")).toBeVisible();
    // The checkbox column does not push the row's actions off screen.
    const updates = row("Rack").getByRole("button", { name: /^Updates for/ });
    const box = (await updates.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);

    await update.click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("Update 4 machines to the latest Orkestrator?");
    await expect(dialog.getByTestId("bulk-update-machines")).toContainText("3 agents working");
    await expect(dialog).toContainText("This window's machine is asked last");
    await dialog.getByRole("button", { name: "Update 4 machines" }).click();

    await expect(row("Build box").getByTestId("machine-update-status")).toHaveText(
      "Downloading 2.26.0 (40%)…",
    );
    await expect(row("Rack").getByTestId("machine-update-status")).toHaveText(
      "Downloading 2.26.0 (40%)…",
    );
    await expect(row("Laptop").getByTestId("machine-update-status")).toHaveText(
      "Already on the newest release",
    );
    await expect(row("Studio").getByTestId("machine-update-status")).toHaveText(
      "Already on the newest release",
    );
    await expect(row("Spare").getByTestId("machine-update-status")).toHaveCount(0);
    await expect(page.getByTestId("bulk-update-bar")).toContainText(
      "2 accepted · 2 already current",
    );
    // The window sent one batch to the command node, which asked each host itself.
    const starts = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("machines-fixture-fleet-starts") ?? "[]"),
    );
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ installationId: "bk_self", drain: "now" });
    expect([...starts[0].nodeIds].sort()).toEqual(["bk_build", "bk_laptop", "bk_rack", "bk_self"]);
    const requested = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("machines-fixture-updates") ?? "[]"),
    );
    expect(requested.map((entry: { nodeId: string }) => entry.nodeId).sort()).toEqual([
      "bk_build",
      "bk_rack",
    ]);
    expect(requested[0]).toMatchObject({ version: "2.26.0" });
  });
}

for (const width of [390, 1280]) {
  test(`a refused link is repaired from the row and the log view at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/machines-settings?machine=node&refused=remote-access-key,work-in-transit");
    const row = page.getByTestId("machine-row").nth(1);
    const button = row.getByRole("button", { name: /^Repair link to/ });
    await expect(button).toBeVisible();
    const box = (await button.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);

    await page.getByRole("button", { name: /^Settings for Desk/ }).click();
    const settings = page.getByRole("dialog", { name: /^Desk with/ });
    const repair = settings.getByRole("button", { name: /^Repair link to/ });
    const notice = (await settings.getByTestId("link-refused").boundingBox())!;
    expect(notice.x).toBeGreaterThanOrEqual(0);
    expect(notice.x + notice.width).toBeLessThanOrEqual(width);
    await repair.click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toContainText("forgets the key it trusts");
    await expect(confirm).toContainText("for a moment");
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeInViewport();
    // Cancelling ends nothing and leaves the settings open.
    await page.keyboard.press("Escape");
    await expect(confirm).toBeHidden();
    await expect(settings).toBeVisible();

    await repair.click();
    await confirm.getByRole("button", { name: "Repair link" }).click();
    await expect(confirm).toContainText("choose Trust key");
    await expect(confirm).toContainText("check that it arrived");
    await confirm.getByRole("button", { name: "Done" }).click();
    await expect(settings.getByLabel("Backend log", { exact: true })).toBeVisible();
    await expect(settings.getByTestId("link-refused")).toBeHidden();
  });
}

for (const width of [390, 1280]) {
  test(`a link the command node repaired by itself is told once at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/machines-settings?repaired&machineName=Shed");
    const notice = page.getByRole("listitem").filter({ hasText: "The link to Shed was repaired" });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("nothing for you to do");
    await expect(page.getByRole("button", { name: /^Repair link to/ })).toHaveCount(0);
    await expect
      .poll(async () => {
        const box = (await notice.boundingBox())!;
        return box.x >= 0 && box.x + box.width <= width && box.y + box.height <= 900;
      })
      .toBe(true);
    // Nothing else keeps it, so it waits to be read.
    await notice.getByRole("button", { name: "OK" }).click();
    await expect(notice).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("machine-row").first()).toBeVisible();
    await expect(notice).toHaveCount(0);
  });
}

for (const width of [390, 1280]) {
  test(`a repaired link that is refused again is not told as working at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/machines-settings?repaired&refused&machineName=Shed");
    const notice = page
      .getByRole("listitem")
      .filter({ hasText: "The link to Shed needs repair again" });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("Settings → Machines");
    await expect(notice).not.toContainText("nothing for you to do");
    await expect(page.getByRole("button", { name: /^Repair link to/ })).toBeVisible();
    await expect
      .poll(async () => {
        const box = (await notice.boundingBox())!;
        return box.x >= 0 && box.x + box.width <= width && box.y + box.height <= 900;
      })
      .toBe(true);
    await notice.getByRole("button", { name: "OK" }).click();
    await expect(notice).toHaveCount(0);
  });
}
