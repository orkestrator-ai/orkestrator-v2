// Test setup file for Bun. tests/register-dom.ts runs first.
// First: Bun fixes a hook's budget when the hook is registered, so the
// isolation modules' cleanup hooks below get the suite's floor only if it is
// set before they load (flaky case 10010).
import "./default-test-timeout";
import "./pin-umask";
import "./isolate-git-config";
import "./isolate-worktree-dir";
import "./isolate-tmpdir";
import "./isolate-report-dir";
import { installBoundedTestDiagnostics } from "./bounded-test-diagnostics";
// Every log area, registered before any test runs. The renderer registers its
// areas after first paint (`apps/web/src/lib/logger.ts`); here a test that
// spies on the console sees each line as it is written, never held.
import "@orkestrator/protocol/logger";

process.env.CODEX_BRIDGE_NO_SERVER ??= "1";

installBoundedTestDiagnostics();

// Mock native backend modules
import { beforeEach, mock } from "bun:test";

// Mock the command invoke function.
mock.module("@/lib/native/backend", () => ({
  invoke: mock(() => Promise.resolve()),
}));

// Mock the event listener
mock.module("@/lib/native/events", () => ({
  listen: mock(() => Promise.resolve(() => {})),
  // An explicit transport (the portal's) is used as given.
  listenOn: mock(
    (
      source:
        { listen(event: string, callback: (payload: unknown) => void): () => void } | undefined,
      event: string,
      handler: (event: { payload: unknown }) => unknown,
    ) =>
      Promise.resolve(source ? source.listen(event, (payload) => handler({ payload })) : () => {}),
  ),
  emit: mock(() => Promise.resolve()),
  NATIVE_EVENT_STREAM_CONNECTED_EVENT: "native-event-stream-connected",
  TERMINAL_EVENT_STREAM_CONNECTED_EVENT: "terminal-event-stream-connected",
}));

// --- Centralised mocks for modules used by multiple test files ---
// Registering these once here prevents conflicting mock.module() calls
// across test files from polluting the Bun module cache.

import {
  mockReadImage,
  mockReadText,
  mockWritePendingText,
  mockWriteText,
} from "./mocks/clipboard";
import {
  mockToast,
  mockToastCustom,
  mockToastDismiss,
  mockToastError,
  mockToastInfo,
  mockToastLoading,
  mockToastPromise,
  mockToastSuccess,
  mockToastWarning,
  resetSonnerMocks,
} from "./mocks/sonner";
import * as realSonner from "../apps/web/node_modules/sonner";

// Mock clipboard plugin (used by PersistentTerminal, useClipboardImagePaste, terminal-paste tests)
mock.module("@/lib/native/clipboard", () => ({
  readImage: mockReadImage,
  readText: mockReadText,
  writeText: mockWriteText,
  writePendingText: mockWritePendingText,
}));

// Sonner is imported throughout the app, so test-local module replacements can
// leak into unrelated suites through Bun's global module cache. Keep one stable
// module shape and share its spy functions with tests that need assertions.
mock.module("sonner", () => ({
  ...realSonner,
  toast: Object.assign(mockToast, realSonner.toast, {
    success: mockToastSuccess,
    error: mockToastError,
    info: mockToastInfo,
    warning: mockToastWarning,
    loading: mockToastLoading,
    custom: mockToastCustom,
    promise: mockToastPromise,
    dismiss: mockToastDismiss,
  }),
}));

beforeEach(resetSonnerMocks);

// The renderer's hydration-request bound is a module singleton. A test that
// leaves reads pending (a never-settling invoke mock) must not hold its slots
// for the next test in the same file.
import {
  environmentRequests,
  hydrationRequests,
} from "../apps/web/src/lib/hydration-request-limiter";
import { hydrationActivity } from "../apps/web/src/lib/hydration-activity";
beforeEach(() => {
  hydrationActivity.resetForTests();
  hydrationRequests.resetForTests();
  environmentRequests.resetForTests();
});

// A compose-draft write that fails in one test is retried on a timer. Cancel
// it so it cannot call the next test's backend mocks.
import { cancelAllDraftWriteRetriesForTests } from "../apps/web/src/lib/compose-draft-retry";
beforeEach(cancelAllDraftWriteRetriesForTests);

// Flow views remember the reader's pinned step, inspector tab and offset in
// session storage. One test's pin must not select a step in the next test.
import { resetFlowReaderStoreForTests } from "../apps/web/src/stores/flowReaderStore";
beforeEach(resetFlowReaderStoreForTests);

// NOTE: @/hooks/useClipboardImagePaste is NOT mocked here because
// useClipboardImagePaste.test.ts needs to import the real module.
// Tests that need it mocked (terminal-paste.test.ts) do so per-file.
