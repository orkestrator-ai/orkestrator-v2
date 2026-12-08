import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { STARTUP_FRAME_SELECTOR } from "./desktop-startup";

// UI-performance item 2002 (LA-2): the static frame in `index.html`.
const web = resolve(import.meta.dir, "../..");
const html = readFileSync(resolve(web, "index.html"), "utf8");
const css = readFileSync(resolve(web, "src/index.css"), "utf8");
const page = new DOMParser().parseFromString(html, "text/html");
const frameCss = Array.from(page.querySelectorAll("style"))
  .map((style) => style.textContent ?? "")
  .join("\n");

function themeColour(name: string): string {
  const match = new RegExp(`--color-${name}:\\s*(#[0-9a-f]{6})`, "i").exec(css);
  if (!match) throw new Error(`index.css has no --color-${name}`);
  return match[1]!.toLowerCase();
}

describe("the static startup frame", () => {
  test("is in #root, with a title bar, sidebar column, main area and a muted Starting… line", () => {
    const frame = page.getElementById("root")?.querySelector(STARTUP_FRAME_SELECTOR);
    expect(frame).not.toBeNull();
    expect(frame!.querySelector(".ork-startup-title-bar")).not.toBeNull();
    expect(frame!.querySelector(".ork-startup-sidebar")).not.toBeNull();
    expect(frame!.querySelector('.ork-startup-main [role="status"]')?.textContent).toBe(
      "Starting…",
    );
  });

  test("has no inline script: the only script is the module entry", () => {
    const scripts = Array.from(page.querySelectorAll("script"));
    expect(scripts).toHaveLength(1);
    expect(scripts[0]!.getAttribute("src")).toBe("/src/main.tsx");
    expect(scripts[0]!.textContent?.trim()).toBe("");
    // No inline event handlers either.
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });

  test("uses the app's own colours and title bar height", () => {
    for (const name of ["background", "chrome", "sidebar", "border", "muted-foreground"]) {
      expect(frameCss.toLowerCase()).toContain(themeColour(name));
    }
    expect(css).toContain("--desktop-title-bar-height: 37px;");
    expect(frameCss).toContain("var(--desktop-title-bar-height, 37px)");
  });

  test('keeps "<" out of its CSS, which the minifier would otherwise emit for max-width', () => {
    // Lightning CSS rewrites `max-width: 767px` to `(width<=767px)`; browsers read
    // that fine, but happy-dom's parser treats the "<" as a tag and drops #root.
    expect(frameCss).not.toContain("<");
    expect(frameCss).not.toMatch(/max-width/);
  });
});
