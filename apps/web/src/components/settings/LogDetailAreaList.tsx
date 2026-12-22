import { useMemo } from "react";

import type { LogLevel } from "@/lib/logger";
import { logDetailAreas } from "@orkestrator/protocol/log-detail-areas";
import type { LogDetail } from "@orkestrator/protocol/log-policy";

import { INHERIT, LogLevelSelect } from "./LogLevelSelect";

/**
 * Every log area with its own level. `logDetailAreas` reads the whole log
 * vocabulary, so `LogDetailSettings` loads this list on demand: imported from
 * the settings form it would ship every log description with the idle
 * Settings preload.
 */
export function LogDetailAreaList({
  areaLevels,
  onChange,
}: {
  areaLevels: LogDetail["areaLevels"];
  onChange: (area: string, level: LogLevel | typeof INHERIT) => void;
}) {
  const areas = useMemo(() => logDetailAreas(), []);
  return (
    <ul className="mt-3 rounded-lg border border-zinc-800 bg-zinc-900/40 divide-y divide-zinc-800">
      {areas.map(({ area, description }) => (
        <li
          key={area}
          className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
        >
          <div className="min-w-0">
            <p className="font-mono text-xs text-foreground">{area}</p>
            <p className="mt-1 text-xs text-muted-foreground">{description}</p>
          </div>
          <div className="shrink-0">
            <LogLevelSelect
              label={`Log level for ${area}`}
              value={areaLevels[area] ?? INHERIT}
              inherit="Inherit"
              onChange={(level) => onChange(area, level)}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}
