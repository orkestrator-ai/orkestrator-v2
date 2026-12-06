import { useRef, useState } from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { LazyLoadBoundary } from "@/components/LazyLoadBoundary";
import type { AgentInfoButtonProps } from "./AgentInfoPopover";
import { AgentInfoFrame, AgentInfoTrigger } from "./AgentInfoTrigger";

export { AgentInfoTrigger } from "./AgentInfoTrigger";

/**
 * The popover and its panels: the title bar shows only the trigger at first
 * paint, and this code loads when the pointer or focus reaches it, or at the
 * first click (efficiency item 2011).
 */
const AgentInfoPopover = lazyWithPreload(() =>
  import("./AgentInfoPopover").then((module) => module.AgentInfoPopover),
);

/** Fetches the popover's code; tests await it so a first open renders at once. */
export function preloadAgentInfoPopover(): Promise<unknown> {
  return AgentInfoPopover.preload();
}

function preloadQuietly(): void {
  // A failed fetch is retried by the click, which reports it through the boundary.
  AgentInfoPopover.preload().catch(() => undefined);
}

/**
 * The agent-information trigger. Until its first use it is the trigger alone;
 * the first click mounts the popover, open, which then stays mounted. While its
 * code loads the trigger shows as pressed and busy, and a second click cancels.
 */
export function AgentInfoButton({ activeTab, mobile = false }: AgentInfoButtonProps) {
  const [activation, setActivation] = useState<{ focusTrigger: boolean } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  if (!activation) {
    return (
      <AgentInfoFrame mobile={mobile}>
        <AgentInfoTrigger
          ref={triggerRef}
          open={false}
          mobile={mobile}
          panelMounted={false}
          onPreload={preloadQuietly}
          onClick={() =>
            setActivation({ focusTrigger: document.activeElement === triggerRef.current })
          }
        />
      </AgentInfoFrame>
    );
  }

  return (
    <LazyLoadBoundary
      loadingFallback={
        <AgentInfoFrame mobile={mobile}>
          <AgentInfoTrigger
            open
            busy
            autoFocus={activation.focusTrigger}
            mobile={mobile}
            panelMounted={false}
            onClick={() => setActivation(null)}
          />
        </AgentInfoFrame>
      }
    >
      <AgentInfoPopover
        activeTab={activeTab}
        mobile={mobile}
        initiallyOpen
        focusTriggerOnMount={activation.focusTrigger}
      />
    </LazyLoadBoundary>
  );
}
