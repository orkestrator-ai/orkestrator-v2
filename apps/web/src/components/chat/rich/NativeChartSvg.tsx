import {
  memo,
  useCallback,
  useMemo,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  AXIS_FONT_SIZE,
  fitChartText,
  tickLabelCenter,
  type ChartScene,
} from "@orkestrator/protocol/chart-scene";
import {
  CHART_DASH_PATTERNS,
  CHART_MARKERS,
  chartSlotColor,
  type ChartTheme,
} from "@orkestrator/protocol/chart-svg";
import type { ChartInspectItem } from "@/lib/chat/artifact-chart-export";
import { BarAxes, BarFocusMarker, BarMarks, chartAxisTitle } from "./NativeChartBars";
import { TextureDefs, TextureOverlay } from "./NativeChartTexture";

/**
 * React SVG rendering of a deterministic chart scene. Geometry comes from
 * `buildChartScene`; this file only draws it. Lines and points carry a dash
 * pattern and a marker shape beside their colour; bars and slices are named
 * by labels, the legend and the tooltip, with textures where those are not
 * enough (`NativeChartTexture`).
 *
 * The SVG is one keyboard stop. Arrow keys move a visible focused marker
 * through the marks in display order and announce the exact value; the data
 * view carries the same values as a table, so nobody tabs through thousands of
 * circles. In small multiples Enter follows the focused row's series across
 * the panels, as a click does.
 */

export function ChartMarker({
  slot,
  x,
  y,
  r,
  color,
  hollowFill,
}: {
  slot: number;
  x: number;
  y: number;
  r: number;
  color: string;
  hollowFill?: string;
}) {
  const marker = CHART_MARKERS[slot % CHART_MARKERS.length]!;
  switch (marker) {
    case "square":
      return <rect x={x - r} y={y - r} width={r * 2} height={r * 2} fill={color} />;
    case "triangle":
      return <polygon points={`${x},${y - r} ${x + r},${y + r} ${x - r},${y + r}`} fill={color} />;
    case "diamond":
      return (
        <polygon points={`${x},${y - r} ${x + r},${y} ${x},${y + r} ${x - r},${y}`} fill={color} />
      );
    case "cross":
      return (
        <path
          d={`M${x - r} ${y - r}L${x + r} ${y + r}M${x - r} ${y + r}L${x + r} ${y - r}`}
          stroke={color}
          strokeWidth={2}
        />
      );
    case "ring":
      return (
        <circle cx={x} cy={y} r={r} fill={hollowFill ?? "none"} stroke={color} strokeWidth={2} />
      );
    default:
      return <circle cx={x} cy={y} r={r} fill={color} />;
  }
}

/** Small legend swatch showing colour plus the non-colour distinction for a slot. */
export function ChartSwatch({
  slot,
  kind,
  theme,
  uid,
}: {
  slot: number;
  kind: ChartScene["kind"];
  theme: ChartTheme;
  uid: string;
}) {
  const color = chartSlotColor(slot, theme);
  if (kind === "bar" || kind === "donut") {
    const square = "M3 1h6a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Z";
    return (
      <svg width={12} height={12} viewBox="0 0 12 12" aria-hidden="true" className="shrink-0">
        <path d={square} fill={color} />
        <TextureOverlay uid={uid} slot={slot} d={square} />
      </svg>
    );
  }
  return (
    <svg width={22} height={12} viewBox="0 0 22 12" aria-hidden="true" className="shrink-0">
      {kind !== "scatter" ? (
        <line
          x1={1}
          x2={21}
          y1={6}
          y2={6}
          stroke={color}
          strokeWidth={2}
          strokeDasharray={CHART_DASH_PATTERNS[slot % CHART_DASH_PATTERNS.length] || undefined}
        />
      ) : null}
      <ChartMarker slot={slot} x={11} y={6} r={3.5} color={color} />
    </svg>
  );
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export interface NativeChartSvgProps {
  scene: ChartScene;
  theme: ChartTheme;
  uid: string;
  items: readonly ChartInspectItem[];
  focusedKey: string | null;
  onFocusItem: (key: string | null) => void;
  /** The series followed across small multiples; the others are dimmed. */
  selectedSeriesId?: string | null;
  onSelectSeries?: (id: string | null) => void;
  titleId: string;
  descriptionId: string;
}

export const NativeChartSvg = memo(function NativeChartSvg({
  scene,
  theme,
  uid,
  items,
  focusedKey,
  onFocusItem,
  selectedSeriesId = null,
  onSelectSeries,
  titleId,
  descriptionId,
}: NativeChartSvgProps) {
  const focused = useMemo(
    () => (focusedKey === null ? null : (items.find((item) => item.key === focusedKey) ?? null)),
    [focusedKey, items],
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<SVGSVGElement>) => {
      if (items.length === 0 || event.metaKey || event.ctrlKey || event.altKey) return;
      const index = focused ? items.indexOf(focused) : -1;
      let next: number | null = null;
      switch (event.key) {
        case "ArrowRight":
        case "ArrowDown":
          next = index < 0 ? 0 : Math.min(items.length - 1, index + 1);
          break;
        case "ArrowLeft":
        case "ArrowUp":
          next = index < 0 ? 0 : Math.max(0, index - 1);
          break;
        case "Home":
          next = 0;
          break;
        case "End":
          next = items.length - 1;
          break;
        case "Enter":
        case " ":
          if (!focused || !onSelectSeries) return;
          event.preventDefault();
          onSelectSeries(focused.seriesId === selectedSeriesId ? null : focused.seriesId);
          return;
        case "Escape":
          if (focused || selectedSeriesId !== null) {
            // Prevented, so the tab's Escape-to-stop does not also fire.
            event.preventDefault();
            onFocusItem(null);
            onSelectSeries?.(null);
          }
          return;
        default:
          return;
      }
      event.preventDefault();
      onFocusItem(items[next]!.key);
    },
    [focused, items, onFocusItem, onSelectSeries, selectedSeriesId],
  );

  const onMouseMove = useCallback(
    (event: MouseEvent<SVGSVGElement>) => {
      if (scene.kind !== "line" && scene.kind !== "area" && scene.kind !== "scatter") return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const x = ((event.clientX - rect.left) / rect.width) * scene.width;
      const y = ((event.clientY - rect.top) / rect.height) * scene.height;
      let best: ChartInspectItem | null = null;
      let bestDistance = 24 * 24;
      for (const item of items) {
        const distance = (item.px - x) ** 2 + (item.py - y) ** 2;
        if (distance < bestDistance) {
          best = item;
          bestDistance = distance;
        }
      }
      if (best && best.key !== focusedKey) onFocusItem(best.key);
    },
    [focusedKey, items, onFocusItem, scene],
  );

  const marks = useMemo(
    () =>
      scene.kind === "bar" ? (
        <BarMarks
          scene={scene}
          theme={theme}
          uid={uid}
          selectedSeriesId={selectedSeriesId}
          onFocusItem={onFocusItem}
          onSelectSeries={onSelectSeries}
        />
      ) : (
        renderMarks(scene, theme, uid, onFocusItem)
      ),
    [onFocusItem, onSelectSeries, scene, selectedSeriesId, theme, uid],
  );

  return (
    <svg
      viewBox={`0 0 ${scene.width} ${scene.height}`}
      width="100%"
      role="img"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onMouseMove={onMouseMove}
      onMouseLeave={() => onFocusItem(null)}
      onBlur={() => onFocusItem(null)}
      data-chart-kind={scene.kind}
      className="block h-auto w-full rounded outline-none focus-hairline"
      style={{ aspectRatio: `${scene.width} / ${scene.height}` }}
    >
      <TextureDefs uid={uid} theme={theme} />
      {scene.kind === "bar" ? (
        <BarAxes scene={scene} />
      ) : scene.kind !== "donut" ? (
        <CartesianAxes scene={scene} />
      ) : null}
      {marks}
      {!focused ? null : scene.kind === "bar" ? (
        <BarFocusMarker scene={scene} itemKey={focused.key} />
      ) : (
        <FocusMarker item={focused} scene={scene} />
      )}
    </svg>
  );
});

type XYScene = Extract<ChartScene, { kind: "line" | "area" | "scatter" }>;

function CartesianAxes({ scene }: { scene: XYScene }) {
  const { plot } = scene;
  const bottom = plot.y + plot.height;
  const xLabel = chartAxisTitle(scene.xAxis);
  const yLabel = chartAxisTitle(scene.yAxis);
  return (
    <g data-part="axes" aria-hidden="true" className="text-[11px]">
      {scene.yAxis.ticks.map((tick) => (
        <g key={`y-${tick.value}`}>
          <line
            x1={plot.x}
            x2={plot.x + plot.width}
            y1={round(tick.position)}
            y2={round(tick.position)}
            className="stroke-border"
          />
          <text
            x={plot.x - 6}
            y={round(tick.position) + 4}
            textAnchor="end"
            className="fill-muted-foreground"
          >
            {tick.label}
          </text>
        </g>
      ))}
      {scene.xAxis.ticks.map((tick) => (
        <g key={`x-${tick.value}`}>
          <line
            x1={round(tick.position)}
            x2={round(tick.position)}
            y1={plot.y}
            y2={bottom}
            className="stroke-border"
          />
          <text
            x={round(tickLabelCenter(tick, scene.width, AXIS_FONT_SIZE))}
            y={bottom + 16}
            textAnchor="middle"
            className="fill-muted-foreground"
          >
            {tick.label}
          </text>
        </g>
      ))}
      <text
        x={plot.x + plot.width / 2}
        y={scene.height - 8}
        textAnchor="middle"
        className="fill-muted-foreground"
      >
        <title>{xLabel}</title>
        {fitChartText(xLabel, plot.width, AXIS_FONT_SIZE)}
      </text>
      <text
        x={14}
        y={plot.y + plot.height / 2}
        textAnchor="middle"
        transform={`rotate(-90 14 ${plot.y + plot.height / 2})`}
        className="fill-muted-foreground"
      >
        <title>{yLabel}</title>
        {fitChartText(yLabel, plot.height, AXIS_FONT_SIZE)}
      </text>
    </g>
  );
}

function renderMarks(
  scene: Exclude<ChartScene, { kind: "bar" }>,
  theme: ChartTheme,
  uid: string,
  onFocusItem: (key: string | null) => void,
): ReactNode {
  switch (scene.kind) {
    case "line":
    case "area":
    case "scatter": {
      const radius = scene.kind === "scatter" ? 4 : 2.5;
      return (
        <g data-part="marks">
          {scene.areas.map((area, index) => (
            <polygon
              key={`area-${index}`}
              data-chart-mark="area"
              points={area.points.map((point) => `${round(point.px)},${round(point.py)}`).join(" ")}
              fill={chartSlotColor(area.slot, theme)}
              fillOpacity={0.25}
            />
          ))}
          {scene.segments.map((segment, index) => (
            <path
              key={`segment-${index}`}
              data-chart-mark="segment"
              data-series={segment.seriesId}
              d={segment.points
                .map(
                  (point, pointIndex) =>
                    `${pointIndex === 0 ? "M" : "L"}${round(point.px)} ${round(point.py)}`,
                )
                .join("")}
              fill="none"
              stroke={chartSlotColor(segment.slot, theme)}
              strokeWidth={2}
              strokeDasharray={
                CHART_DASH_PATTERNS[segment.slot % CHART_DASH_PATTERNS.length] || undefined
              }
            />
          ))}
          {scene.points.map((point) => {
            const key = `${point.seriesId}\u0000${point.index}`;
            return (
              <g
                key={key}
                data-chart-mark="point"
                data-series={point.seriesId}
                data-x={String(point.x)}
                data-y={String(point.y)}
                onMouseEnter={() => onFocusItem(key)}
              >
                <ChartMarker
                  slot={point.slot}
                  x={round(point.px)}
                  y={round(point.py)}
                  r={radius}
                  color={chartSlotColor(point.slot, theme)}
                />
              </g>
            );
          })}
          {scene.baselineY !== null ? (
            <line
              data-chart-baseline="true"
              x1={scene.plot.x}
              x2={scene.plot.x + scene.plot.width}
              y1={round(scene.baselineY)}
              y2={round(scene.baselineY)}
              className="stroke-muted-foreground/60"
            />
          ) : null}
        </g>
      );
    }
    case "donut":
      return (
        <g data-part="marks">
          {scene.empty ? (
            <>
              <circle
                cx={scene.center.x}
                cy={scene.center.y}
                r={(scene.outerRadius + scene.innerRadius) / 2}
                fill="none"
                className="stroke-border"
                strokeWidth={scene.outerRadius - scene.innerRadius}
              />
              <text
                x={scene.center.x}
                y={scene.center.y + 4}
                textAnchor="middle"
                className="fill-muted-foreground text-[12px]"
              >
                No positive values
              </text>
            </>
          ) : (
            <>
              {scene.arcs.map((arc) =>
                arc.path ? (
                  <g key={arc.id} onMouseEnter={() => onFocusItem(arc.id)}>
                    <path
                      data-chart-mark="arc"
                      data-slice={arc.id}
                      data-full-ring={arc.fullRing ? "true" : "false"}
                      d={arc.path}
                      fill={chartSlotColor(arc.slot, theme)}
                      fillRule="evenodd"
                      className="stroke-background"
                      strokeWidth={1}
                    />
                    <TextureOverlay uid={uid} slot={arc.slot} d={arc.path} />
                  </g>
                ) : null,
              )}
              <text
                x={scene.center.x}
                y={scene.center.y + 4}
                textAnchor="middle"
                className="fill-foreground text-[13px]"
              >
                {`Total ${scene.total}`}
              </text>
            </>
          )}
        </g>
      );
  }
}

function FocusMarker({ item, scene }: { item: ChartInspectItem; scene: ChartScene }) {
  return (
    <g data-chart-focus={item.key} pointerEvents="none">
      {scene.kind !== "donut" ? (
        <line
          x1={round(item.px)}
          x2={round(item.px)}
          y1={scene.plot.y}
          y2={scene.plot.y + scene.plot.height}
          className="stroke-foreground/50"
          strokeDasharray="3 3"
        />
      ) : null}
      <circle
        cx={round(item.px)}
        cy={round(item.py)}
        r={7}
        fill="none"
        className="stroke-foreground"
        strokeWidth={2}
      />
    </g>
  );
}
