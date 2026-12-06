import { lazy } from "react";
import { LazyLoadBoundary } from "@/components/LazyLoadBoundary";
import { useOpenedOnce } from "@/components/LazyDialogSlot";
import { useArtifactLiveHostStore } from "@/stores/artifactLiveHostStore";

const ArtifactLiveHost = lazy(async () => ({
  default: (await import("./ArtifactLiveHost")).ArtifactLiveHost,
}));

/**
 * The window's interactive-artifact host, loaded once an artifact first runs
 * (or asks to replace one) rather than with the shell (plan item 2003). Until
 * then the host would render nothing; afterwards it stays mounted.
 */
export function LazyArtifactLiveHost() {
  const needed = useArtifactLiveHostStore(
    (state) => state.active !== null || state.pendingSwitch !== null,
  );
  const loaded = useOpenedOnce(needed);
  if (!loaded) return null;
  return (
    <LazyLoadBoundary>
      <ArtifactLiveHost />
    </LazyLoadBoundary>
  );
}
