import { useSyncExternalStore } from "react";
import { Flame } from "lucide-react";
import type { KeepAwakeApi } from "@orkestrator/protocol/keep-awake";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useKeepAwake } from "@/hooks/useKeepAwake";
import { keepAwakeApi } from "@/lib/native/keep-awake";
import { cn } from "@/lib/utils";

function subscribeVisibility(listener: () => void): () => void {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}
const isDocumentHidden = () => document.visibilityState === "hidden";

/** Lit and moving while on, the same outline unlit while off. `index.css` has the motion. */
function FlameIcon({ lit }: { lit: boolean }) {
  const hidden = useSyncExternalStore(subscribeVisibility, isDocumentHidden, () => false);
  return (
    <span
      aria-hidden
      className="keep-awake-flame relative inline-flex size-4 shrink-0"
      data-lit={lit || undefined}
      data-paused={hidden || undefined}
    >
      <Flame className={cn("size-4", lit && "fill-orange-500/70 text-orange-400")} />
      {lit && (
        <span className="keep-awake-flame-core absolute inset-x-0 bottom-[2px] flex justify-center">
          <Flame className="size-2 fill-amber-200 text-amber-200" />
        </span>
      )}
    </span>
  );
}

function KeepAwakeToggle({ api, mobile }: { api: KeepAwakeApi; mobile: boolean }) {
  const { enabled, toggle } = useKeepAwake(api);
  const lit = enabled === true;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size={mobile ? "sm" : "icon"}
          className={cn("h-8 gap-1", !mobile && "w-8 text-muted-foreground hover:text-foreground")}
          aria-label="Keep this computer awake"
          aria-pressed={lit}
          disabled={enabled === null}
          onClick={toggle}
        >
          <FlameIcon lit={lit} />
          {mobile && <span className="truncate text-xs">Keep awake</span>}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-72 space-y-1 text-pretty">
        <p className="font-medium">Keep awake is {lit ? "on" : "off"}</p>
        <p className="text-muted-foreground">
          {lit
            ? "The computer running this app won’t go to sleep on its own while Orkestrator is open. The screen can still turn off."
            : "The computer running this app sleeps as normal. Turn on to keep it awake while Orkestrator is open."}
        </p>
        <p className="text-muted-foreground">
          This never affects another machine whose workspace you are viewing. Closing the lid or
          running out of battery can still put this computer to sleep.
        </p>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Keeps the computer the desktop app runs on awake, whichever machine's
 * workspace the window shows. A browser or phone has no such switch, so
 * nothing is rendered there. See docs/architecture/keep-awake.md.
 */
export function KeepAwakeButton({ mobile = false }: { mobile?: boolean }) {
  const api = keepAwakeApi();
  return api ? <KeepAwakeToggle api={api} mobile={mobile} /> : null;
}
