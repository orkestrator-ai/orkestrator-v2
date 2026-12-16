import { expect, test } from "@playwright/test";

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

test("gallery pinches around the cursor, pans on both axes and resets to fit", async ({ page }) => {
  await page.goto("/expanded-viewers?viewer=gallery");
  await page.getByRole("button", { name: "Open gallery" }).click();
  const dialog = page.getByRole("dialog");
  const image = dialog.getByRole("img");
  await expect(dialog).toContainText("1600 × 800");
  await dialog.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((animation) => animation.finished));
  });
  const before = (await image.boundingBox())!;
  const clientX = Math.round(before.x + before.width / 4);
  const clientY = Math.round(before.y + before.height / 3);
  const wheel = (init: Pick<WheelEventInit, "ctrlKey" | "deltaX" | "deltaY">) =>
    image.evaluate((el, options) => el.dispatchEvent(new WheelEvent("wheel", options)), {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
      ...init,
    });
  expect(await wheel({ ctrlKey: true, deltaY: -100 * Math.log(2) })).toBe(false);
  await expect
    .poll(async () => (await image.boundingBox())?.width)
    .toBeCloseTo(before.width * 2, 0);
  const enlarged = (await image.boundingBox())!;
  expect(enlarged.x).toBeCloseTo(2 * before.x - clientX, 0);
  expect(enlarged.y).toBeCloseTo(2 * before.y - clientY, 0);
  expect(await wheel({ deltaX: 24, deltaY: -14 })).toBe(false);
  await expect.poll(async () => (await image.boundingBox())?.x).toBeCloseTo(enlarged.x - 24, 0);
  const panned = (await image.boundingBox())!;
  expect(panned.y).toBeCloseTo(enlarged.y + 14, 0);
  expect(panned.width).toBe(enlarged.width);
  expect(await wheel({ ctrlKey: true, deltaY: 100 * Math.log(2) })).toBe(false);
  await expect.poll(async () => (await image.boundingBox())?.width).toBeCloseTo(before.width, 0);
  expect(await wheel({ deltaX: 10000, deltaY: 10000 })).toBe(false);
  await expect.poll(async () => (await image.boundingBox())!.x).toBeLessThan(0);
  await expect(image).toBeInViewport();
  await dialog.getByRole("button", { name: "Fit to window" }).click();
  await expect.poll(() => image.boundingBox()).toEqual(before);

  // A two-finger swipe can also start directly from fit.
  expect(await wheel({ deltaX: -12, deltaY: 18 })).toBe(false);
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
});
