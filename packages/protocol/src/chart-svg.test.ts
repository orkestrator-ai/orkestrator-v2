import { describe, expect, test } from "bun:test";
import { buildChartScene } from "./chart-scene";
import type { BarChartSpecV1, DonutChartSpecV1 } from "./chart-spec";
import {
  CHART_PALETTE,
  CHART_TEXTURES,
  chartSceneToSvg,
  chartScreenTexture,
  chartStaticTexture,
  type ChartTheme,
} from "./chart-svg";
import { REPRESENTATIVE_BAR_CHART } from "./testing/rich-content-fixtures";

type Triple = [number, number, number];

function linear(hex: string): Triple {
  return [1, 3, 5].map((at) => {
    const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as Triple;
}

function multiply(matrix: readonly Triple[], [x, y, z]: Triple): Triple {
  return matrix.map((row) => row[0] * x + row[1] * y + row[2] * z) as Triple;
}

/** Machado, Oliveira and Fernandes (2009), severity 1.0, on linear RGB. */
const VISION: Record<string, readonly Triple[]> = {
  normal: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  protan: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deutan: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
};

function oklab(rgb: Triple): Triple {
  const cones = multiply(
    [
      [0.4122214708, 0.5363325363, 0.0514459929],
      [0.2119034982, 0.6806995451, 0.1073969566],
      [0.0883024619, 0.2817188376, 0.6299787005],
    ],
    rgb,
  ).map(Math.cbrt) as Triple;
  return multiply(
    [
      [0.2104542553, 0.793617785, -0.0040720468],
      [1.9779984951, -2.428592205, 0.4505937099],
      [0.0259040371, 0.7827717662, -0.808675766],
    ],
    cones,
  );
}

/** Perceptual distance (OKLab × 100) as seen with one kind of vision. */
function distance(a: string, b: string, vision: string): number {
  const seen = (hex: string) =>
    oklab(multiply(VISION[vision]!, linear(hex)).map((c) => Math.max(0, Math.min(1, c))) as Triple);
  const [p, q] = [seen(a), seen(b)];
  return 100 * Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, blue] = linear(hex);
    return 0.2126 * r + 0.7152 * g + 0.0722 * blue + 0.05;
  };
  const [x, y] = [luminance(a), luminance(b)];
  return Math.max(x, y) / Math.min(x, y);
}

describe.each([
  ["light", "#ffffff"],
  ["dark", "#14161b"],
] as Array<[ChartTheme, string]>)("the %s palette", (theme, surface) => {
  const palette = CHART_PALETTE[theme];
  const pairs = [
    ...palette.slice(1).map((color, index) => [palette[index]!, color] as const),
    // The first three slots may sit anywhere, as in small multiples.
    [palette[0]!, palette[2]!] as const,
  ];

  test("keeps neighbouring slots apart, with and without red-green colour blindness", () => {
    expect(palette).toHaveLength(8);
    for (const [a, b] of pairs) {
      expect(distance(a, b, "normal")).toBeGreaterThanOrEqual(15);
      expect(distance(a, b, "protan")).toBeGreaterThanOrEqual(8);
      expect(distance(a, b, "deutan")).toBeGreaterThanOrEqual(8);
    }
  });

  test("keeps every slot at 3:1 on its surface", () => {
    for (const color of palette) expect(contrast(color, surface)).toBeGreaterThanOrEqual(3);
  });
});

describe("exported bars", () => {
  const small: BarChartSpecV1 = {
    ...(REPRESENTATIVE_BAR_CHART as BarChartSpecV1),
    layout: "small-multiples",
  };

  test("small multiples print names, values, whiskers and the shared scale", () => {
    const spec = structuredClone(small);
    Object.assign(spec.series[0]!.points[0]!, { low: 36, high: 43 });
    const svg = chartSceneToSvg(buildChartScene(spec), "dark");
    expect(svg.match(/>Run A</g)).toHaveLength(4); // three panels and the legend
    expect(svg).toContain(">missing<");
    expect(svg).toContain("Every panel runs from 0 tests to 50 tests. Passed tests");
    expect(svg).toMatch(/<path d="M[\d.]+ [\d.]+H[\d.]+M/);
    expect(svg).not.toMatch(/NaN|Infinity|undefined/);
  });

  test("series after the first are textured, because a file has no tooltip and may lose hue", () => {
    const svg = chartSceneToSvg(buildChartScene(REPRESENTATIVE_BAR_CHART));
    expect(svg).toContain('<pattern id="chart-texture-1"');
    expect(svg).toContain('fill="url(#chart-texture-1)"');
    const [first] = (REPRESENTATIVE_BAR_CHART as BarChartSpecV1).series;
    const single = { ...REPRESENTATIVE_BAR_CHART, series: [first!] } as BarChartSpecV1;
    expect(chartSceneToSvg(buildChartScene(single))).not.toContain("pattern");
  });

  test("on screen only a repeated colour is textured, and no two slots look the same", () => {
    const looks = Array.from(
      { length: 24 },
      (_, slot) => `${slot % 8}/${chartScreenTexture(slot)}`,
    );
    expect(looks.slice(0, 8).every((look) => look.endsWith("/0"))).toBe(true);
    expect(new Set(looks).size).toBe(24);
    expect(new Set([0, 1, 2, 3, 4, 5].map(chartStaticTexture)).size).toBe(6);
  });

  test("every slot after the first has a texture that draws, past the last texture too", () => {
    for (let slot = 1; slot < 24; slot++)
      expect(CHART_TEXTURES[chartStaticTexture(slot)]).toBeString();
    expect(CHART_TEXTURES[chartStaticTexture(0)]).toBeNull();
    // On screen the first palette is plain; from its first repeat on, none is.
    for (let slot = 0; slot < 64; slot++)
      expect(CHART_TEXTURES[chartScreenTexture(slot)] === null).toBe(slot < 8);
  });

  test("a donut of 24 slices leaves only its first slice plain", () => {
    const donut: DonutChartSpecV1 = {
      schemaVersion: 1,
      kind: "donut",
      title: "t",
      description: "",
      valueLabel: "v",
      slices: Array.from({ length: 24 }, (_, index) => ({
        id: `s${index}`,
        label: `Slice ${index}`,
        value: 1,
      })),
    };
    const svg = chartSceneToSvg(buildChartScene(donut));
    const defined = Array.from(svg.matchAll(/<pattern id="(chart-texture-\d+)"/g), (m) => m[1]!);
    const used = Array.from(svg.matchAll(/fill="url\(#(chart-texture-\d+)\)"/g), (m) => m[1]!);
    expect(new Set(used)).toEqual(new Set(defined));
    // Each textured slice is drawn in the ring and in the legend.
    expect(used).toHaveLength(2 * 23);
  });

  test("a long legend adds height instead of covering the plot", () => {
    const donut: DonutChartSpecV1 = {
      schemaVersion: 1,
      kind: "donut",
      title: "t",
      description: "",
      valueLabel: "v",
      slices: Array.from({ length: 24 }, (_, index) => ({
        id: `s${index}`,
        label: `A slice with a long name ${index}`,
        value: 1,
      })),
    };
    const scene = buildChartScene(donut);
    expect(scene.height).toBeGreaterThan(360);
    const legendYs = Array.from(
      chartSceneToSvg(scene).matchAll(/<text x="[\d.]+" y="([\d.]+)"[^>]*>A slice/g),
      (match) => Number(match[1]),
    );
    expect(legendYs).toHaveLength(24);
    expect(Math.max(...legendYs)).toBeLessThan(scene.plot.y);
  });
});
