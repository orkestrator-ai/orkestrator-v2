import { BRIDGE_DIAGNOSTICS_LOG_AREA, BRIDGE_LOG_SCOPE } from "./log-policy.js";
import type { LogAreaSpec } from "./log-vocabulary/define.js";
import { LOG_VOCABULARY } from "./log-vocabulary/index.js";

// The areas the "Log detail" settings screen lists. Kept out of
// `log-policy.ts`, which every renderer loads at startup through the config
// defaults, because this list reads the whole vocabulary (efficiency item 2011).

/** One area the settings screen offers an override for. */
export interface LogDetailArea {
  area: string;
  description: string;
}

// Listed even while no call site uses them: the bridges' `console.*` lines move
// onto these areas separately, and the snapshots already follow this setting.
const BRIDGE_DETAIL_AREAS: readonly LogDetailArea[] = [
  {
    area: BRIDGE_LOG_SCOPE,
    description: "Every agent bridge, including its diagnostic snapshots.",
  },
  {
    area: BRIDGE_DIAGNOSTICS_LOG_AREA,
    description:
      "Metadata snapshots of agent turns and bridge processes. Info writes lifecycle, stalls and a ten-minute keepalive; Debug adds one every minute, including for turns already running; Trace also writes each change as it happens.",
  },
];

/** The areas the settings screen offers an override for. */
export function logDetailAreas(): LogDetailArea[] {
  const areas = new Map(BRIDGE_DETAIL_AREAS.map((entry) => [entry.area, entry]));
  const vocabulary = LOG_VOCABULARY as Readonly<Record<string, LogAreaSpec>>;
  for (const area of Object.keys(vocabulary).sort()) {
    // Renderer-only levels come from orkestrator:debug at startup, not live policy.
    // The shared terminal area also has backend sites, which do follow live policy.
    if (area.startsWith("web.") || area.startsWith("terminal.")) continue;
    if (!areas.has(area)) areas.set(area, { area, description: vocabulary[area]!.description });
  }
  return Array.from(areas.values());
}
