/** The desktop host can navigate over saved connections independently of the window's node. */
export function cleanupCoordinatorNavigation() {
  const connections = typeof window === "undefined" ? undefined : window.orkestrator?.connections;
  const find = connections?.findCleanupCoordinator;
  const open = connections?.openWindow;
  return find && open ? { find, open } : null;
}
