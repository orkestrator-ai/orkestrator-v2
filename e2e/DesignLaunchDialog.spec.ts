import { expect, test } from "@playwright/test";

test("keeps sm gutters and caps the launch dialog at 42rem", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "desktop project only");
  await page.setViewportSize({ width: 640, height: 900 });
  await page.goto("/design-launch");

  await page.getByRole("button", { name: "New design workspace" }).click();
  const dialog = page.getByRole("dialog", { name: "Design workspace" });
  await expect(dialog).toBeVisible();

  const narrowBox = await dialog.boundingBox();
  expect(narrowBox).not.toBeNull();
  expect(narrowBox!.x).toBe(16);
  expect(narrowBox!.width).toBe(608);

  await page.setViewportSize({ width: 1024, height: 900 });
  const wideBox = await dialog.boundingBox();
  expect(wideBox).not.toBeNull();
  expect(wideBox!.width).toBe(672);
  expect(wideBox!.x).toBe(176);
});

test("opens from the keyboard with New design and Open design modes", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "desktop project only");
  await page.goto("/design-launch");

  const entry = page.getByRole("button", { name: "New design workspace" });
  await entry.focus();
  await expect(entry).toBeFocused();
  await page.keyboard.press("Enter");

  const dialog = page.getByRole("dialog", { name: "Design workspace" });
  await expect(dialog).toBeVisible();
  for (const mode of ["New design", "Open design", "Saved designs"])
    await expect(dialog.getByRole("tab", { name: mode })).toBeVisible();
  await expect(dialog.getByRole("region", { name: "Design readiness" })).toHaveCount(0);

  // The draft brief survives switching modes.
  await dialog.getByRole("textbox", { name: "Design brief" }).fill("A calmer checkout");
  await dialog.getByRole("tab", { name: "Open design" }).click();
  await expect(dialog.getByRole("button", { name: "Choose .orkdes file…" })).toBeVisible();
  await dialog.getByRole("tab", { name: "New design" }).click();
  await expect(dialog.getByRole("textbox", { name: "Design brief" })).toHaveValue(
    "A calmer checkout",
  );
});

test("pasted image removal stays visible without hover at desktop and touch viewports", async ({
  page,
}, testInfo) => {
  await page.goto("/design-launch");
  await page.getByRole("button", { name: "New design workspace" }).click();
  const prompt = page.getByRole("textbox", { name: "Design brief" });
  await prompt.focus();
  await prompt.evaluate((element) => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHhoAAAAASUVORK5CYII=";
    const bytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "shot.png", { type: "image/png" }));
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  const remove = page.getByRole("button", {
    name: /^Remove clipboard-.*\.png$/,
  });
  await expect(remove).toBeVisible();
  await expect(remove).toHaveCSS("opacity", "1");
  if (testInfo.project.name === "mobile-chromium") {
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await remove.tap();
  } else {
    await remove.focus();
    await expect(remove).toBeFocused();
    await page.keyboard.press("Enter");
  }
  await expect(page.getByRole("list", { name: "Attached images" })).toHaveCount(0);
});

test("old backends show upgrade guidance and recover with Check again", async ({
  page,
}, testInfo) => {
  await page.goto("/design-launch");
  await page.evaluate(() => {
    const original = window.orkestrator!.invoke;
    window.orkestrator!.invoke = async (command, args) => {
      if (command === "design_capabilities")
        throw new Error("Unknown backend command: design_capabilities");
      return original(command, args);
    };
    Object.assign(window, {
      restoreDesignBackend: () => {
        window.orkestrator!.invoke = original;
      },
    });
  });
  await page.getByRole("button", { name: "New design workspace" }).click();
  const dialog = page.getByRole("dialog", { name: "Design workspace" });
  const create = dialog.getByRole("button", { name: "Create design workspace" });
  await expect(
    dialog.getByText("This backend is too old for the design canvas. Update it to continue."),
  ).toBeVisible();
  await expect(dialog.getByText(/Reconnect to the backend/)).toHaveCount(0);
  await expect(create).toBeDisabled();
  await page.screenshot({
    path: `output/visual-previews/design-upgrade-${testInfo.project.name}.png`,
  });
  await page.evaluate(() => {
    (window as unknown as { restoreDesignBackend: () => void }).restoreDesignBackend();
  });
  await dialog.getByRole("button", { name: "Check again" }).click();
  await expect(create).toBeEnabled();
  await expect(dialog.getByText(/too old/)).toHaveCount(0);
  await page.screenshot({
    path: `output/visual-previews/design-upgraded-${testInfo.project.name}.png`,
  });
  await page.reload();
  await page.getByRole("button", { name: "New design workspace" }).click();
  await expect(create).toBeEnabled();
});

test("Saved designs recovers interrupted launches and retries only the association", async ({
  page,
}, info) => {
  await page.goto("/design-launch");
  await page.reload();
  await page.evaluate(() => {
    const original = window.orkestrator!.invoke;
    let repaired = false;
    const requestId = "00000000-0000-4000-8000-000000000001";
    const op = {
      requestId,
      operationId: "op",
      revision: 2,
      state: "partial",
      stage: "link-session",
      canvasId: "cb1541ff",
      frameId: null,
      tabId: "agent",
      linkId: null,
      agent: "claude",
      actions: ["open", "retry-link"],
    };
    window.orkestrator!.invoke = async <T>(name: string, args?: unknown) => {
      if (name === "design_get_launch")
        return {
          installationId: "node",
          namespace: "ns",
          more: false,
          operations: repaired
            ? []
            : [
                op,
                {
                  ...op,
                  operationId: "op2",
                  canvasId: "def456ab",
                  stage: "queue-uncertain",
                  actions: ["open"],
                },
                {
                  ...op,
                  operationId: "op3",
                  canvasId: "ad123456",
                  stage: "create-document",
                  state: "running",
                  actions: ["refresh"],
                },
                {
                  ...op,
                  operationId: "op4",
                  canvasId: null,
                  state: "interrupted",
                  stage: "reserve",
                  actions: [],
                },
              ],
        } as T;
      if (name === "design_retry_link" && (args as { requestId: string }).requestId === requestId) {
        repaired = true;
        return {
          ...op,
          revision: 3,
          state: "succeeded",
          stage: "completed",
          actions: ["open"],
        } as T;
      }
      return original<T>(name, args as Record<string, unknown>);
    };
  });
  await page.getByRole("button", { name: "New design workspace" }).click();
  await page.getByRole("tab", { name: "Saved designs" }).click();
  const dialog = page.getByRole("dialog", { name: "Design workspace" });
  const retry = dialog.getByRole("button", { name: "Retry link" });
  await expect(retry).toBeVisible();
  await retry.focus();
  await dialog.screenshot({
    path: `output/visual-previews/design-recovery-expanded-${info.project.name}.png`,
  });
  await retry.press("Enter");
  await expect(retry).toHaveCount(0);
  await dialog.screenshot({
    path: `output/visual-previews/design-repaired-expanded-${info.project.name}.png`,
  });
});

test("an unconfirmed launch offers a read without another submission", async ({ page }, info) => {
  await page.goto("/design-launch");
  await page.evaluate(() => {
    const original = window.orkestrator!.invoke;
    let launches = 0;
    window.orkestrator!.invoke = async <T>(name: string, args?: unknown) => {
      if (name === "design_launch") {
        launches++;
        throw new Error("Lost reply");
      }
      const requestId = (args as { requestId?: string } | undefined)?.requestId;
      if (name === "design_get_launch" && launches === 1 && requestId) {
        const count = Number(document.body.dataset.lookups ?? 0) + 1;
        document.body.dataset.lookups = String(count);
        // The backend admitted the request and is still creating it.
        return {
          installationId: "fixture",
          namespace: "ns",
          more: false,
          operations: [
            {
              requestId,
              operationId: "op",
              revision: 2,
              state: "running",
              stage: "create-document",
              canvasId: null,
              frameId: null,
              tabId: null,
              linkId: null,
              agent: "claude",
              actions: ["refresh"],
            },
          ],
        } as T;
      }
      return original<T>(name, args as Record<string, unknown>);
    };
  });
  await page.getByRole("button", { name: "New design workspace" }).click();
  const dialog = page.getByRole("dialog", { name: "Design workspace" });
  await dialog.getByRole("button", { name: "Create design workspace" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Launch not confirmed");
  await dialog.getByRole("button", { name: "Check launch" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-lookups", "2");
  await dialog.screenshot({
    path: `output/visual-previews/design-check-launch-${info.project.name}.png`,
  });
  await dialog.getByRole("button", { name: "Start a separate design" }).click();
  await expect(dialog.getByRole("button", { name: "Create design workspace" })).toBeEnabled();
});

test("Saved designs keeps an observed launch openable and pages through older launches", async ({
  page,
}, info) => {
  await page.goto("/design-launch");
  await page.evaluate(() => {
    const original = window.orkestrator!.invoke;
    const launch = (index: number, overrides: Record<string, unknown> = {}) => ({
      requestId: `00000000-0000-4000-8000-00000000000${index}`,
      operationId: `op${index}`,
      revision: 2,
      state: "interrupted",
      stage: "create-document",
      canvasId: `c${index}aaaaaaa`,
      frameId: null,
      tabId: null,
      linkId: null,
      agent: null,
      actions: ["open"],
      ...overrides,
    });
    window.orkestrator!.invoke = async <T>(name: string, args?: unknown) => {
      if (name === "design_get_launch") {
        const before = (args as { before?: string } | undefined)?.before;
        if (before) {
          document.body.dataset.before = before;
          return {
            installationId: "node",
            namespace: "ns",
            more: false,
            operations: [launch(3)],
          } as T;
        }
        // Another client's launch, finished once the test says so.
        const done = document.body.dataset.complete === "1";
        return {
          installationId: "node",
          namespace: "ns",
          more: true,
          operations: [
            launch(1, {
              state: done ? "succeeded" : "running",
              stage: done ? "completed" : "create-document",
              actions: done ? ["open"] : ["refresh"],
            }),
            launch(2),
          ],
        } as T;
      }
      return original<T>(name, args as Record<string, unknown>);
    };
  });
  await page.getByRole("button", { name: "New design workspace" }).click();
  await page.getByRole("tab", { name: "Saved designs" }).click();
  const dialog = page.getByRole("dialog", { name: "Design workspace" });
  const observed = dialog.getByRole("status").filter({ hasText: "Design c1aaaaaa" });
  await expect(observed).toContainText("Creating workspace");
  await page.evaluate(() => {
    document.body.dataset.complete = "1";
  });
  await expect(observed).toContainText("Workspace ready");
  await expect(observed.getByRole("button", { name: "Open design" })).toBeVisible();
  await dialog.screenshot({
    path: `output/visual-previews/design-observed-ready-${info.project.name}.png`,
  });
  await dialog.getByRole("button", { name: "Older launches" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-before", "op2");
  await expect(dialog.getByRole("status").filter({ hasText: "Design c3aaaaaa" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Older launches" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Latest launches" }).click();
  await expect(dialog.getByRole("status").filter({ hasText: "Design c2aaaaaa" })).toBeVisible();
});
