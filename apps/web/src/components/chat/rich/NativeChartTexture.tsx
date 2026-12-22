import {
  CHART_TEXTURE_INK,
  CHART_TEXTURES,
  chartScreenTexture,
  chartStaticTexture,
  type ChartTheme,
} from "@orkestrator/protocol/chart-svg";

/**
 * Fill textures on screen, by the rule beside `CHART_TEXTURES`: always for a
 * slot past the palette, whose colour repeats an earlier one, and otherwise
 * only in forced colours and in print, where hue cannot be relied on.
 */

function textureId(uid: string, texture: number): string {
  return `${uid}-texture-${texture}`;
}

export function TextureDefs({ uid, theme }: { uid: string; theme: ChartTheme }) {
  const ink = CHART_TEXTURE_INK[theme];
  return (
    <defs>
      {CHART_TEXTURES.map((path, index) =>
        path === null ? null : (
          <pattern
            key={index}
            id={textureId(uid, index)}
            width={6}
            height={6}
            patternUnits="userSpaceOnUse"
          >
            {path === "dots" ? (
              <circle cx={3} cy={3} r={1.2} fill={ink} className="forced-colors:fill-[Canvas]" />
            ) : (
              <path
                d={path}
                stroke={ink}
                strokeWidth={1.2}
                fill="none"
                className="forced-colors:stroke-[Canvas]"
              />
            )}
          </pattern>
        ),
      )}
    </defs>
  );
}

export function TextureOverlay({ uid, slot, d }: { uid: string; slot: number; d: string }) {
  const onScreen = chartScreenTexture(slot);
  if (onScreen > 0) {
    return (
      <path
        data-chart-texture="screen"
        d={d}
        fill={`url(#${textureId(uid, onScreen)})`}
        fillRule="evenodd"
        pointerEvents="none"
      />
    );
  }
  const texture = chartStaticTexture(slot);
  if (CHART_TEXTURES[texture] === null) return null;
  return (
    <path
      data-chart-texture="static"
      d={d}
      fill={`url(#${textureId(uid, texture)})`}
      fillRule="evenodd"
      pointerEvents="none"
      className="hidden print:block forced-colors:block"
    />
  );
}
