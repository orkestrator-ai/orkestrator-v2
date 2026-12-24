import { describe, expect, test } from "bun:test";
import {
  parseCoordinatorPaneLayoutRecord,
  parseCoordinatorPaneLayoutSaveResult,
  type CoordinatorPaneLayout,
} from "./coordinator-pane-layout.js";
import {
  isCoordinatorWakeAttentionEvent,
  isEnvironmentAttentionEvent,
} from "./environment-attention.js";
import {
  NOTICE_DISMISSAL_LIMITS,
  normalizeNoticeDismissalSessions,
  parseNoticeDismissalSnapshot,
} from "./notice-dismissals.js";
import {
  normalizeSidebarViewSettings,
  parseSidebarViewSettingsSnapshot,
  SIDEBAR_VIEW_DEFAULTS,
} from "./sidebar-view-settings.js";

const layout: CoordinatorPaneLayout = {
  root: { kind: "leaf", id: "pane", conversationIds: ["a"], activeConversationId: "a" },
  activePaneId: "pane",
};

describe("coordinator pane layout records", () => {
  test("parse a stored record and reject malformed ones", () => {
    const record = { projectId: "p", layout, revision: 3, updatedAt: "2026-11-01T00:00:00.000Z" };
    expect(parseCoordinatorPaneLayoutRecord(record)).toEqual(record);
    expect(parseCoordinatorPaneLayoutRecord({ ...record, revision: 0 })).toBeNull();
    expect(parseCoordinatorPaneLayoutRecord({ ...record, layout: { root: null } })).toBeNull();
    expect(parseCoordinatorPaneLayoutSaveResult({ status: "saved", record })).toEqual({
      status: "saved",
      record,
    });
    expect(parseCoordinatorPaneLayoutSaveResult({ status: "conflict", current: null })).toEqual({
      status: "conflict",
      current: null,
    });
    expect(parseCoordinatorPaneLayoutSaveResult(undefined)).toBeNull();
  });
});

describe("notice dismissals", () => {
  test("normalization drops invalid entries, de-duplicates and bounds each session", () => {
    const many = Array.from(
      { length: NOTICE_DISMISSAL_LIMITS.occurrencesPerSession + 3 },
      (_, i) => `n${i}`,
    );
    const sessions = normalizeNoticeDismissalSessions([
      { sessionIdentity: "s", occurrenceIds: ["x", "x", 3] },
      { sessionIdentity: "", occurrenceIds: ["y"] },
      { sessionIdentity: "t", occurrenceIds: many },
      { sessionIdentity: "s", occurrenceIds: ["z"] },
      null,
    ]);
    expect(sessions).toEqual([
      {
        sessionIdentity: "t",
        occurrenceIds: many.slice(-NOTICE_DISMISSAL_LIMITS.occurrencesPerSession),
      },
      { sessionIdentity: "s", occurrenceIds: ["z"] },
    ]);
    expect(parseNoticeDismissalSnapshot({ revision: 2, sessions })?.revision).toBe(2);
    expect(parseNoticeDismissalSnapshot({ revision: -1, sessions })).toBeNull();
  });
});

describe("sidebar view settings", () => {
  test("projects are ordered most recent first unless the user chose otherwise", () => {
    expect(SIDEBAR_VIEW_DEFAULTS.projectSortOrder).toBe("recent");
  });

  test("normalization keeps only known fields with known values", () => {
    expect(
      normalizeSidebarViewSettings({
        environmentSortMode: "activity",
        projectSortOrder: "alphabetical",
        activitySortOrder: "oldest",
        grouping: 3,
        zoomLevel: 120,
      }),
    ).toEqual({ environmentSortMode: "activity", activitySortOrder: "oldest" });
    expect(normalizeSidebarViewSettings(["manual"])).toEqual({});
    expect(
      parseSidebarViewSettingsSnapshot({ revision: 1, settings: { grouping: "compact" } }),
    ).toEqual({ revision: 1, settings: { grouping: "compact" } });
    expect(parseSidebarViewSettingsSnapshot({ revision: -1, settings: {} })).toBeNull();
    expect(parseSidebarViewSettingsSnapshot(undefined)).toBeNull();
  });
});

describe("environment attention events", () => {
  test("validate the content-free shape", () => {
    const event = {
      attentionId: "a",
      environmentId: "e",
      projectId: "p",
      reason: "agent_finished",
      occurredAt: "2026-11-01T00:00:00.000Z",
    };
    expect(isEnvironmentAttentionEvent(event)).toBe(true);
    const credential = { ...event, reason: "agent_question", credentialRequest: true };
    expect(isEnvironmentAttentionEvent(credential)).toBe(true);
    expect(isEnvironmentAttentionEvent({ ...credential, credentialRequest: "true" })).toBe(false);
    expect(isEnvironmentAttentionEvent({ ...event, reason: "marked_unread" })).toBe(false);
    expect(isEnvironmentAttentionEvent({ ...event, attentionId: "" })).toBe(false);
    const wake = {
      attentionId: "a",
      projectId: "p",
      coordinatorId: "c",
      occurredAt: "2026-11-01T00:00:00.000Z",
    };
    expect(isCoordinatorWakeAttentionEvent(wake)).toBe(true);
    expect(isCoordinatorWakeAttentionEvent({ ...wake, coordinatorId: "" })).toBe(false);
    expect(isCoordinatorWakeAttentionEvent(null)).toBe(false);
  });
});
