import { Loader2, Play } from "lucide-react";
import { Button } from "@/components/ui/button";

/** The launcher owns confirmation. Stop the click and drag gesture at the card boundary. */
export function TicketBuildButton({
  title,
  busy,
  onBuild,
}: {
  title: string;
  busy: boolean;
  onBuild: () => void;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-7 px-2.5 text-xs disabled:pointer-events-auto disabled:cursor-not-allowed"
      aria-label={(busy ? "Building " : "Build ") + title}
      disabled={busy}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        onBuild();
      }}
    >
      {busy ? (
        <Loader2 aria-hidden className="animate-spin" />
      ) : (
        <Play aria-hidden className="size-3 fill-current" />
      )}
      {busy ? "Building" : "Build"}
    </Button>
  );
}
