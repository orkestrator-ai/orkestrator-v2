# Preview Vite fixture

Pinned `vite` 7.3.6 application used to validate HMR through the preview
transports. Install into an isolated copy, never into the workspace:

```bash
cp -R test-fixtures/preview-vite /tmp/preview-vite && cd /tmp/preview-vite
bun install && bun run dev
```

Editing `src/label.js` must update `#app` and increment
`document.body.dataset.hmrUpdates` without a full reload.

No `allowedHosts` or `hmr` configuration is needed: preview routes present
`Host: localhost:<port>` upstream. The opt-in transport check runs against the
installed copy:

```bash
ORKESTRATOR_TEST_PREVIEW_VITE_DIR=/tmp/preview-vite \
  bun test apps/backend/src/preview-vite.test.ts
```

The checks (this one and the Vite case in `e2e/preview/private-origin.spec.ts`)
leave `vite.config.js` alone, because it models a real application. They start
Vite through `apps/backend/src/preview-vite-fixture.ts`, which passes
`--config` a generated file in a temporary directory: it loads this fixture's
config and only sets `server.watch` to `{ usePolling: true, interval: 100 }`.
On macOS the default watcher uses FSEvents, which on a loaded host can deliver
the edit to `src/label.js` late or not at all, so no HMR update is sent (flake
1303 in `docs/tests/flaky-tests/previews-annotations-and-gateway/`). Polling
makes the checks independent of that; a manual `bun run dev` keeps Vite's
default watcher.
