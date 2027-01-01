import type { Locator } from "@playwright/test";

/** The app's warning text colour: Tailwind's `amber-300` (DESIGN.md, "Approval Amber"). */
export const WARNING_TEXT_COLOR = "oklch(0.879 0.169 91.605)";

function linearChannel(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance(channels: number[]): number {
  return (
    0.2126 * linearChannel(channels[0]!) +
    0.7152 * linearChannel(channels[1]!) +
    0.0722 * linearChannel(channels[2]!)
  );
}

/**
 * The contrast ratio of `text` against what is really painted behind it, read
 * from a screenshot of `surface`. WCAG AA asks for 4.5 at body sizes.
 */
export async function renderedContrast(surface: Locator, text: Locator = surface): Promise<number> {
  // The screenshot includes opacity, backdrop filters and any surface underneath.
  // Sample inside the top padding, clear of borders, rounding and glyphs.
  const screenshot = await surface.screenshot({ animations: "disabled", scale: "css" });
  const { foreground, background } = await text.evaluate(async (element, png) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const background = context.getImageData(Math.floor(image.width / 2), 3, 1, 1).data;
    context.fillStyle = getComputedStyle(element).color;
    context.fillRect(0, 0, 1, 1);
    const foreground = context.getImageData(0, 0, 1, 1).data;
    return { foreground: Array.from(foreground), background: Array.from(background) };
  }, screenshot.toString("base64"));
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
