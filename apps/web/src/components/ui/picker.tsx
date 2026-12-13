import type { ReactNode } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";

export interface PickerOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
}

/** A controlled, single-choice picker. Values must be unique, non-empty strings. */
export function Picker<T extends string>({
  label,
  options,
  value,
  onChange,
  placeholder,
  disabled,
}: {
  label: string;
  options: readonly PickerOption<T>[];
  value?: T;
  onChange: (value: T) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const current = options.find((option) => option.value === value);
  return (
    <Select
      value={current?.value ?? ""}
      disabled={disabled || !options.length}
      onValueChange={(next) => {
        const option = options.find((item) => item.value === next);
        if (option && !option.disabled) onChange(option.value);
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label={label}
        title={current?.label}
        className="min-w-0 max-w-full border-border bg-card px-2.5 text-[13px] font-medium text-foreground shadow-none hover:bg-elevated-hover *:data-[slot=select-value]:min-w-0"
      >
        <SelectValue placeholder={placeholder ?? label}>
          {current && (
            <>
              {current.icon}
              <span className="truncate">{current.label}</span>
            </>
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectContent
        position="popper"
        align="start"
        collisionPadding={8}
        className="max-w-[min(24rem,calc(100vw-1rem))] border-border bg-popover"
      >
        {options.map((option) => (
          <SelectItem
            key={option.value}
            value={option.value}
            textValue={option.label}
            disabled={option.disabled}
            className="text-[13px] [overflow-wrap:anywhere] focus:bg-hover focus:ring-1 focus:ring-ring focus:ring-inset data-[state=checked]:font-semibold"
          >
            {option.icon}
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
