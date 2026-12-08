import type { KeyboardEvent } from "react";
import type { McpFormChoice } from "@orkestrator/protocol/mcp-elicitation-form";
import { Button } from "@/components/ui/button";

/**
 * One choice of an MCP form: a labelled single choice or a multi-select,
 * shown with the same option buttons as the question card, and the
 * free-text "Other" field the agent paired with it (agy's `qN_other`).
 *
 * The selected value is always the option's native `const`, never its
 * label, and the Other text stays its own field, so the answer goes back to
 * the agent in exactly the shape its schema asked for.
 */
export function McpFormChoiceField({
  fieldKey,
  title,
  description,
  required,
  multiple,
  minItems = 0,
  maxItems,
  choices,
  value,
  onChange,
  other,
  disabled,
  onSubmitShortcut,
}: {
  fieldKey: string;
  title: string;
  description?: string;
  required: boolean;
  multiple: boolean;
  minItems?: number;
  maxItems?: number;
  choices: McpFormChoice[];
  value: unknown;
  onChange: (next: unknown) => void;
  other?: {
    required: boolean;
    title: string;
    description?: string;
    value: string;
    onChange: (next: string) => void;
  };
  disabled: boolean;
  onSubmitShortcut: (event: KeyboardEvent<HTMLElement>) => void;
}) {
  const selected = multiple
    ? Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : []
    : typeof value === "string"
      ? [value]
      : [];
  const toggle = (choice: string) => {
    const isSelected = selected.includes(choice);
    if (multiple) {
      onChange(
        isSelected
          ? selected.filter((item) => item !== choice)
          : // Keep the schema's option order, not the click order.
            choices
              .map((option) => option.value)
              .filter((item) => item === choice || selected.includes(item)),
      );
    } else {
      onChange(isSelected ? undefined : choice);
    }
  };
  const atMaximum = multiple && maxItems !== undefined && selected.length >= maxItems;
  let hint = "Choose one";
  if (multiple) {
    if (maxItems === 0) hint = "Leave this selection empty";
    else if (minItems === maxItems) hint = `Choose exactly ${minItems}`;
    else if (minItems > 0 && maxItems !== undefined) hint = `Choose ${minItems} to ${maxItems}`;
    else if (minItems > 0) hint = `Choose at least ${minItems}`;
    else if (maxItems !== undefined) hint = `Choose up to ${maxItems}`;
    else hint = "Choose any that apply";
    if (!required && minItems > 0) hint += ", or leave blank";
  }
  return (
    <fieldset className="min-w-0 space-y-2" data-testid="mcp-form-choice" data-field={fieldKey}>
      <legend className="text-xs font-medium">
        {title}
        {required ? " *" : ""}
      </legend>
      {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
      <p className="text-[11px] text-muted-foreground">{hint}</p>
      <div className="flex flex-wrap gap-2">
        {choices.map((choice) => {
          const isSelected = selected.includes(choice.value);
          return (
            <div key={choice.value} className="max-w-full space-y-1">
              <Button
                type="button"
                size="sm"
                variant={isSelected ? "default" : "outline"}
                className="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left"
                disabled={disabled || (atMaximum && !isSelected)}
                aria-pressed={isSelected}
                onClick={() => toggle(choice.value)}
              >
                {choice.label}
              </Button>
              {choice.description ? (
                <p className="max-w-md text-xs text-muted-foreground">{choice.description}</p>
              ) : null}
            </div>
          );
        })}
      </div>
      {other ? (
        <label className="block space-y-1">
          <span className="text-xs font-medium">
            {other.title}
            {other.required ? " *" : ""}
          </span>
          {other.description ? (
            <span className="block text-[11px] text-muted-foreground">{other.description}</span>
          ) : null}
          <textarea
            value={other.value}
            disabled={disabled}
            required={other.required}
            aria-label={`${title}: ${other.title}`}
            rows={2}
            className="w-full resize-y rounded-md border border-border/70 bg-input-surface px-3 py-2 text-xs outline-none focus-hairline"
            onKeyDown={onSubmitShortcut}
            onChange={(event) => other.onChange(event.target.value)}
          />
        </label>
      ) : null}
    </fieldset>
  );
}
