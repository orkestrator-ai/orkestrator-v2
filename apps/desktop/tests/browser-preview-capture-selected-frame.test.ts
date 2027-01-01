/**
 * A capture never keeps a frame drawn before the selection (flake 9806): main
 * reads the target's border in the pixels and asks again while it still has the
 * colour it had when the user was choosing.
 */
import { describe, expect, test } from "bun:test";
import { browserPreviewCaptureStartScript } from "../electron/browser-preview-annotation-script";
import {
  CHOOSING_BORDER_RGB,
  SELECTED_BORDER_RGB,
  showsFrameBeforeSelection,
} from "../electron/browser-preview-capture-image";
import type { CaptureImageLike } from "../electron/browser-preview-capture-page";
import {
  createHarness,
  elementSelection,
  fakeImage,
  start,
} from "./browser-preview-capture-harness";

const VIEWPORT = { width: 800, height: 500 };
const TARGET = { x: 200, y: 140, width: 160, height: 90 };
type Rgb = readonly [number, number, number];

/** A white bitmap with a 2 CSS px border inside `rect`, as the page's highlight is drawn. */
function bordered(
  scale: number,
  rgb: Rgb,
  options: { order?: "bgra" | "rgba"; dashed?: boolean; rect?: typeof TARGET } = {},
): { image: CaptureImageLike; bitmap: Buffer } {
  const { order = "bgra", dashed = false, rect = TARGET } = options;
  const width = VIEWPORT.width * scale;
  const height = VIEWPORT.height * scale;
  const bitmap = Buffer.alloc(width * height * 4, 0xff);
  const colour = Buffer.from(order === "bgra" ? [rgb[2], rgb[1], rgb[0]] : [...rgb]);
  const border = Math.max(1, Math.floor(2 * scale));
  const [x0, y0] = [Math.round(rect.x * scale), Math.round(rect.y * scale)];
  const [x1, y1] = [
    Math.round((rect.x + rect.width) * scale),
    Math.round((rect.y + rect.height) * scale),
  ];
  for (let y = Math.max(0, y0); y < Math.min(height, y1); y += 1) {
    for (let x = Math.max(0, x0); x < Math.min(width, x1); x += 1) {
      const inside = x >= x0 + border && x < x1 - border && y >= y0 + border && y < y1 - border;
      if (inside || (dashed && Math.floor((x + y) / 6) % 2 === 1)) continue;
      colour.copy(bitmap, (y * width + x) * 4);
    }
  }
  return { image: fakeImage(width, height, bitmap) as CaptureImageLike, bitmap };
}

describe("telling a frame from before the selection", () => {
  test("the colours are the ones the page script draws", () => {
    const script = browserPreviewCaptureStartScript({
      captureId: "capture-1",
      nonce: "nonce-1",
      mode: "element",
    });
    const hex = (rgb: Rgb) => `#${Buffer.from(rgb).toString("hex")}`;
    expect(script).toContain(`2px solid ${hex(CHOOSING_BORDER_RGB)}`);
    expect(script).toContain(hex(SELECTED_BORDER_RGB));
  });

  for (const order of ["bgra", "rgba"] as const) {
    test.each([0.8, 1, 1.6, 2, 3])(
      `${order} pixels at scale %s: the choosing border is old, the selected one is not`,
      (scale) => {
        const old = bordered(scale, CHOOSING_BORDER_RGB, { order }).image;
        const current = bordered(scale, SELECTED_BORDER_RGB, { order }).image;
        expect(showsFrameBeforeSelection(old, TARGET, VIEWPORT)).toBe(true);
        expect(showsFrameBeforeSelection(current, TARGET, VIEWPORT)).toBe(false);
      },
    );
  }

  test("a region's dashed border, and a target partly off screen, still show it", () => {
    const dashed = bordered(1, CHOOSING_BORDER_RGB, { dashed: true }).image;
    expect(showsFrameBeforeSelection(dashed, TARGET, VIEWPORT)).toBe(true);
    const rect = { x: -40, y: 460, width: 160, height: 90 };
    const partly = bordered(1, CHOOSING_BORDER_RGB, { rect }).image;
    expect(showsFrameBeforeSelection(partly, rect, VIEWPORT)).toBe(true);
  });

  test("no border in sight says nothing about the frame", () => {
    const blank = fakeImage(800, 500) as CaptureImageLike;
    expect(showsFrameBeforeSelection(blank, TARGET, VIEWPORT)).toBe(false);
    expect(showsFrameBeforeSelection(blank, null, VIEWPORT)).toBe(false);
    const offScreen = { x: 2_000, y: 2_000, width: 10, height: 10 };
    expect(showsFrameBeforeSelection(blank, offScreen, VIEWPORT)).toBe(false);
    const unreadable = { getSize: () => VIEWPORT } as CaptureImageLike;
    expect(showsFrameBeforeSelection(unreadable, TARGET, VIEWPORT)).toBe(false);
  });
});

describe("capturing after the selection", () => {
  async function selecting(selectedFrame: { deadlineMs: number; retryMs: number }) {
    const harness = createHarness({ manager: { selectedFrame } });
    const contents = await harness.attach();
    contents.probe = { ...contents.probe, rect: TARGET, sensitive: [] };
    await start(harness.manager);
    contents.selection = elementSelection();
    return { harness, contents };
  }

  test("a frame from before the selection is taken again, within one attempt", async () => {
    const { harness, contents } = await selecting({ deadlineMs: 5_000, retryMs: 0 });
    const old = () => bordered(2, CHOOSING_BORDER_RGB).bitmap;
    contents.captureBitmaps = [old(), old(), bordered(2, SELECTED_BORDER_RGB).bitmap];

    const status = await harness.manager.getCaptureStatus("browser-1");

    if (status.status !== "captured") throw new Error("expected capture");
    expect(contents.capturePage).toHaveBeenCalledTimes(3);
    expect(status.pending.stale).toBe(false);
    const pending = (await harness.manager.readPendingCaptureWire(status.captureId))!;
    expect(pending.imageBytes).not.toBeNull();
  });

  test("a page that never draws the selection keeps its text and no pixels", async () => {
    const { harness, contents } = await selecting({ deadlineMs: 0, retryMs: 0 });
    contents.captureBitmaps = [bordered(2, CHOOSING_BORDER_RGB).bitmap];

    const status = await harness.manager.getCaptureStatus("browser-1");

    if (status.status !== "captured") throw new Error("expected capture");
    expect(contents.capturePage).toHaveBeenCalledTimes(1);
    expect(status.pending).toMatchObject({
      stale: true,
      staleReason: expect.stringContaining("did not finish drawing"),
      image: null,
    });
    const pending = (await harness.manager.readPendingCaptureWire(status.captureId))!;
    expect(pending.imageBytes).toBeNull();
    expect(pending.capture.evidence?.text).toBe("Save");
  });
});
