import type { CSSProperties, ReactNode, Ref } from "react";
import { Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** The id of the agent-information popover, once it is mounted. */
export const AGENT_INFO_POPOVER_ID = "agent-information-popover";

/** The agent-information trigger; `remote` is an inert one while another node's scope opens. */
export function AgentInfoTrigger({
  open,
  mobile = false,
  remote = false,
  panelMounted = true,
  busy = false,
  autoFocus = false,
  onClick,
  onPreload,
  ref,
}: {
  open: boolean;
  mobile?: boolean;
  remote?: boolean;
  /** False until the popover's code has loaded: the trigger controls nothing yet. */
  panelMounted?: boolean;
  /** The popover's code is loading after a click. */
  busy?: boolean;
  /** Takes focus when mounted, for a trigger that replaces a focused one. */
  autoFocus?: boolean;
  onClick: () => void;
  /** Starts fetching the popover's code when the pointer or focus arrives. */
  onPreload?: () => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <Button
      ref={ref}
      variant={open ? "secondary" : "ghost"}
      size="icon"
      className={mobile ? "h-9 w-9" : "h-8 w-8 text-muted-foreground hover:text-foreground"}
      autoFocus={autoFocus}
      onClick={onClick}
      onPointerEnter={onPreload}
      onFocus={onPreload}
      aria-label={open ? "Close agent information" : "Open agent information"}
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-busy={busy || undefined}
      aria-controls={remote || !panelMounted ? undefined : AGENT_INFO_POPOVER_ID}
    >
      <Info className={mobile ? "h-4.5 w-4.5" : "h-4 w-4"} />
    </Button>
  );
}

/** The trigger's box in the title bar, the same before and after the popover loads. */
export function AgentInfoFrame({
  mobile = false,
  children,
}: {
  mobile?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn("relative", mobile ? "h-9 w-9" : "h-8 w-8")}
      style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
      onMouseDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  );
}
