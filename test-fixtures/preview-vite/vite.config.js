// Pinned fixture for preview transport tests. It is intentionally not a
// workspace package: its Vite version is the *application's* version, which is
// independent of the Vite that builds Orkestrator's own renderer.
//
// No host or HMR configuration is needed: both preview routes present
// `Host: localhost:<port>` upstream and map the service's own `Origin` to that
// private origin, so Vite's host check and HMR client work unchanged.
// `apps/backend/src/preview-vite.test.ts` verifies this.
//
// The opt-in checks load this file through a generated config that switches
// only the file watcher to polling (`apps/backend/src/preview-vite-fixture.ts`),
// so they do not depend on macOS FSEvents delivery. Keep this file a real app's
// config; put test-only settings there instead.
export default {};
