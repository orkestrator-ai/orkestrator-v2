/**
 * The model rows of the agent model picker and the pieces they share with it.
 *
 * Memoised (ui-performance 3002, IN-6d): typing in the picker's search,
 * starring one model or the picker's parent re-rendering re-renders only the
 * rows whose model or favourite state changed. The picker passes a stable
 * favourite handler.
 */
import { memo } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Star } from "lucide-react";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { AgentModel } from "@orkestrator/protocol/native-agent";
import { AgentPlatformIcon } from "@/components/icons/AgentIcons";
import { DropdownMenuRadioItem } from "@/components/ui/dropdown-menu";
import { rowPropsEqual } from "@/lib/row-props-equal";
import { cn } from "@/lib/utils";

export const MODEL_ROW_HEIGHT_CLASS = "h-14";

/**
 * Radix leaves the radio indicator at its static position, which on a two-line
 * row lands between the two lines instead of on the name. Anchor it to the
 * first line box (row padding + one `text-sm` line) so the bullet reads as
 * belonging to the model name.
 */
export const RADIO_ROW_CLASS =
  "items-start py-2 [&>span:first-child]:top-2 [&>span:first-child]:h-5";

const PLATFORM_LABELS: Record<AgentPlatform, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  grok: "Grok",
  pi: "Pi",
  antigravity: "Antigravity",
};

export function modelRowKey(model: AgentModel): string {
  return `${model.platform}:${model.id}`;
}

/**
 * A picker row plus its UI-only availability flag.
 *
 * `unavailable` is what disables a row, never the description text. A catalogue
 * entry is free to carry any description — including this one — without
 * silently becoming unselectable, and the copy can be reworded or localized
 * without re-enabling rows nothing can serve.
 */
export type PickerModel = AgentModel & { unavailable?: boolean };

/**
 * Keeps the picker open after a model, reasoning, or speed choice.
 *
 * The three choices are made together, so closing on each one would force a
 * reopen per column. Radix still delivers the radio group's `onValueChange`
 * when an item's select event is cancelled; only the close is skipped.
 */
export function keepPickerOpen(event: Event) {
  event.preventDefault();
}

interface ModelRowProps {
  model: PickerModel;
  isFavorite: boolean;
  disabled?: boolean;
  sortable?: boolean;
  onToggleFavorite?: (model: AgentModel) => void;
}

/**
 * The model is compared structurally: a favourite missing from the catalogue
 * is a placeholder rebuilt on every list change.
 */
const modelRowPropsEqual = rowPropsEqual<ModelRowProps>("model");

export const ModelRow = memo(function ModelRow({
  model,
  isFavorite,
  disabled,
  sortable = false,
  onToggleFavorite,
}: ModelRowProps) {
  const modelKey = modelRowKey(model);
  return (
    <div className="relative">
      <DropdownMenuRadioItem
        value={modelKey}
        disabled={disabled || model.unavailable === true}
        onSelect={keepPickerOpen}
        className={cn(
          MODEL_ROW_HEIGHT_CLASS,
          RADIO_ROW_CLASS,
          onToggleFavorite && "pr-9",
          sortable && "cursor-grab active:cursor-grabbing",
        )}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate text-sm font-medium">{model.label}</span>
          </span>
          <span className="flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground/80">
            <span
              data-native-model-row-platform={model.platform}
              className="flex shrink-0"
              aria-hidden="true"
            >
              <AgentPlatformIcon platform={model.platform} accent className="size-3" />
            </span>
            <span className="truncate">
              {model.providerLabel ?? PLATFORM_LABELS[model.platform]}
            </span>
            {model.connected === false ? (
              // Still selectable: the report can predate a sign-in.
              <span className="shrink-0 text-amber-300/90">· Not connected</span>
            ) : null}
          </span>
        </span>
      </DropdownMenuRadioItem>
      {onToggleFavorite ? (
        <button
          type="button"
          aria-label={`${isFavorite ? "Remove" : "Add"} ${model.label} ${isFavorite ? "from" : "to"} favorites`}
          aria-pressed={isFavorite}
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onToggleFavorite(model);
          }}
          className="absolute right-1 top-1/2 z-10 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-amber-400"
        >
          <Star className={cn("size-3.5", isFavorite && "fill-amber-400 text-amber-400")} />
        </button>
      ) : null}
    </div>
  );
}, modelRowPropsEqual);

export const SortableModelRow = memo(function SortableModelRow({
  model,
  isFavorite,
  disabled,
  onToggleFavorite,
}: Omit<ModelRowProps, "sortable">) {
  const modelKey = modelRowKey(model);
  const { setNodeRef, attributes, listeners, transform, transition, isDragging } = useSortable({
    id: modelKey,
  });
  return (
    <div
      ref={setNodeRef}
      data-favorite-sortable={modelKey}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn("select-none", isDragging && "z-10 opacity-50")}
      onContextMenu={(event) => event.preventDefault()}
      {...attributes}
      {...listeners}
    >
      <ModelRow
        model={model}
        isFavorite={isFavorite}
        disabled={disabled}
        sortable
        onToggleFavorite={onToggleFavorite}
      />
    </div>
  );
}, modelRowPropsEqual);
