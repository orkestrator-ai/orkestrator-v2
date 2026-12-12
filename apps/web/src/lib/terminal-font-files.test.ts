import { describe, expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

/**
 * The terminal font's split into text and icon files (network-bytes ticket
 * 2020): the declared files exist, their ranges do not overlap within a
 * weight, the idle text download stays small and the subsetting script makes
 * the same ranges the stylesheet declares.
 */

const webRoot = path.resolve(import.meta.dir, "../..");
const FAMILY = '"FiraCode Nerd Font"';

/** The text faces' total, preloaded at idle on a cold cache. Measured at 187,172 B. */
const TEXT_FACES_BUDGET = 200_000;
/** The icon face, fetched on first use. Measured at 980,988 B. */
const ICON_FACE_BUDGET = 1_000_000;

interface Face {
  file: string;
  weights: [number, number];
  ranges: Array<[number, number]>;
}

function parseRanges(value: string): Array<[number, number]> {
  return value.split(",").map((part) => {
    const match = /^\s*U\+([0-9A-F]+)(?:-([0-9A-F]+))?\s*$/i.exec(part);
    if (!match) throw new Error(`Unparseable unicode-range part: ${part}`);
    const start = Number.parseInt(match[1]!, 16);
    return [start, match[2] ? Number.parseInt(match[2], 16) : start];
  });
}

async function declaredFaces(): Promise<Face[]> {
  const css = await readFile(path.join(webRoot, "src/index.css"), "utf8");
  const faces: Face[] = [];
  for (const [, body] of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
    if (!body?.includes(`font-family: ${FAMILY}`)) continue;
    const url = /url\("\.\/(assets\/fonts\/[^"]+)"\)/.exec(body)?.[1];
    const weight = /font-weight:\s*(\d+)(?:\s+(\d+))?;/.exec(body);
    const range = /unicode-range:\s*([^;]+);/.exec(body)?.[1];
    if (!url || !weight || !range) throw new Error(`Incomplete terminal @font-face: ${body}`);
    const low = Number(weight[1]);
    faces.push({
      file: url,
      weights: [low, weight[2] ? Number(weight[2]) : low],
      ranges: parseRanges(range),
    });
  }
  return faces;
}

const overlaps = (a: [number, number], b: [number, number]) => a[0] <= b[1] && b[0] <= a[1];

describe("terminal font files", () => {
  test("every declared file exists, with a local() source first", async () => {
    const css = await readFile(path.join(webRoot, "src/index.css"), "utf8");
    const faces = await declaredFaces();
    expect(faces.map((face) => path.basename(face.file)).sort()).toEqual([
      "FiraCodeNerdFont-Bold.woff2",
      "FiraCodeNerdFont-Icons.woff2",
      "FiraCodeNerdFont-Icons.woff2",
      "FiraCodeNerdFont-Regular.woff2",
    ]);
    for (const face of faces)
      expect((await stat(path.join(webRoot, "src", face.file))).isFile()).toBe(true);
    for (const [, body] of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
      if (!body?.includes(FAMILY)) continue;
      expect(/src:\s*local\(/.test(body)).toBe(true);
    }
  });

  test("no two faces that serve the same weight claim the same codepoint", async () => {
    const faces = await declaredFaces();
    for (const [index, a] of faces.entries()) {
      for (const b of faces.slice(index + 1)) {
        if (!overlaps(a.weights, b.weights)) continue;
        for (const ra of a.ranges) {
          for (const rb of b.ranges)
            expect(overlaps(ra, rb), `${a.file} and ${b.file}`).toBe(false);
        }
      }
    }
    // Each weight's icon rule has exactly that weight's descriptors: Chromium
    // combines unicode-range faces only when the other descriptors are equal.
    const icons = faces.filter((face) => face.file.endsWith("Icons.woff2"));
    const text = faces.filter((face) => !face.file.endsWith("Icons.woff2"));
    expect(icons.map((face) => face.weights).sort()).toEqual(
      text.map((face) => face.weights).sort(),
    );
    for (const face of icons) expect(face.weights[0]).toBe(face.weights[1]);
    for (const face of text) {
      expect(face.ranges.some(([start, end]) => start <= 0x20 && end >= 0x7e)).toBe(true);
    }
  });

  test("the text faces stay small and the icon face under its budget", async () => {
    const faces = await declaredFaces();
    let text = 0;
    for (const face of faces.filter(
      (candidate, index) => faces.findIndex((other) => other.file === candidate.file) === index,
    )) {
      const size = (await stat(path.join(webRoot, "src", face.file))).size;
      if (face.file.endsWith("Icons.woff2")) expect(size).toBeLessThan(ICON_FACE_BUDGET);
      else text += size;
    }
    expect(text).toBeLessThan(TEXT_FACES_BUDGET);
  });

  test("the subsetting script makes the ranges the stylesheet declares", async () => {
    const script = await readFile(path.join(webRoot, "scripts/subset-terminal-font.sh"), "utf8");
    const textRanges = /TEXT_RANGES="([^"]+)"/.exec(script)?.[1];
    const iconRanges = /ICON_RANGES="([^"]+)"/.exec(script)?.[1];
    const faces = await declaredFaces();
    for (const face of faces) {
      const ranges = face.file.endsWith("Icons.woff2") ? iconRanges : textRanges;
      expect(parseRanges(ranges!)).toEqual(face.ranges);
    }
    expect((await stat(path.join(webRoot, "src/assets/fonts/LICENSE"))).isFile()).toBe(true);
  });
});
