import { LOG_LEVELS, type LogLevel } from "@/lib/logger";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const LEVEL_LABELS: Readonly<Record<LogLevel, string>> = {
  error: "Errors",
  warn: "Warnings",
  info: "Info",
  debug: "Debug",
  trace: "Trace",
};

/** Stands for "no level of its own" in {@link LogLevelSelect}. */
export const INHERIT = "inherit";

export function LogLevelSelect({
  id,
  label,
  value,
  inherit,
  onChange,
}: {
  id?: string;
  label: string;
  value: LogLevel | typeof INHERIT;
  inherit?: string;
  onChange: (value: LogLevel | typeof INHERIT) => void;
}) {
  return (
    <Select value={value} onValueChange={(next) => onChange(next as LogLevel | typeof INHERIT)}>
      <SelectTrigger id={id} aria-label={label} className="w-40">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {inherit ? <SelectItem value={INHERIT}>{inherit}</SelectItem> : null}
        {LOG_LEVELS.map((level) => (
          <SelectItem key={level} value={level}>
            {LEVEL_LABELS[level]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
