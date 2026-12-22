import type { ReactNode } from "react";
import { Ellipsis } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export interface ArtifactAction {
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  /** Shown under the label: what a reader should know before choosing it. */
  note?: string;
}

/**
 * The actions of a frameless artifact, in a row of their own above its right
 * edge. They appear while the pointer is on the artifact or focus is in it, and
 * stay put where there is no hover. The row keeps its height either way and is
 * never over the page: a control in the page's top right corner stays usable,
 * and showing the actions moves nothing. The artifact's `figure` is the
 * `group/artifact`.
 */
export function ArtifactActions({
  children,
  title,
  details,
  views,
  view,
  onView,
  actions,
  diagnostics,
  onDiagnostics,
}: {
  /** The one or two buttons worth reaching without the menu. */
  children: ReactNode;
  title: string;
  details: ReactNode;
  views: ReadonlyArray<{ value: string; label: string }>;
  view: string;
  onView: (value: string) => void;
  actions: readonly ArtifactAction[];
  diagnostics: boolean;
  onDiagnostics: (shown: boolean) => void;
}) {
  return (
    <div data-artifact-actions-row="true" className="-mt-2 flex justify-end pb-1">
      <div
        role="toolbar"
        aria-label="Artifact actions"
        data-rich-chrome="true"
        className="flex select-none items-center gap-0.5 rounded-md border border-border bg-background p-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/artifact:opacity-100 has-data-[state=open]:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100"
      >
        {children}
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label="More artifact actions"
            title="More actions"
            className="inline-flex h-6 min-w-6 items-center justify-center rounded px-1 text-muted-foreground outline-none transition-colors hover:bg-elevated hover:text-foreground focus-hairline data-[state=open]:bg-elevated"
          >
            <Ellipsis aria-hidden="true" className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            <DropdownMenuLabel className="flex flex-col gap-0.5">
              <span className="truncate">{title}</span>
              <span className="text-xs font-normal text-muted-foreground">{details}</span>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuRadioGroup value={view} onValueChange={onView}>
              {views.map((item) => (
                <DropdownMenuRadioItem key={item.value} value={item.value}>
                  {item.label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            {actions.map((action) => (
              <DropdownMenuItem
                key={action.label}
                disabled={action.disabled}
                onSelect={action.onSelect}
                aria-label={action.note ? `${action.label}. ${action.note}` : undefined}
              >
                {action.icon}
                <span className="flex min-w-0 flex-col">
                  <span>{action.label}</span>
                  {action.note ? (
                    <span className="text-xs text-muted-foreground">{action.note}</span>
                  ) : null}
                </span>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem
              checked={diagnostics}
              onCheckedChange={(checked) => onDiagnostics(checked === true)}
            >
              Diagnostics
            </DropdownMenuCheckboxItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
