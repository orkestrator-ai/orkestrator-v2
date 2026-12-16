import { expect, test, type Page } from "@playwright/test";

const viewers = [
  { viewer: "source", trigger: "Expand source", title: "Expanded source", cap: 1024 },
  { viewer: "file", trigger: "Preview file: fixture.txt (Text)", title: "fixture.txt", cap: 1024 },
  { viewer: "gallery", trigger: "Open gallery", title: "Image preview: Width fixture", cap: 1536 },
  { viewer: "mermaid", trigger: "Expand diagram", title: "Mermaid diagram", cap: 1280 },
  { viewer: "table", trigger: "Expand table", title: "Table", cap: 1440 },
];

for (const { viewer, trigger, title, cap } of viewers) {
  test(`${viewer} viewer preserves its expanded width inside the viewport`, async ({ page }) => {
    const viewport = page.viewportSize()!;
    // The normal desktop catches a fallback to the default 32rem cap. A wider
    // desktop also checks each viewer's explicit cap instead of just its gutter.
    const widths = viewport.width >= 640 ? [viewport.width, 1920] : [viewport.width];
    for (const width of widths) {
      await page.setViewportSize({ ...viewport, width });
      await page.goto(`/expanded-viewers?viewer=${viewer}`);
      await page.getByRole("button", { name: trigger, exact: true }).click();
      const dialog = page.getByRole("dialog", { name: title, exact: true });
      await expect(dialog).toBeVisible();
      const expectedWidth = Math.min(cap, width - 32);
      // Opening zoom changes the bounding box while the element is visible.
      await expect
        .poll(async () => (await dialog.boundingBox())?.width)
        .toBeCloseTo(expectedWidth, 1);
      const box = (await dialog.boundingBox())!;
      expect(box.x).toBeCloseTo((width - expectedWidth) / 2, 1);
      expect(box.x + box.width).toBeLessThanOrEqual(width - 16);
      expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    }
  });
}

test("CSV copy pastes an HTML table with intact cells and whitespace", async ({
  browserName,
  context,
  page,
}) => {
  if (browserName === "chromium") {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  } else if (browserName === "webkit") {
    await context.grantPermissions(["clipboard-read"]);
  }
  await page.goto("/expanded-viewers?viewer=table");
  const copy = page.getByRole("button", { name: "Copy as CSV", exact: true });
  await expect(copy).toBeVisible();
  await page.locator("main").evaluate((main) => {
    const pasteTarget = document.createElement("div");
    pasteTarget.contentEditable = "true";
    pasteTarget.style.minHeight = "24px";
    pasteTarget.setAttribute("role", "textbox");
    pasteTarget.setAttribute("aria-label", "Paste destination");
    pasteTarget.addEventListener("paste", (event) => {
      if (!event.clipboardData) return;
      pasteTarget.dataset.csv = event.clipboardData.getData("text/plain");
    });
    main.append(pasteTarget);
  });
  await copy.click();
  await expect(page.getByText("Copied table as CSV", { exact: true })).toBeVisible();
  if (browserName === "webkit") {
    expect(await page.evaluate(async () => (await navigator.clipboard.read())[0]?.types)).toEqual([
      "text/html",
      "text/plain",
    ]);
  }
  const destination = page.getByRole("textbox", { name: "Paste destination" });
  await expect(destination).toBeVisible();
  await destination.press("ControlOrMeta+V");
  await expect(destination.getByRole("cell")).toHaveCount(2);
  const cells = destination.getByRole("cell");
  expect(await cells.allTextContents()).toEqual(["Old  Town, UK\tEast", "Contents"]);
  expect(await cells.first().innerText()).toBe("Old  Town, UK\tEast");
  expect((await destination.getAttribute("data-csv"))?.replaceAll("\r\n", "\n")).toBe(
    'Name,Value\n"Old  Town, UK\tEast",Contents\n',
  );
});

type WheelInit = Pick<WheelEventInit, "ctrlKey" | "metaKey" | "deltaX" | "deltaY">;

async function openGallery(page: Page, image?: "tall") {
  await page.goto(`/expanded-viewers?viewer=gallery${image ? `&image=${image}` : ""}`);
  await page.getByRole("button", { name: "Open gallery" }).click();
  const dialog = page.getByRole("dialog");
  const stageImage = dialog.getByRole("img");
  await expect(dialog).toContainText(image === "tall" ? "400 × 20000" : "1600 × 800");
  await dialog.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((animation) => animation.finished));
  });
  // Dispatches each event in turn; true only when every one was cancelled.
  const wheelAt = (point: { clientX: number; clientY: number }, ...inits: WheelInit[]) =>
    stageImage.evaluate(
      (el, events) =>
        events
          .map((init) => el.dispatchEvent(new WheelEvent("wheel", init)))
          .every((allowed) => !allowed),
      inits.map((init) => ({ bubbles: true, cancelable: true, ...point, ...init })),
    );
  return { dialog, image: stageImage, wheelAt };
}

// Trackpads report a pinch as many small Ctrl+wheel deltas.
function pinchDeltas(factor: number, events = 8): WheelInit[] {
  return Array.from({ length: events }, () => ({
    ctrlKey: true,
    deltaY: (-100 * Math.log(factor)) / events,
  }));
}

test("gallery pinches around the cursor, pans on both axes and resets to fit", async ({ page }) => {
  const { dialog, image, wheelAt } = await openGallery(page);
  const before = (await image.boundingBox())!;
  const clientX = Math.round(before.x + before.width / 4);
  const clientY = Math.round(before.y + before.height / 3);
  const wheel = (...inits: WheelInit[]) => wheelAt({ clientX, clientY }, ...inits);
  expect(await wheel(...pinchDeltas(2))).toBe(true);
  await expect
    .poll(async () => (await image.boundingBox())?.width)
    .toBeCloseTo(before.width * 2, 0);
  const enlarged = (await image.boundingBox())!;
  expect(enlarged.x).toBeCloseTo(2 * before.x - clientX, 0);
  expect(enlarged.y).toBeCloseTo(2 * before.y - clientY, 0);
  expect(await wheel({ deltaX: 24, deltaY: -14 })).toBe(true);
  await expect.poll(async () => (await image.boundingBox())?.x).toBeCloseTo(enlarged.x - 24, 0);
  const panned = (await image.boundingBox())!;
  expect(panned.y).toBeCloseTo(enlarged.y + 14, 0);
  expect(panned.width).toBe(enlarged.width);
  expect(await wheel(...pinchDeltas(0.5))).toBe(true);
  await expect.poll(async () => (await image.boundingBox())?.width).toBeCloseTo(before.width, 0);
  expect(await wheel({ deltaX: 10000, deltaY: 10000 })).toBe(true);
  await expect.poll(async () => (await image.boundingBox())!.x).toBeLessThan(0);
  await expect(image).toBeInViewport();
  await dialog.getByRole("button", { name: "Fit to window" }).click();
  await expect.poll(() => image.boundingBox()).toEqual(before);

  // A two-finger swipe can also start directly from fit.
  expect(await wheel({ deltaX: -12, deltaY: 18 })).toBe(true);
  await expect.poll(async () => (await image.boundingBox())?.x).toBeCloseTo(before.x + 12, 0);
  expect((await image.boundingBox())!.width).toBeCloseTo(before.width, 0);
  // Safari gives cumulative scale, including when several changes arrive in one frame.
  await image.evaluate(
    (el, point) => {
      for (const scale of [1, 1.5, 2]) {
        const event = new MouseEvent(scale === 1 ? "gesturestart" : "gesturechange", {
          bubbles: true,
          cancelable: true,
          ...point,
        });
        el.dispatchEvent(Object.assign(event, { scale }));
      }
    },
    { clientX, clientY },
  );
  await expect
    .poll(async () => (await image.boundingBox())?.width)
    .toBeCloseTo(before.width * 2, 0);
  await page.keyboard.press("0");
  await expect.poll(() => image.boundingBox()).toEqual(before);

  // A mouse-wheel notch with Ctrl or Command zooms one toolbar step, not 2.7×.
  expect(await wheel({ ctrlKey: true, deltaY: -100 })).toBe(true);
  await expect
    .poll(async () => (await image.boundingBox())?.width)
    .toBeCloseTo(before.width * 1.25, 0);
  expect(await wheel({ metaKey: true, deltaY: 120 })).toBe(true);
  await expect.poll(async () => (await image.boundingBox())?.width).toBeCloseTo(before.width, 0);
});

test("gallery wheel movement during a held drag survives the next pointer move", async ({
  page,
}) => {
  const { image, wheelAt } = await openGallery(page);
  const fit = (await image.boundingBox())!;
  const clientX = Math.round(fit.x + fit.width / 2);
  const clientY = Math.round(fit.y + fit.height / 2);
  // Zoom in first: dragging pans only in free mode.
  expect(await wheelAt({ clientX, clientY }, ...pinchDeltas(2))).toBe(true);
  await expect.poll(async () => (await image.boundingBox())?.width).toBeCloseTo(fit.width * 2, 0);
  const start = (await image.boundingBox())!;
  await page.mouse.move(clientX, clientY);
  await page.mouse.down();
  await page.mouse.move(clientX + 5, clientY);
  await expect.poll(async () => (await image.boundingBox())?.x).toBeCloseTo(start.x + 5, 0);
  expect(await wheelAt({ clientX: clientX + 5, clientY }, { deltaX: 24, deltaY: 0 })).toBe(true);
  await expect.poll(async () => (await image.boundingBox())?.x).toBeCloseTo(start.x - 19, 0);
  await page.mouse.move(clientX + 6, clientY);
  await expect.poll(async () => (await image.boundingBox())?.x).toBeCloseTo(start.x - 18, 0);
  await page.mouse.up();
  expect((await image.boundingBox())!.y).toBeCloseTo(start.y, 0);
});

test("gallery panning after the window grows keeps a below-minimum zoom", async ({ page }) => {
  const { dialog, image, wheelAt } = await openGallery(page, "tall");
  // The image's box relative to the stage, read in one layout pass.
  const placement = () =>
    image.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const stage = el.parentElement!.getBoundingClientRect();
      return {
        x: box.x - stage.x,
        y: box.y - stage.y,
        width: box.width,
        height: box.height,
        stageHeight: stage.height,
        clientX: Math.round(box.x + box.width / 2),
        clientY: Math.round(box.y + Math.min(box.height, stage.height) / 2),
      };
    });
  const fit = await placement();
  // 20,000 px tall fits well below the usual 5% minimum.
  expect(fit.height / 20000).toBeLessThan(0.05);
  expect(await wheelAt(fit, { deltaX: 0, deltaY: 10 })).toBe(true);
  await expect.poll(async () => (await placement()).y).toBeCloseTo(fit.y - 10, 0);
  const free = await placement();
  const viewport = page.viewportSize()!;
  // Doubling the height puts the live fit above 5%.
  await page.setViewportSize({ ...viewport, height: viewport.height * 2 });
  await expect
    .poll(async () => (await placement()).stageHeight)
    .toBeGreaterThan(free.stageHeight * 1.9);
  await expect
    .poll(async () => (await dialog.boundingBox())?.height)
    .toBeCloseTo(viewport.height * 2 * 0.9, 0);
  const resized = await placement();
  expect(resized.height).toBeCloseTo(free.height, 1);
  expect(resized.y).toBeCloseTo(free.y, 1);
  expect(await wheelAt(resized, { deltaX: 6, deltaY: 10 })).toBe(true);
  await expect.poll(async () => (await placement()).x).toBeCloseTo(resized.x - 6, 0);
  const panned = await placement();
  expect(panned.y).toBeCloseTo(resized.y - 10, 0);
  // A pan never rescales, even though the live fit is now above the old scale.
  expect(panned.height).toBeCloseTo(free.height, 1);
  expect(panned.width).toBeCloseTo(free.width, 1);
});
