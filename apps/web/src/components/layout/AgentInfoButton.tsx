import { useLayoutEffect, useRef, useState } from "react";
import { LazyLoadBoundary } from "@/components/LazyLoadBoundary";
import { Button } from "@/components/ui/button";
import type { AgentInfoPopover, AgentInfoButtonProps } from "./AgentInfoPopover";
import { AgentInfoFrame, AgentInfoTrigger } from "./AgentInfoTrigger";

export { AgentInfoTrigger } from "./AgentInfoTrigger";

type Popover = typeof AgentInfoPopover;
let loadedPopover: Popover | undefined;
let popoverRequest: Promise<Popover> | undefined;

/** Share a hover, focus or click request across triggers. */
export function preloadAgentInfoPopover(): Promise<Popover> {
  popoverRequest ??= import("./AgentInfoPopover").then(
    (module) => (loadedPopover = module.AgentInfoPopover),
    (error: unknown) => {
      popoverRequest = undefined;
      throw error;
    },
  );
  return popoverRequest;
}

export function AgentInfoButton({
  activeTab,
  mobile = false,
  loadPopover = preloadAgentInfoPopover,
}: AgentInfoButtonProps & { loadPopover?: () => Promise<Popover> }) {
  const [Panel, setPanel] = useState<Popover>();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<{ toggle(): void }>(null);
  const activation = useRef<object | null>(null);
  const busy = open && !Panel;

  useLayoutEffect(() => {
    if (!busy) return;
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      activation.current = null;
      setOpen(false);
    };
    window.addEventListener("keydown", cancelOnEscape, { capture: true });
    return () => window.removeEventListener("keydown", cancelOnEscape, { capture: true });
  }, [busy]);

  // Release a pending click's ownership when its title bar goes away.
  useLayoutEffect(
    () => () => {
      activation.current = null;
    },
    [],
  );

  const toggle = () => {
    if (panelRef.current) {
      panelRef.current.toggle();
      return;
    }
    if (open) {
      activation.current = null;
      setOpen(false);
      return;
    }
    setFailed(false);
    setOpen(true);
    const preloaded = loadPopover === preloadAgentInfoPopover ? loadedPopover : undefined;
    if (preloaded) {
      setPanel(() => preloaded);
      return;
    }
    const attempt = {};
    activation.current = attempt;
    void loadPopover().then(
      (popover) => {
        if (activation.current !== attempt) return;
        activation.current = null;
        setPanel(() => popover);
      },
      () => {
        if (activation.current !== attempt) return;
        activation.current = null;
        setOpen(false);
        setFailed(true);
      },
    );
  };

  return (
    <AgentInfoFrame mobile={mobile}>
      <AgentInfoTrigger
        ref={triggerRef}
        open={open}
        busy={busy}
        mobile={mobile}
        panelMounted={!!Panel}
        onPreload={() => {
          void loadPopover().catch(() => undefined);
        }}
        onClick={toggle}
      />
      {Panel && (
        <LazyLoadBoundary
          renderError={() => null}
          onError={() => {
            setPanel(undefined);
            setOpen(false);
            setFailed(true);
          }}
        >
          <Panel
            ref={panelRef}
            activeTab={activeTab}
            onOpenChange={setOpen}
            triggerRef={triggerRef}
          />
        </LazyLoadBoundary>
      )}
      {failed && (
        <div className="absolute right-0 top-full z-50 w-[min(calc(100vw-1rem),20rem)] rounded-md border bg-popover p-3 text-sm text-popover-foreground shadow-md">
          <p role="alert">Could not load agent information.</p>
          <div className="mt-2 flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => window.location.reload()}
            >
              Reload application
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setFailed(false);
                triggerRef.current?.focus();
              }}
            >
              Dismiss
            </Button>
          </div>
        </div>
      )}
    </AgentInfoFrame>
  );
}
