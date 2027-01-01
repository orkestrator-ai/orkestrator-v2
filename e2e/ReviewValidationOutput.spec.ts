import { expect, test, type Page } from "@playwright/test";

const longValidationCommand =
  "mise run test:logged -- --name review-validation-output -- bun test ./apps/web/src/components/review/ReviewValidationStatus.test.tsx --parallel=1 --only-failures";

function validationRow(page: Page, command: string) {
  return page
    .getByRole("button", { name: `View terminal output for ${command}` })
    .locator("xpath=ancestor::tr");
}

test("terminal output title and long command stay inside the dialog and are centered", async ({
  page,
}) => {
  await page.goto("/review-validation-output");
  await page
    .getByRole("button", { name: `View terminal output for ${longValidationCommand}` })
    .click();

  const dialog = page.getByRole("dialog", { name: "Terminal output" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(longValidationCommand)).toBeVisible();

  const layout = await dialog.evaluate((element) => {
    const dialogElement = element as HTMLElement;
    const header = dialogElement.querySelector("[data-slot='dialog-header']");
    const title = dialogElement.querySelector("[data-slot='dialog-title']");
    const command = dialogElement.querySelector("[data-slot='dialog-description']");
    const close = dialogElement.querySelector('[data-slot="dialog-close"]');
    const refresh = dialogElement.querySelector('[aria-label="Refresh terminal output"]');
    const copy = dialogElement.querySelector('[aria-label="Copy terminal output"]');
    if (
      !(header instanceof HTMLElement) ||
      !(title instanceof HTMLElement) ||
      !(command instanceof HTMLElement) ||
      !(close instanceof HTMLElement) ||
      !(refresh instanceof HTMLElement) ||
      !(copy instanceof HTMLElement)
    ) {
      throw new Error("Missing terminal output chrome");
    }

    const textRects = (target: Node) => {
      const range = document.createRange();
      range.selectNodeContents(target);
      return Array.from(range.getClientRects());
    };
    const centerOffset = (left: number, right: number, container: DOMRect) =>
      Math.abs((left + right) / 2 - (container.left + container.right) / 2);
    const overlaps = (left: DOMRect, right: DOMRect) =>
      left.left < right.right &&
      left.right > right.left &&
      left.top < right.bottom &&
      left.bottom > right.top;

    const dialogRect = dialogElement.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const titleTextNode = Array.from(title.childNodes).find(
      (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
    );
    const titleTextRect = titleTextNode ? textRects(titleTextNode)[0] : undefined;
    const titleIconRect = title.querySelector("svg")?.getBoundingClientRect();
    const commandRects = textRects(command);
    const closeRect = close.getBoundingClientRect();
    const refreshRect = refresh.getBoundingClientRect();
    const copyRect = copy.getBoundingClientRect();
    if (!titleTextRect || !titleIconRect || commandRects.length === 0) {
      throw new Error("Missing terminal output text fragments");
    }

    const titleRun = {
      left: Math.min(titleIconRect.left, titleTextRect.left),
      right: Math.max(titleIconRect.right, titleTextRect.right),
      top: Math.min(titleIconRect.top, titleTextRect.top),
      bottom: Math.max(titleIconRect.bottom, titleTextRect.bottom),
    } as DOMRect;

    return {
      headerLeft: headerRect.left,
      headerRight: headerRect.right,
      headerTop: headerRect.top,
      dialogLeft: dialogRect.left,
      dialogRight: dialogRect.right,
      dialogTop: dialogRect.top,
      titleCenterOffset: centerOffset(titleRun.left, titleRun.right, dialogRect),
      commandLineCenterOffsets: commandRects.map((rect) =>
        centerOffset(rect.left, rect.right, dialogRect),
      ),
      commandLinesInsideDialog: commandRects.every(
        (rect) => rect.left >= dialogRect.left && rect.right <= dialogRect.right,
      ),
      commandText: command.textContent,
      closeOverlapsTitle: overlaps(closeRect, titleRun),
      closeOverlapsCommand: commandRects.some((rect) => overlaps(closeRect, rect)),
      closeOverlapsRefresh: overlaps(closeRect, refreshRect),
      closeOverlapsCopy: overlaps(closeRect, copyRect),
    };
  });

  expect(layout.headerLeft).toBeGreaterThanOrEqual(layout.dialogLeft);
  expect(layout.headerRight).toBeLessThanOrEqual(layout.dialogRight);
  expect(layout.headerTop).toBeGreaterThanOrEqual(layout.dialogTop);
  expect(layout.titleCenterOffset).toBeLessThan(12);
  expect(Math.max(...layout.commandLineCenterOffsets)).toBeLessThan(12);
  expect(layout.commandLinesInsideDialog).toBe(true);
  expect(layout.commandText).toBe(longValidationCommand);
  expect(layout.closeOverlapsTitle).toBe(false);
  expect(layout.closeOverlapsCommand).toBe(false);
  expect(layout.closeOverlapsRefresh).toBe(false);
  expect(layout.closeOverlapsCopy).toBe(false);
});

test("validation run and queue times share columns across mixed rows", async ({ page }) => {
  await page.goto("/review-validation-output");

  const list = page.getByRole("table", { name: "Validation commands" });
  await expect(list).toBeVisible();
  await expect(list.getByRole("columnheader")).toHaveText([
    "Command",
    "Status",
    "Duration",
    "Queued",
    "Output",
  ]);

  const alignment = await list.evaluate((element) => {
    const rows = Array.from(element.querySelectorAll("tbody tr"));
    const elapsed = rows.map((row) => row.querySelector("[data-slot='validation-elapsed']"));
    const queued = rows.map((row) => row.querySelector("[data-slot='validation-queued']"));
    if (
      elapsed.some((cell) => !(cell instanceof HTMLElement)) ||
      queued.some((cell) => !(cell instanceof HTMLElement))
    ) {
      throw new Error("Missing validation time cells");
    }

    const lefts = (cells: HTMLElement[]) =>
      Array.from(new Set(cells.map((cell) => Math.round(cell.getBoundingClientRect().left))));
    const rights = (cells: HTMLElement[]) =>
      Array.from(new Set(cells.map((cell) => Math.round(cell.getBoundingClientRect().right))));

    return {
      rowCount: rows.length,
      rowBorders: rows.slice(0, -1).map((row) => getComputedStyle(row).borderBottomWidth),
      columnBorders: Array.from(rows[0]!.querySelectorAll("td"))
        .slice(0, -1)
        .map((cell) => getComputedStyle(cell).borderRightWidth),
      elapsedLefts: lefts(elapsed as HTMLElement[]),
      elapsedRights: rights(elapsed as HTMLElement[]),
      queuedLefts: lefts(queued as HTMLElement[]),
      queuedRights: rights(queued as HTMLElement[]),
      elapsedValues: elapsed.map((cell) => cell?.textContent ?? ""),
      queuedValues: queued.map((cell) => cell?.textContent ?? ""),
    };
  });

  expect(alignment.rowCount).toBeGreaterThan(1);
  expect(alignment.rowBorders.every((width) => parseFloat(width) > 0)).toBe(true);
  expect(alignment.columnBorders.every((width) => parseFloat(width) > 0)).toBe(true);
  expect(alignment.elapsedValues).toContain("46.2s");
  expect(alignment.elapsedValues).toContain("2.3s");
  expect(alignment.queuedValues).toContain("2.0s");
  expect(alignment.queuedValues).toContain("");
  expect(alignment.elapsedLefts).toEqual([alignment.elapsedLefts[0]]);
  expect(alignment.elapsedRights).toEqual([alignment.elapsedRights[0]]);
  expect(alignment.queuedLefts).toEqual([alignment.queuedLefts[0]]);
  expect(alignment.queuedRights).toEqual([alignment.queuedRights[0]]);
});

test("long times read in minutes or hours and fit their columns", async ({ page }, testInfo) => {
  await page.goto("/review-validation-output?long-times");
  const table = page.getByRole("table", { name: "Validation commands" });
  await expect(table).toBeVisible();
  await page.screenshot({
    path: `output/visual-previews/validation-long-times-${testInfo.project.name}.png`,
  });

  await expect(
    page.getByText("Discovery and snapshot: 1m 1s. Validation: 1h 6m. Packaging: 0.2s."),
  ).toBeVisible();
  await expect(table.locator("[data-slot='validation-elapsed']")).toHaveText([
    "1h 6m",
    "13m 2s",
    "1m 0s",
    "1h 0m",
    "0.9s",
    "17h 23m",
  ]);
  await expect(table.locator("[data-slot='validation-queued']")).toHaveText([
    "13m 2s",
    "17h 23m",
    "",
    "",
    "",
    "1.2s",
  ]);
  const lines = await table
    .locator("[data-slot='validation-elapsed'], [data-slot='validation-queued']")
    .evaluateAll((cells) =>
      cells.map((cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
      }),
    );
  expect(Math.max(...lines)).toBe(1);
});

test("limited rows keep their column alignment and visible separation", async ({ page }) => {
  await page.goto("/review-validation-output");

  const row = validationRow(page, "mise run buildworld");
  const limitation = row.locator("[data-slot='validation-limitation']");
  await expect(limitation).toContainText("Build runner was unavailable.");

  const layout = await row.evaluate((element) => {
    const command = element.querySelector("code");
    const limitationElement = element.querySelector("[data-slot='validation-limitation']");
    if (!(command instanceof HTMLElement) || !(limitationElement instanceof HTMLElement)) {
      throw new Error("Missing limited validation row content");
    }

    const commandRect = command.getBoundingClientRect();
    const limitationRect = limitationElement.getBoundingClientRect();
    return {
      leftOffset: Math.abs(limitationRect.left - commandRect.left),
      verticalGap: limitationRect.top - commandRect.bottom,
    };
  });

  expect(layout.leftOffset).toBeLessThan(1);
  expect(layout.verticalGap).toBeGreaterThanOrEqual(3);
});

test("the mobile validation table scrolls within its container and keeps commands readable", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile-chromium", "mobile layout only");
  await page.goto("/review-validation-output");

  const list = page.getByRole("table", { name: "Validation commands" });
  const queuedRow = validationRow(page, "mise run typecheck");
  const queuedStatus = queuedRow.locator("[data-slot='validation-status']");
  await expect(queuedStatus).toHaveText("waiting for capacity");

  const statusLayout = await queuedStatus
    .locator("[data-slot='validation-status-label']")
    .evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const textRects = Array.from(range.getClientRects());
      const style = getComputedStyle(element);
      return {
        contentWidth: element.getBoundingClientRect().width,
        lineCount: textRects.length,
        textWidth: Math.max(...textRects.map((rect) => rect.width)),
        whiteSpace: style.whiteSpace,
      };
    });

  const containment = await list.evaluate((element) => {
    const listRect = element.getBoundingClientRect();
    const rows = Array.from(element.querySelectorAll("tbody tr"));
    const commands = rows.map((row) => row.querySelector("code"));
    if (commands.some((command) => !(command instanceof HTMLElement))) {
      throw new Error("Missing validation command cells");
    }

    return {
      containerInsideViewport:
        element.parentElement!.getBoundingClientRect().left >= 0 &&
        element.parentElement!.getBoundingClientRect().right <= window.innerWidth,
      scrollable:
        getComputedStyle(element.parentElement!).overflowX === "auto" &&
        element.parentElement!.scrollWidth > element.parentElement!.clientWidth,
      rowsInsideList: rows.every((row) => {
        const rect = row.getBoundingClientRect();
        return rect.left >= listRect.left && rect.right <= listRect.right;
      }),
      commandWidths: commands.map(
        (command) => command?.parentElement?.getBoundingClientRect().width ?? 0,
      ),
      overflowWidths: [element, ...rows].map((target) => target.scrollWidth - target.clientWidth),
    };
  });

  expect(containment.containerInsideViewport).toBe(true);
  expect(containment.scrollable).toBe(true);
  expect(containment.rowsInsideList).toBe(true);
  expect(Math.min(...containment.commandWidths)).toBeGreaterThan(100);
  expect(Math.max(...containment.overflowWidths)).toBeLessThanOrEqual(1);
  expect(statusLayout.whiteSpace).toBe("nowrap");
  expect(statusLayout.lineCount).toBe(1);
  expect(statusLayout.contentWidth).toBeGreaterThanOrEqual(statusLayout.textWidth);
});

test("one command can be stopped without opening output or hiding the other rows", async ({
  page,
}) => {
  await page.goto("/review-validation-output");
  await page.getByRole("button", { name: "Show running validation" }).click();
  const row = validationRow(page, "mise run typecheck");
  const stop = row.getByRole("button", { name: "Stop mise run typecheck" });
  await expect(stop).toBeVisible();
  if (page.viewportSize()!.width < 600) {
    const withinCell = await row.locator("[data-slot='validation-status']").evaluate((cell) => {
      const control = cell.querySelector("button")!;
      const cellRect = cell.getBoundingClientRect();
      const controlRect = control.getBoundingClientRect();
      return controlRect.left >= cellRect.left && controlRect.right <= cellRect.right;
    });
    expect(withinCell).toBe(true);
  }
  await stop.click();
  await expect(stop).toBeDisabled();
  await expect(row.locator("[data-slot='validation-status-label']")).toHaveText("stopping");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(validationRow(page, "mise run lintfix")).toBeVisible();
  await page.getByRole("button", { name: "Settle stopped command" }).click();
  await expect(row.locator("[data-slot='validation-status-label']")).toHaveText("incomplete");
  await expect(stop).toHaveCount(0);
});

test("a command waiting for capacity can be run now without opening output", async ({ page }) => {
  await page.goto("/review-validation-output");
  await page.getByRole("button", { name: "Show running validation" }).click();
  const row = validationRow(page, "mise run typecheck");
  const label = row.locator("[data-slot='validation-status-label']");
  const runNow = row.getByRole("button", { name: "Run mise run typecheck now" });
  await expect(label).toHaveText("waiting for capacity");
  await expect(runNow).toBeVisible();
  // Settled rows offer no run control.
  await expect(
    validationRow(page, "mise run lintfix").getByRole("button", { name: /^Run / }),
  ).toHaveCount(0);
  await runNow.click();
  await expect(runNow).toBeDisabled();
  await expect(label).toHaveText("starting");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Acknowledge queued command" }).click();
  await expect(label).toHaveText("waiting for capacity");
  await expect(runNow).toBeEnabled();
  await runNow.click();
  await page.getByRole("button", { name: "Start queued command" }).click();
  await expect(label).toHaveText("running");
  await expect(runNow).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Stop mise run typecheck" })).toBeVisible();
});

for (const width of [320, 390]) {
  test(`mobile queued status and stop control fit together at ${width}px after reload`, async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-chromium", "mobile layout only");
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/review-validation-output");
    await page.reload();
    await page.getByRole("button", { name: "Show running validation" }).click();

    const row = validationRow(page, "mise run typecheck");
    const status = row.locator("[data-slot='validation-status']");
    const label = status.locator("[data-slot='validation-status-label']");
    const stop = row.getByRole("button", { name: "Stop mise run typecheck" });
    const runNow = row.getByRole("button", { name: "Run mise run typecheck now" });
    await expect(label).toHaveText("waiting for capacity");
    await status.scrollIntoViewIfNeeded();
    await expect(label).toBeInViewport({ ratio: 1 });
    await expect(runNow).toBeInViewport({ ratio: 1 });
    await expect(stop).toBeInViewport({ ratio: 1 });

    const layout = await status.evaluate((cell) => {
      const labelElement = cell.querySelector("[data-slot='validation-status-label']")!;
      // Run now, then stop: both sit beside the label inside the cell.
      const controls = Array.from(cell.querySelectorAll("button")).map((control) =>
        control.getBoundingClientRect(),
      );
      const range = document.createRange();
      range.selectNodeContents(labelElement);
      const textRects = Array.from(range.getClientRects());
      const cellRect = cell.getBoundingClientRect();
      return {
        controlCount: controls.length,
        lineCount: textRects.length,
        textInsideCell: textRects.every(
          (rect) => rect.left >= cellRect.left && rect.right <= cellRect.right,
        ),
        textControlGap: controls[0]!.left - Math.max(...textRects.map((rect) => rect.right)),
        controlInsideCell: controls.every(
          (rect) => rect.left >= cellRect.left && rect.right <= cellRect.right,
        ),
        documentOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    expect(layout.controlCount).toBe(2);
    expect(layout.lineCount).toBe(1);
    expect(layout.textInsideCell).toBe(true);
    expect(layout.textControlGap).toBeGreaterThanOrEqual(4);
    expect(layout.controlInsideCell).toBe(true);
    expect(layout.documentOverflow).toBeLessThanOrEqual(1);

    await stop.click();
    await expect(stop).toBeDisabled();
    await expect(label).toHaveText("stopping");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
}

test("queue diagnostics rehydrate after an inactive view and clear on completion", async ({
  page,
}) => {
  await page.goto("/review-validation-output");
  const row = validationRow(page, "mise run typecheck");
  await expect(row.locator("[data-slot='validation-queue-reason']")).toContainText("2/8 slots");
  await page.getByRole("button", { name: "Hide validation", exact: true }).click();
  await expect(row).toHaveCount(0);
  await page.getByRole("button", { name: "Show validation", exact: true }).click();
  await expect(row.locator("[data-slot='validation-queue-reason']")).toContainText(
    "exclusive resource",
  );
  await page.getByRole("button", { name: "Hide validation", exact: true }).click();
  await page.getByRole("button", { name: "Complete background validation" }).click();
  await page.getByRole("button", { name: "Show validation", exact: true }).click();
  await expect(row.locator("[data-slot='validation-status']")).toHaveText("passed");
  await expect(row.locator("[data-slot='validation-queue-reason']")).toHaveCount(0);
  await expect(row.locator("[data-slot='validation-queued']")).toHaveText("4.0s");
});
