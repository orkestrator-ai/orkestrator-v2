import { ipcErrorMessage } from "./contract/ipc-error.js";
import { describe, expect, test } from "bun:test";
import {
  countTabsTowardLimit,
  hasRoomForTab,
  isPaneLayoutUnsupportedVersion,
  MAX_TABS_PER_ENVIRONMENT,
  isPaneLayoutRevisionConflict,
  LEGACY_PANE_LAYOUT_VERSION,
  PANE_LAYOUT_VERSION,
  PANE_LAYOUT_REVISION_CONFLICT_MARKER,
  paneLayoutRevisionConflictMessage,
  paneLayoutUnsupportedVersionMessage,
} from "./pane-layout";

test("owns the pane layout schema versions shared by web and backend", () => {
  expect(LEGACY_PANE_LAYOUT_VERSION).toBe(1);
  expect(PANE_LAYOUT_VERSION).toBe(3);
});

test("recognizes unsupported-version errors through transport prefixes", () => {
  const message = paneLayoutUnsupportedVersionMessage(3);
  expect(message).toBe("Unsupported pane layout version: 3");
  expect(isPaneLayoutUnsupportedVersion(new Error(message))).toBe(true);
  expect(isPaneLayoutUnsupportedVersion(new Error(`IPC failed: ${message}`))).toBe(true);
  expect(isPaneLayoutUnsupportedVersion(message)).toBe(false);
});

describe("paneLayoutRevisionConflictMessage", () => {
  test("names both revisions and leads with the shared marker", () => {
    const message = paneLayoutRevisionConflictMessage(3, 7);

    expect(message).toBe("Pane layout revision conflict: expected 3, current 7");
    expect(message.startsWith(PANE_LAYOUT_REVISION_CONFLICT_MARKER)).toBe(true);
    expect(isPaneLayoutRevisionConflict(new Error(message))).toBe(true);
  });
});

describe("isPaneLayoutRevisionConflict", () => {
  test("recognizes the message each transport actually delivers", () => {
    const raw = paneLayoutRevisionConflictMessage(1, 2);

    // Gateway path: apps/backend/src/gateway.ts returns { error: message } and
    // the browser client rethrows it verbatim.
    expect(isPaneLayoutRevisionConflict(new Error(raw))).toBe(true);
    // Electron path: ipcRenderer.invoke re-wraps a rejected handler error, so
    // the marker is no longer at the start of the message.
    expect(
      isPaneLayoutRevisionConflict(
        new Error(`Error invoking remote method 'orkestrator:invoke': Error: ${raw}`),
      ),
    ).toBe(true);
  });

  test("reads the registered code first, from every transport", () => {
    const coded = Object.assign(new Error("reworded"), {
      code: "pane-layout-revision-conflict",
    });
    // In process and over the gateway (the code is kept on the error).
    expect(isPaneLayoutRevisionConflict(coded)).toBe(true);
    // Over Electron IPC: only the message crosses, led by the code.
    expect(isPaneLayoutRevisionConflict(new Error(ipcErrorMessage(coded) ?? ""))).toBe(true);
    // A different registered code decides against, even beside the marker.
    expect(
      isPaneLayoutRevisionConflict(
        Object.assign(new Error(paneLayoutRevisionConflictMessage(1, 2)), {
          code: "design-revision-conflict",
        }),
      ),
    ).toBe(false);
  });

  test("does not fire for other failures or non-errors", () => {
    expect(isPaneLayoutRevisionConflict(new Error("Environment not found: env-1"))).toBe(false);
    expect(
      isPaneLayoutRevisionConflict(new Error("Pane layout root exceeds the 256 KB limit")),
    ).toBe(false);
    // A bare marker with no revisions still counts: the retry path only needs
    // to know the save lost a race, not by how much.
    expect(isPaneLayoutRevisionConflict(new Error(PANE_LAYOUT_REVISION_CONFLICT_MARKER))).toBe(
      true,
    );
    // Anything that is not an Error carries no message to match against.
    expect(isPaneLayoutRevisionConflict(paneLayoutRevisionConflictMessage(1, 2))).toBe(false);
    expect(isPaneLayoutRevisionConflict(null)).toBe(false);
    expect(isPaneLayoutRevisionConflict(undefined)).toBe(false);
    expect(isPaneLayoutRevisionConflict({ message: paneLayoutRevisionConflictMessage(1, 2) })).toBe(
      false,
    );
  });
});

describe("the tab limit", () => {
  const plain = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ id: `t${index}`, type: "plain" }));
  const design = (id: string) => ({ id, type: "design-canvas" });

  test("counts the tabs a tab bar shows, not a design's embedded agent", () => {
    const tabs = [
      ...plain(3),
      design("d1"),
      { id: "a1", type: "claude", embeddedIn: "d1" },
      design("d2"),
      { id: "a2", type: "codex", embeddedIn: "d2" },
    ];
    expect(countTabsTowardLimit(tabs)).toBe(5);
  });

  test("still counts orphaned, nested and second embeddings", () => {
    const tabs = [
      design("d1"),
      { id: "a1", type: "claude", embeddedIn: "d1" },
      { id: "a2", type: "claude", embeddedIn: "d1" },
      { id: "a3", type: "claude", embeddedIn: "gone" },
      { id: "d2", type: "design-canvas", embeddedIn: "d1" },
    ];
    expect(countTabsTowardLimit(tabs)).toBe(4);
  });

  test("a design's first agent fits at the limit; anything else does not", () => {
    const full = [...plain(MAX_TABS_PER_ENVIRONMENT - 1), design("d1")];
    expect(hasRoomForTab(full)).toBe(false);
    expect(hasRoomForTab(full, { type: "claude", embeddedIn: "d1" })).toBe(true);
    expect(
      hasRoomForTab([...full, { id: "a1", type: "claude", embeddedIn: "d1" }], {
        type: "codex",
        embeddedIn: "d1",
      }),
    ).toBe(false);
    expect(hasRoomForTab(plain(MAX_TABS_PER_ENVIRONMENT - 1))).toBe(true);
    expect(hasRoomForTab(plain(2), {}, 2)).toBe(false);
  });
});
