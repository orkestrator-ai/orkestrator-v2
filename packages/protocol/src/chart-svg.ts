/**
 * Self-contained SVG serialization of a chart scene.
 *
 * Used by the backend to validate and export native charts and by the
 * renderer for "Download SVG". Elements are built as a small tree and
 * serialized with escaping in one place; no caller-supplied string is ever
 * concatenated into markup. The output has a title, description, explicit
 * dimensions and viewBox, resolved inline styles and no external fonts,
 * images or links.
 */
import {
  AXIS_FONT_SIZE,
  chartLegendLabels,
  fitChartText,
  formatExactValue,
  HEADING_FONT_SIZE,
  layoutChartLegend,
  ROW_FONT_SIZE,
  tickLabelCenter,
  type BarChartScene,
  type BarRect,
  type ChartScene,
} from "./chart-scene.js";

export type ChartTheme = "light" | "dark";

/**
 * Categorical slots, in fixed order: blue, orange, teal, yellow, magenta,
 * green, violet, red, stepped separately for each theme's surface. The order
 * is part of the palette: neighbouring slots stay apart under simulated
 * protanopia and deuteranopia, the first three stay apart in every pairing,
 * and every slot has at least 3:1 contrast with its surface.
 * `chart-svg.test.ts` pins this. Never reorder, cycle early or add a slot by eye.
 */
export const CHART_PALETTE: Record<ChartTheme, readonly string[]> = {
  light: ["#257de0", "#e76624", "#00a888", "#c98500", "#e24d8b", "#008a17", "#6a4ce2", "#ec4647"],
  dark: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"],
};

/**
 * Fill textures, the second channel beside colour. Textures on every bar are
 * noise, so the rule is: a fill carries one only where colour would otherwise
 * be the only thing telling it apart.
 *
 * - On screen a bar or slice is also named by its row label, or by the legend,
 *   the tooltip and the data view together, so the first eight slots are
 *   plain. Slots past the palette repeat a colour and always have a texture.
 * - Forced colours, print and an exported SVG have no tooltip or data view
 *   and may have no hue, so there every slot after the first is textured.
 *
 * Lines and points keep their dash patterns and marker shapes everywhere.
 */
export const CHART_TEXTURES: readonly (string | null)[] = [
  null,
  "M0,6 L6,0",
  "M0,3 L6,3",
  "dots",
  "M0,6 L6,0 M0,0 L6,6",
  "M3,0 L3,6",
];

/** The n-th texture that draws something, repeating; 0 stays plain. */
function nthTexture(n: number): number {
  return n === 0 ? 0 : 1 + ((n - 1) % (CHART_TEXTURES.length - 1));
}

/** Texture of a slot where hue may be missing: distinct for each series of a chart. */
export function chartStaticTexture(slot: number): number {
  return nthTexture(slot);
}

/** Texture of a slot on screen: 0 (none) until the palette repeats. */
export function chartScreenTexture(slot: number): number {
  return nthTexture(Math.floor(slot / CHART_PALETTE.light.length));
}

export const CHART_TEXTURE_INK: Record<ChartTheme, string> = {
  light: "rgba(255,255,255,0.6)",
  dark: "rgba(0,0,0,0.45)",
};

/** Non-colour distinctions of lines and points, by the same slot. */
export const CHART_DASH_PATTERNS: readonly string[] = ["", "6 3", "2 3", "8 3 2 3", "1 2", "10 4"];
export const CHART_MARKERS = ["circle", "square", "triangle", "diamond", "cross", "ring"] as const;

const THEME_COLORS: Record<
  ChartTheme,
  { background: string; text: string; muted: string; grid: string }
> = {
  light: { background: "#ffffff", text: "#111827", muted: "#4b5563", grid: "#e5e7eb" },
  dark: { background: "#14161b", text: "#e7e9ee", muted: "#8d929e", grid: "#262a32" },
};

export function chartSlotColor(slot: number, theme: ChartTheme): string {
  const palette = CHART_PALETTE[theme];
  return palette[slot % palette.length]!;
}

interface SvgNode {
  tag: string;
  attrs: Record<string, string | number | undefined>;
  children: Array<SvgNode | string>;
}

const ALLOWED_TAGS = new Set([
  "svg",
  "title",
  "desc",
  "g",
  "rect",
  "path",
  "line",
  "text",
  "circle",
  "polygon",
  "pattern",
  "defs",
]);
const ATTRIBUTE_NAME = /^[a-zA-Z][a-zA-Z0-9-]*$/;

function el(
  tag: string,
  attrs: SvgNode["attrs"] = {},
  children: SvgNode["children"] = [],
): SvgNode {
  if (!ALLOWED_TAGS.has(tag)) throw new Error(`Unsupported SVG element ${tag}`);
  return { tag, attrs, children };
}

export function escapeXmlText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function escapeXmlAttribute(text: string): string {
  return escapeXmlText(text).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function serialize(node: SvgNode | string): string {
  if (typeof node === "string") return escapeXmlText(node);
  const attrs = Object.entries(node.attrs)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([name, value]) => {
      if (!ATTRIBUTE_NAME.test(name) || name.startsWith("on") || name === "href") {
        throw new Error(`Unsupported SVG attribute ${name}`);
      }
      const text =
        typeof value === "number" ? String(Math.round(value * 100) / 100) : String(value);
      return ` ${name}="${escapeXmlAttribute(text)}"`;
    })
    .join("");
  if (node.children.length === 0) return `<${node.tag}${attrs}/>`;
  return `<${node.tag}${attrs}>${node.children.map(serialize).join("")}</${node.tag}>`;
}

function textEl(x: number, y: number, content: string, attrs: SvgNode["attrs"] = {}): SvgNode {
  return el("text", { x, y, ...attrs }, [
    content.length > 80 ? `${content.slice(0, 79)}…` : content,
  ]);
}

function markerPath(
  marker: (typeof CHART_MARKERS)[number],
  x: number,
  y: number,
  r: number,
): SvgNode {
  switch (marker) {
    case "square":
      return el("rect", { x: x - r, y: y - r, width: r * 2, height: r * 2 });
    case "triangle":
      return el("polygon", { points: `${x},${y - r} ${x + r},${y + r} ${x - r},${y + r}` });
    case "diamond":
      return el("polygon", { points: `${x},${y - r} ${x + r},${y} ${x},${y + r} ${x - r},${y}` });
    case "cross":
      return el("path", {
        d: `M${x - r} ${y - r}L${x + r} ${y + r}M${x - r} ${y + r}L${x + r} ${y - r}`,
        "stroke-width": 2,
      });
    case "ring":
      return el("circle", { cx: x, cy: y, r, fill: "none", "stroke-width": 2 });
    default:
      return el("circle", { cx: x, cy: y, r });
  }
}

/** Local pattern definitions for the textures a set of slots uses. */
function textureDefs(slots: readonly number[], theme: ChartTheme): SvgNode[] {
  const used = new Set(slots.map(chartStaticTexture));
  const patterns = CHART_TEXTURES.flatMap((path, index) => {
    if (path === null || !used.has(index)) return [];
    const ink = CHART_TEXTURE_INK[theme];
    return [
      el(
        "pattern",
        { id: `chart-texture-${index}`, width: 6, height: 6, patternUnits: "userSpaceOnUse" },
        [
          path === "dots"
            ? el("circle", { cx: 3, cy: 3, r: 1.2, fill: ink })
            : el("path", { d: path, stroke: ink, "stroke-width": 1.2, fill: "none" }),
        ],
      ),
    ];
  });
  return patterns.length > 0 ? [el("defs", {}, patterns)] : [];
}

/** The texture drawn over a filled path, if its slot has one. */
function textureOverlay(d: string, slot: number, extra: SvgNode["attrs"] = {}): SvgNode[] {
  const texture = chartStaticTexture(slot);
  return CHART_TEXTURES[texture] === null
    ? []
    : [el("path", { d, fill: `url(#chart-texture-${texture})`, ...extra })];
}

/** The whisker of a bar: a thin line with end caps, readable over the bar and past it. */
export function whiskerPath(
  whisker: NonNullable<BarRect["whisker"]>,
  orientation: BarChartScene["orientation"],
): string {
  const { from, to, at } = whisker;
  const n = (value: number) => Math.round(value * 100) / 100;
  const cap = 3;
  return orientation === "horizontal"
    ? `M${n(from)} ${n(at)}H${n(to)}M${n(from)} ${n(at - cap)}V${n(at + cap)}M${n(to)} ${n(at - cap)}V${n(at + cap)}`
    : `M${n(at)} ${n(from)}V${n(to)}M${n(at - cap)} ${n(from)}H${n(at + cap)}M${n(at - cap)} ${n(to)}H${n(at + cap)}`;
}

/** A missing value: a small open box at the zero line, never a zero-length bar. */
export function missingMark(
  bar: BarRect,
  orientation: BarChartScene["orientation"],
): { x: number; y: number; width: number; height: number } {
  return orientation === "horizontal"
    ? { x: bar.x, y: bar.y, width: 6, height: bar.height }
    : { x: bar.x, y: bar.y - 6, width: bar.width, height: 6 };
}

function barMarks(scene: BarChartScene, theme: ChartTheme, fontAttrs: SvgNode["attrs"]) {
  const colors = THEME_COLORS[theme];
  const marks: SvgNode[] = [];
  for (const bar of scene.bars) {
    const color = chartSlotColor(bar.slot, theme);
    if (bar.missing) {
      // Missing is visibly distinct from zero: a dashed outline marker at the baseline.
      marks.push(
        el("rect", {
          ...missingMark(bar, scene.orientation),
          fill: "none",
          stroke: color,
          "stroke-dasharray": "2 2",
        }),
      );
    } else if (bar.path) {
      marks.push(
        el("path", { d: bar.path, fill: color }, [el("title", {}, [formatExactValue(bar.value)])]),
        ...textureOverlay(bar.path, bar.slot),
      );
    }
    if (bar.whisker) {
      marks.push(
        el("path", {
          d: whiskerPath(bar.whisker, scene.orientation),
          fill: "none",
          stroke: colors.text,
          "stroke-width": 1.25,
        }),
      );
    }
    const row = { ...fontAttrs, "font-size": ROW_FONT_SIZE, fill: colors.text };
    if (bar.rowLabel) marks.push(textEl(bar.rowLabel.x, bar.rowLabel.y, bar.rowLabel.text, row));
    if (bar.valueLabel) {
      marks.push(
        textEl(bar.valueLabel.x, bar.valueLabel.y, bar.valueLabel.text, {
          ...row,
          "text-anchor": "end",
        }),
      );
    }
  }
  for (const line of scene.baselines) {
    marks.push(el("line", { ...line, stroke: colors.muted, "stroke-width": 1 }));
  }
  return marks;
}

function categoryLabels(scene: BarChartScene, theme: ChartTheme, fontAttrs: SvgNode["attrs"]) {
  const colors = THEME_COLORS[theme];
  return scene.categories.flatMap((category) =>
    category.lines.map((line, index) =>
      textEl(category.x, category.y + index * 13, line, {
        ...fontAttrs,
        "text-anchor": category.anchor,
        ...(category.heading
          ? { "font-size": HEADING_FONT_SIZE, "font-weight": 600, fill: colors.text }
          : category.anchor === "start"
            ? { "font-size": ROW_FONT_SIZE, fill: colors.text }
            : {}),
      }),
    ),
  );
}

/** Render a scene to a standalone SVG document string. */
export function chartSceneToSvg(scene: ChartScene, theme: ChartTheme = "light"): string {
  const colors = THEME_COLORS[theme];
  const children: SvgNode[] = [
    el("title", {}, [scene.title]),
    el("desc", {}, [`${scene.description} ${scene.summary}`.trim()]),
    ...(scene.kind === "bar" || scene.kind === "donut"
      ? textureDefs(
          scene.legend.map((entry) => entry.slot),
          theme,
        )
      : []),
    el("rect", { x: 0, y: 0, width: scene.width, height: scene.height, fill: colors.background }),
  ];
  const fontAttrs = {
    "font-family": "system-ui, -apple-system, Segoe UI, sans-serif",
    "font-size": AXIS_FONT_SIZE,
    fill: colors.muted,
  };

  if (scene.kind === "bar" && scene.layout === "small-multiples") {
    const [low, high] = scene.yAxis.domain;
    const unit = scene.yAxis.unit;
    children.push(
      el("g", { "data-part": "axes" }, [
        ...categoryLabels(scene, theme, fontAttrs),
        textEl(
          scene.plot.x,
          scene.height - 10,
          fitChartText(
            `Every panel runs from ${formatExactValue(low, unit)} to ${formatExactValue(high, unit)}. ${scene.yAxis.label}`,
            scene.plot.width,
            AXIS_FONT_SIZE,
          ),
          fontAttrs,
        ),
      ]),
    );
  } else if (scene.kind !== "donut") {
    const axes: SvgNode[] = [];
    const horizontal = scene.kind === "bar" && scene.orientation === "horizontal";
    const { plot } = scene;
    const bottom = plot.y + plot.height;
    const gridAcross = (position: number) =>
      el("line", {
        x1: plot.x,
        x2: plot.x + plot.width,
        y1: position,
        y2: position,
        stroke: colors.grid,
      });
    const downSpans =
      scene.kind === "bar" && horizontal ? scene.gridSpans : [{ from: plot.y, to: bottom }];
    const gridDown = (position: number) =>
      downSpans.map(({ from, to }) =>
        el("line", { x1: position, x2: position, y1: from, y2: to, stroke: colors.grid }),
      );
    if (!horizontal) {
      for (const tick of scene.yAxis.ticks) {
        axes.push(gridAcross(tick.position));
        axes.push(
          textEl(plot.x - 6, tick.position + 4, tick.label, { ...fontAttrs, "text-anchor": "end" }),
        );
      }
    }
    if (scene.kind === "bar") axes.push(...categoryLabels(scene, theme, fontAttrs));
    for (const tick of horizontal ? scene.yAxis.ticks : scene.xAxis.ticks) {
      axes.push(...gridDown(tick.position));
      axes.push(
        textEl(tickLabelCenter(tick, scene.width, AXIS_FONT_SIZE), bottom + 16, tick.label, {
          ...fontAttrs,
          "text-anchor": "middle",
        }),
      );
    }
    const xLabel = scene.xAxis.unit
      ? `${scene.xAxis.label} (${scene.xAxis.unit})`
      : scene.xAxis.label;
    const yLabel = scene.yAxis.unit
      ? `${scene.yAxis.label} (${scene.yAxis.unit})`
      : scene.yAxis.label;
    axes.push(
      textEl(
        plot.x + plot.width / 2,
        scene.height - 8,
        fitChartText(horizontal ? yLabel : xLabel, plot.width, AXIS_FONT_SIZE),
        {
          ...fontAttrs,
          "text-anchor": "middle",
          fill: colors.text,
        },
      ),
    );
    if (!horizontal) {
      axes.push(
        textEl(14, plot.y + plot.height / 2, fitChartText(yLabel, plot.height, AXIS_FONT_SIZE), {
          ...fontAttrs,
          "text-anchor": "middle",
          fill: colors.text,
          transform: `rotate(-90 14 ${plot.y + plot.height / 2})`,
        }),
      );
    }
    children.push(el("g", { "data-part": "axes" }, axes));
  }

  const marks: SvgNode[] = [];
  switch (scene.kind) {
    case "bar":
      marks.push(...barMarks(scene, theme, fontAttrs));
      break;
    case "line":
    case "area":
    case "scatter":
      for (const area of scene.areas) {
        marks.push(
          el("polygon", {
            points: area.points
              .map((p) => `${Math.round(p.px * 100) / 100},${Math.round(p.py * 100) / 100}`)
              .join(" "),
            fill: chartSlotColor(area.slot, theme),
            "fill-opacity": 0.25,
          }),
        );
      }
      for (const segment of scene.segments) {
        const d = segment.points
          .map(
            (p, index) =>
              `${index === 0 ? "M" : "L"}${Math.round(p.px * 100) / 100} ${Math.round(p.py * 100) / 100}`,
          )
          .join("");
        marks.push(
          el("path", {
            d,
            fill: "none",
            stroke: chartSlotColor(segment.slot, theme),
            "stroke-width": 2,
            "stroke-dasharray": CHART_DASH_PATTERNS[segment.slot % CHART_DASH_PATTERNS.length],
          }),
        );
      }
      for (const point of scene.points) {
        const color = chartSlotColor(point.slot, theme);
        const marker = CHART_MARKERS[point.slot % CHART_MARKERS.length]!;
        const node = markerPath(marker, point.px, point.py, scene.kind === "scatter" ? 4 : 2.5);
        node.attrs.fill = node.attrs.fill === "none" ? "none" : color;
        node.attrs.stroke = color;
        node.children.push(el("title", {}, [`${point.x}, ${formatExactValue(point.y)}`]));
        marks.push(node);
      }
      if (scene.baselineY !== null) {
        marks.push(
          el("line", {
            x1: scene.plot.x,
            x2: scene.plot.x + scene.plot.width,
            y1: scene.baselineY,
            y2: scene.baselineY,
            stroke: colors.text,
          }),
        );
      }
      break;
    case "donut":
      if (scene.empty) {
        marks.push(
          el("circle", {
            cx: scene.center.x,
            cy: scene.center.y,
            r: (scene.outerRadius + scene.innerRadius) / 2,
            fill: "none",
            stroke: colors.grid,
            "stroke-width": scene.outerRadius - scene.innerRadius,
          }),
        );
        marks.push(
          textEl(scene.center.x, scene.center.y + 4, "No positive values", {
            ...fontAttrs,
            "text-anchor": "middle",
          }),
        );
        break;
      }
      for (const arc of scene.arcs) {
        if (!arc.path) continue;
        marks.push(
          el(
            "path",
            {
              d: arc.path,
              fill: chartSlotColor(arc.slot, theme),
              stroke: colors.background,
              "stroke-width": 1,
              "fill-rule": "evenodd",
            },
            [el("title", {}, [`${arc.label}: ${arc.value} (${arc.percent.toFixed(1)}%)`])],
          ),
          ...textureOverlay(arc.path, arc.slot, { "fill-rule": "evenodd" }),
        );
      }
      marks.push(
        textEl(scene.center.x, scene.center.y + 4, `Total ${scene.total}`, {
          ...fontAttrs,
          "text-anchor": "middle",
          fill: colors.text,
          "font-size": 13,
        }),
      );
      break;
  }
  children.push(el("g", { "data-part": "marks" }, marks));

  const legend: SvgNode[] = [];
  const labels = layoutChartLegend(chartLegendLabels(scene.legend), scene.width).spots;
  scene.legend.forEach((entry, index) => {
    const { x, y, text } = labels[index]!;
    const swatch = `M${x} ${y - 9}h10v10h-10Z`;
    const opacity = entry.hidden ? 0.2 : 1;
    legend.push(
      el("path", { d: swatch, fill: chartSlotColor(entry.slot, theme), "fill-opacity": opacity }),
    );
    if (scene.kind === "bar" || scene.kind === "donut") {
      legend.push(...textureOverlay(swatch, entry.slot, { "fill-opacity": opacity }));
    }
    legend.push(textEl(x + 16, y, text, { ...fontAttrs, fill: colors.text }));
  });
  children.push(el("g", { "data-part": "legend" }, legend));

  return `<?xml version="1.0" encoding="UTF-8"?>\n${serialize(
    el(
      "svg",
      {
        xmlns: "http://www.w3.org/2000/svg",
        width: scene.width,
        height: scene.height,
        viewBox: `0 0 ${scene.width} ${scene.height}`,
        role: "img",
      },
      children,
    ),
  )}`;
}
