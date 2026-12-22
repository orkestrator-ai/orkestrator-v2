import * as React from "react";

/**
 * Mounts a portal one layout pass after the surface it is written in.
 *
 * Overlays share one `z-50` layer, so the one later in `document.body` is on
 * top. Radix's portal used to wait for this pass itself; since
 * `@radix-ui/react-portal` 1.3 it mounts at once, and React inserts children
 * before their parents. A dialog that opens (or remounts, as on returning to a
 * tab) with a confirmation or menu already open inside it would then cover it.
 *
 * A closed overlay keeps this mounted, so opening one later adds no pass.
 */
export function AfterParentPortal({ children }: { children: React.ReactNode }): React.ReactNode {
  const [parentPlaced, setParentPlaced] = React.useState(false);
  React.useLayoutEffect(() => {
    // The extra pass is the purpose: it puts this portal in a later commit than
    // its parent. Nothing available during render says the parent is in place.
    // oxlint-disable-next-line react/set-state-in-effect
    setParentPlaced(true);
  }, []);
  return parentPlaced ? children : null;
}
