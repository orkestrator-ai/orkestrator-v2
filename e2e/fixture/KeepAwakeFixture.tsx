import { AlertsButton } from "../../apps/web/src/components/files-panel/LazyFilesPanel";
import {
  AgentInfoFrame,
  AgentInfoTrigger,
} from "../../apps/web/src/components/layout/AgentInfoTrigger";
import { KeepAwakeButton } from "../../apps/web/src/components/layout/KeepAwakeButton";
import { useAlertsStore } from "../../apps/web/src/stores/alertsStore";

/** `?on` starts lit; `?refuse` is a system that will not block sleep. */
export function installKeepAwakeFixture() {
  const query = new URLSearchParams(window.location.search);
  let enabled = query.has("on");
  const listeners = new Set<(enabled: boolean) => void>();
  window.orkestrator = {
    keepAwake: {
      get: async () => ({ enabled }),
      set: async (next: boolean) => {
        if (next && query.has("refuse")) return { enabled: false, failure: "refused" as const };
        enabled = next;
        for (const listener of listeners) listener(next);
        return { enabled };
      },
      onChange(listener: (enabled: boolean) => void) {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    },
  } as Window["orkestrator"];
  useAlertsStore.setState((state) => ({ counts: { ...state.counts, "needs-you": 2 } }));
}

/** The title bar's right end, as `AppShell` composes it. */
export function KeepAwakeFixture() {
  return (
    <main className="min-h-screen bg-background text-foreground">
      <header
        data-testid="keep-awake-title-bar"
        className="flex h-[38px] items-center justify-end border-b border-border/80 bg-chrome px-1.5"
      >
        <div className="flex items-center gap-1">
          <AlertsButton />
          <KeepAwakeButton />
          <AgentInfoFrame>
            <AgentInfoTrigger open={false} onClick={() => undefined} />
          </AgentInfoFrame>
        </div>
      </header>
    </main>
  );
}
