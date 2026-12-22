import {
  AXIS_FONT_SIZE,
  fitChartText,
  tickLabelCenter,
  type BarChartScene,
  type BarRect,
} from "@orkestrator/protocol/chart-scene";
import {
  chartSlotColor,
  missingMark,
  whiskerPath,
  type ChartTheme,
} from "@orkestrator/protocol/chart-svg";
import { cn } from "@/lib/utils";
import { TextureOverlay } from "./NativeChartTexture";

/** Axes, labels and marks of a bar scene: columns, rows or small multiples. */

export function barItemKey(bar: BarRect): string {
  return `${bar.seriesId}\u0000${bar.categoryId}`;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Axis title of a value axis, with its unit. */
export function chartAxisTitle(axis: { label: string; unit?: string }): string {
  return axis.unit ? `${axis.label} (${axis.unit})` : axis.label;
}

function CategoryLabels({ scene }: { scene: BarChartScene }) {
  return scene.categories.map((category) =>
    category.lines.length === 0 ? null : (
      <text
        key={category.id}
        x={round(category.x)}
        y={round(category.y)}
        textAnchor={category.anchor}
        className={
          category.heading
            ? "fill-foreground text-[13px] font-semibold"
            : category.anchor === "start"
              ? "fill-foreground text-[12px]"
              : "fill-muted-foreground"
        }
      >
        <title>{category.label}</title>
        {category.lines.length === 1
          ? category.lines[0]
          : category.lines.map((line, index) => (
              <tspan key={index} x={round(category.x)} dy={index === 0 ? 0 : 13}>
                {line}
              </tspan>
            ))}
      </text>
    ),
  );
}

/** Tick lines, tick labels and titles. Small multiples print every value, so they have no axis. */
export function BarAxes({ scene }: { scene: BarChartScene }) {
  const { plot } = scene;
  const bottom = plot.y + plot.height;
  if (scene.layout === "small-multiples") {
    return (
      <g data-part="axes" aria-hidden="true">
        <CategoryLabels scene={scene} />
      </g>
    );
  }
  const horizontal = scene.orientation === "horizontal";
  const valueTitle = chartAxisTitle(scene.yAxis);
  const bottomTitle = horizontal ? valueTitle : chartAxisTitle(scene.xAxis);
  return (
    <g data-part="axes" aria-hidden="true" className="text-[11px]">
      {scene.yAxis.ticks.map((tick) => {
        const at = round(tick.position);
        return (
          <g key={tick.value}>
            {scene.gridSpans.map(({ from, to }) => (
              <line
                key={from}
                {...(horizontal
                  ? { x1: at, x2: at, y1: from, y2: to }
                  : { x1: from, x2: to, y1: at, y2: at })}
                className="stroke-border"
              />
            ))}
            <text
              x={
                horizontal ? round(tickLabelCenter(tick, scene.width, AXIS_FONT_SIZE)) : plot.x - 6
              }
              y={horizontal ? bottom + 16 : at + 4}
              textAnchor={horizontal ? "middle" : "end"}
              className="fill-muted-foreground"
            >
              {tick.label}
            </text>
          </g>
        );
      })}
      <CategoryLabels scene={scene} />
      <text
        x={plot.x + plot.width / 2}
        y={scene.height - 8}
        textAnchor="middle"
        className="fill-muted-foreground"
      >
        <title>{bottomTitle}</title>
        {fitChartText(bottomTitle, plot.width, AXIS_FONT_SIZE)}
      </text>
      {horizontal ? null : (
        <text
          x={14}
          y={plot.y + plot.height / 2}
          textAnchor="middle"
          transform={`rotate(-90 14 ${plot.y + plot.height / 2})`}
          className="fill-muted-foreground"
        >
          <title>{valueTitle}</title>
          {fitChartText(valueTitle, plot.height, AXIS_FONT_SIZE)}
        </text>
      )}
    </g>
  );
}

function BarMark({
  bar,
  scene,
  theme,
  uid,
}: {
  bar: BarRect;
  scene: BarChartScene;
  theme: ChartTheme;
  uid: string;
}) {
  const color = chartSlotColor(bar.slot, theme);
  const data = {
    "data-chart-mark": "bar",
    "data-series": bar.seriesId,
    "data-category": bar.categoryId,
  };
  if (bar.missing) {
    // Missing is visibly distinct from zero: a dashed open marker at the baseline.
    const { x, y, width, height } = missingMark(bar, scene.orientation);
    return (
      <rect
        {...data}
        data-missing="true"
        x={round(x)}
        y={round(y)}
        width={round(width)}
        height={round(height)}
        fill="none"
        stroke={color}
        strokeDasharray="2 2"
      >
        <title>missing</title>
      </rect>
    );
  }
  return (
    <>
      <path
        {...data}
        data-value={String(bar.value)}
        data-missing="false"
        d={bar.path || undefined}
        fill={color}
      />
      {bar.path ? <TextureOverlay uid={uid} slot={bar.slot} d={bar.path} /> : null}
    </>
  );
}

export function BarMarks({
  scene,
  theme,
  uid,
  selectedSeriesId,
  onFocusItem,
  onSelectSeries,
}: {
  scene: BarChartScene;
  theme: ChartTheme;
  uid: string;
  selectedSeriesId: string | null;
  onFocusItem: (key: string | null) => void;
  /** Set for small multiples only: a row can be followed across the panels. */
  onSelectSeries?: (id: string | null) => void;
}) {
  return (
    <g data-part="marks">
      {scene.baselines.map((line, index) => (
        <line
          key={index}
          data-chart-baseline="true"
          x1={round(line.x1)}
          x2={round(line.x2)}
          y1={round(line.y1)}
          y2={round(line.y2)}
          className="stroke-muted-foreground/60"
        />
      ))}
      {scene.bars.map((bar) => {
        const key = barItemKey(bar);
        const dimmed = selectedSeriesId !== null && selectedSeriesId !== bar.seriesId;
        return (
          <g
            key={key}
            data-chart-row={bar.seriesId}
            data-dimmed={dimmed ? "true" : undefined}
            className={cn(
              "transition-opacity motion-reduce:transition-none",
              dimmed && "opacity-35",
              onSelectSeries && "cursor-pointer",
            )}
            onMouseEnter={() => onFocusItem(key)}
            onClick={
              onSelectSeries
                ? () => onSelectSeries(selectedSeriesId === bar.seriesId ? null : bar.seriesId)
                : undefined
            }
          >
            {/* The whole slot or row takes the pointer, so a short bar is as easy to hit. */}
            <rect
              x={round(bar.hit.x)}
              y={round(bar.hit.y)}
              width={round(bar.hit.width)}
              height={round(bar.hit.height)}
              fill="transparent"
            />
            <BarMark bar={bar} scene={scene} theme={theme} uid={uid} />
            {bar.whisker ? (
              <path
                data-chart-mark="whisker"
                d={whiskerPath(bar.whisker, scene.orientation)}
                fill="none"
                className="stroke-foreground"
                strokeWidth={1.25}
              />
            ) : null}
            {bar.rowLabel ? (
              <text
                x={round(bar.rowLabel.x)}
                y={round(bar.rowLabel.y)}
                className="fill-foreground text-[12px]"
              >
                {bar.rowLabel.text === bar.rowLabel.full ? null : (
                  <title>{bar.rowLabel.full}</title>
                )}
                {bar.rowLabel.text}
              </text>
            ) : null}
            {bar.valueLabel ? (
              <text
                x={round(bar.valueLabel.x)}
                y={round(bar.valueLabel.y)}
                textAnchor="end"
                className={cn(
                  "text-[12px] tabular-nums",
                  bar.missing ? "fill-muted-foreground" : "fill-foreground",
                )}
              >
                {bar.valueLabel.text}
              </text>
            ) : null}
          </g>
        );
      })}
    </g>
  );
}

/** Highlight of the inspected bar: a wash over its row and an outline of the mark. */
export function BarFocusMarker({ scene, itemKey }: { scene: BarChartScene; itemKey: string }) {
  const bar = scene.bars.find((candidate) => barItemKey(candidate) === itemKey);
  if (!bar) return null;
  const outline = bar.missing ? missingMark(bar, scene.orientation) : null;
  return (
    <g data-chart-focus={itemKey} pointerEvents="none">
      <rect
        x={round(bar.hit.x)}
        y={round(bar.hit.y)}
        width={round(bar.hit.width)}
        height={round(bar.hit.height)}
        rx={3}
        className="fill-foreground/[0.07]"
      />
      {outline ? (
        <rect {...outline} fill="none" className="stroke-foreground" strokeWidth={1.5} />
      ) : (
        <path
          d={bar.path || undefined}
          fill="none"
          className="stroke-foreground"
          strokeWidth={1.5}
        />
      )}
    </g>
  );
}
