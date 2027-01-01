import { useStore } from "zustand";
import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import { Button } from "@/components/ui/button";
import { useWindowScope } from "@/lib/node-scope/providers";
import type { SpokenText } from "@/lib/federation/aggregate";
import { noteDrawerNavigation } from "@/lib/mobile-shell";
import { uiStore } from "@/stores/uiStore";
import { cn } from "@/lib/utils";

export function OrkestratorButton({
  sidebar = false,
  compact = false,
  subtitle,
  nativeTitle = compact && sidebar,
}: {
  sidebar?: boolean;
  compact?: boolean;
  subtitle?: SpokenText;
  /**
   * Show the name as a native title. An icon-only instance needs a visible
   * label: the compact sidebar row and the phone header have no tooltip of
   * their own, while the toolbar wraps the button in one and passes `false`.
   */
  nativeTitle?: boolean;
}) {
  // Even a toolbar rendered inside another machine's workspace returns to
  // the command node. Its selection also clears the previous environment.
  const ui = useWindowScope().commandScope().store(uiStore);
  const active = useStore(ui, (state) => state.selectedProjectId === ORKESTRATOR_WORKSPACE_ID);
  const fullRow = sidebar && !compact;
  return (
    <Button
      variant="ghost"
      size={compact ? "icon" : "sm"}
      className={cn(
        "h-8 shrink-0 gap-2",
        compact && "w-8",
        sidebar && compact && "mx-auto my-1",
        fullRow &&
          "mx-1 mt-1 mb-0.5 h-auto justify-start gap-2.5 border border-transparent py-1.5 pl-4 text-left text-foreground",
        active && "bg-accent text-accent-foreground",
      )}
      aria-label="Orkestrator"
      aria-description={fullRow ? subtitle?.spoken : undefined}
      aria-pressed={active}
      title={nativeTitle ? "Orkestrator" : undefined}
      onClick={() => {
        ui.getState().selectProject(ORKESTRATOR_WORKSPACE_ID, {
          landingTab: "coordinator",
          resetTab: true,
        });
        noteDrawerNavigation();
      }}
    >
      {/* The full row's 32px icon slot crops the logo's transparent border. */}
      <span className={cn("shrink-0 overflow-hidden", fullRow ? "size-8" : "size-5")}>
        <img
          src="./orkestrator.webp"
          alt=""
          className={cn("size-full object-contain", fullRow && "scale-[1.375]")}
        />
      </span>
      {!compact && (
        <span className="flex min-w-0 flex-col">
          <span className="truncate">Orkestrator</span>
          {fullRow && subtitle && (
            <span className="truncate text-[11px] leading-4 font-normal text-muted-foreground">
              {subtitle.text}
            </span>
          )}
        </span>
      )}
    </Button>
  );
}
