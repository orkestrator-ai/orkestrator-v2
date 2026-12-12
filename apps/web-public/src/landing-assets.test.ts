/**
 * The landing and Releases pages download a logo and a stylesheet sized for
 * what they show (network-bytes 2025). Before, they shipped the 512 px logo
 * (40 KB) for an 88 px image and the renderer's whole stylesheet (325 KB
 * raw, 38 KB brotli); the built page now loads a 7 KB logo and a 37 KB
 * stylesheet. These pins keep the inputs of that build from growing back.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const srcRoot = import.meta.dir;
const read = (name: string) => readFileSync(path.join(srcRoot, name), "utf8");

/** Width and height of a lossless (VP8L) WebP. */
function webpSize(bytes: Uint8Array): { width: number; height: number } {
  const text = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));
  expect(text(0, 4)).toBe("RIFF");
  expect(text(8, 12)).toBe("WEBP");
  expect(text(12, 16)).toBe("VP8L");
  const [b0, b1, b2, b3] = [bytes[21]!, bytes[22]!, bytes[23]!, bytes[24]!];
  return {
    width: 1 + (((b1 & 0x3f) << 8) | b0),
    height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
  };
}

const stylesheetImports = (source: string) =>
  Array.from(source.matchAll(/^import\s+"([^"]+\.css)";/gm), (match) => match[1]);

describe("landing page assets (network-bytes 2025)", () => {
  test("the entry loads only the site's own stylesheets", () => {
    const imports = stylesheetImports(read("main.tsx"));
    expect(imports).toEqual([
      "./site-base.css",
      "./landing.css",
      "./app-screens.css",
      "./releases.css",
    ]);
    // The renderer's stylesheet arrives with the connect page alone.
    expect(stylesheetImports(read("PublicApp.tsx"))).toEqual(["@/index.css", "./public.css"]);
  });

  test("the site base takes Tailwind's reset, never its utilities or theme", () => {
    const base = read("site-base.css");
    const imports = Array.from(base.matchAll(/@import\s+"([^"]+)"/g), (match) => match[1]);
    expect(imports).toEqual(["tailwindcss/preflight.css"]);
    expect(base).not.toContain("@source");
    expect(base).not.toContain("@apply");
  });

  test("the stylesheets the entry loads stay small", () => {
    const total = stylesheetImports(read("main.tsx")).reduce(
      (sum, name) => sum + statSync(path.join(srcRoot, name!)).size,
      0,
    );
    // 2026-12-12: 43 KB of source, 37 KB built with the reset.
    expect(total).toBeLessThan(64 * 1024);
  });

  test("every page shows the logo from a 2x WebP, not the 512 px master", () => {
    for (const page of ["LandingPage.tsx", "SiteChrome.tsx", "PublicApp.tsx"]) {
      const source = read(page);
      expect(source).toContain('import orkLogo from "./assets/ork-logo-176.webp";');
      expect(source).not.toContain("logos/ork-logo2.png");
    }
    const file = path.join(srcRoot, "assets/ork-logo-176.webp");
    // Twice the largest size it is shown at (88 px on the landing page).
    expect(webpSize(readFileSync(file))).toEqual({ width: 176, height: 176 });
    expect(statSync(file).size).toBeLessThan(12 * 1024);
  });
});
