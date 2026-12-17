import { describe, expect, test } from "bun:test";
import type { AgentActivityState } from "./agent-activity.js";
import type { CoordinatorConversation, CoordinatorWorkspace } from "./coordinator.js";
import {
  coordinatorActivityByProject,
  coordinatorLastUserPromptByProject,
  parseCoordinatorCheckoutTurn,
  parseCoordinatorActivitySnapshot,
} from "./coordinator-activity.js";

function conversation(
  id: string,
  overrides: Partial<CoordinatorConversation> = {},
): CoordinatorConversation {
  return {
    id,
    tabId: `tab-${id}`,
    logicalSessionKey: `session-${id}`,
    agent: "claude",
    title: id,
    createdAt: new Date(0).toISOString(),
    mailboxIncarnationId: `mailbox-${id}`,
    ...overrides,
  };
}

function workspace(
  projectId: string,
  conversations: CoordinatorConversation[],
  lifecycleState: CoordinatorWorkspace["lifecycleState"] = "ready",
): CoordinatorWorkspace {
  return {
    version: 1,
    id: `coordinator-${projectId}`,
    projectId,
    executionPolicy: "coordinator-read-only",
    lifecycleState,
    conversations,
    selectedConversationId: null,
    repositoryContextRevision: 0,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

/** Observes each session by its logical key. */
function observing(states: Record<string, AgentActivityState | "unknown">) {
  const seen: string[] = [];
  const observe = (
    _workspace: CoordinatorWorkspace,
    session: { conversationId: string; logicalSessionKey: string },
  ) => {
    seen.push(session.conversationId);
    return states[session.logicalSessionKey] ?? "unknown";
  };
  return { observe, seen };
}

describe("coordinatorActivityByProject", () => {
  test("a conversation that failed to start is not observed, and its siblings are", () => {
    const { observe, seen } = observing({ "session-main": "working" });
    const projects = coordinatorActivityByProject(
      [
        workspace("p1", [
          {
            id: "side",
            logicalSessionKey: "session-side",
            agent: "codex",
            startupError: "bridge failed",
          } as CoordinatorConversation,
          {
            id: "main",
            logicalSessionKey: "session-main",
            agent: "codex",
          } as CoordinatorConversation,
        ]),
      ],
      observe,
    );
    expect(seen).toEqual(["main"]);
    expect(projects).toEqual({ p1: "working" });
  });

  test("reports a project working while any open conversation works", () => {
    const { observe } = observing({ "session-main": "idle", "session-side": "working" });
    expect(
      coordinatorActivityByProject(
        [workspace("project-1", [conversation("main"), conversation("side")])],
        observe,
      ),
    ).toEqual({ "project-1": "working" });
  });

  test("a waiting conversation stays visible while a sibling works in either order", () => {
    const { observe } = observing({
      "session-a": "waiting",
      "session-b": "working",
      "session-c": "waiting",
      "session-d": "idle",
    });
    expect(
      coordinatorActivityByProject(
        [
          workspace("project-1", [conversation("a"), conversation("b")]),
          workspace("project-2", [conversation("c"), conversation("d")]),
          workspace("project-3", [conversation("b"), conversation("a")]),
        ],
        observe,
      ),
    ).toEqual({ "project-1": "waiting", "project-2": "waiting", "project-3": "waiting" });
  });

  test("leaves idle and unobserved coordinators out", () => {
    const { observe } = observing({ "session-a": "idle" });
    expect(
      coordinatorActivityByProject(
        [workspace("project-1", [conversation("a")]), workspace("project-2", [conversation("b")])],
        observe,
      ),
    ).toEqual({});
  });

  test("does not observe closed or unassigned conversations", () => {
    const { observe, seen } = observing({
      "session-closed": "working",
      "session-new": "working",
    });
    const unassigned = conversation("new");
    delete unassigned.agent;
    expect(
      coordinatorActivityByProject(
        [
          workspace("project-1", [
            conversation("closed", { closedAt: new Date(0).toISOString() }),
            unassigned,
          ]),
        ],
        observe,
      ),
    ).toEqual({});
    expect(seen).toEqual([]);
  });

  test("ignores a workspace the observer does not sweep", () => {
    const { observe } = observing({ "session-a": "working" });
    expect(
      coordinatorActivityByProject(
        [
          workspace("project-1", [conversation("a")], "paused"),
          workspace("project-2", [conversation("a")], "error"),
        ],
        observe,
      ),
    ).toEqual({});
  });
});

describe("coordinatorLastUserPromptByProject", () => {
  test("takes each project's newest user prompt across its conversations, closed ones too", () => {
    expect(
      coordinatorLastUserPromptByProject([
        workspace("project-1", [
          conversation("main", { lastUserTurnStartedAt: "2026-12-01T10:00:00.000Z" }),
          conversation("side", {
            closedAt: "2026-12-03T00:00:00.000Z",
            lastUserTurnStartedAt: "2026-12-02T10:00:00.000Z",
          }),
        ]),
        // Paused or not, the prompt still happened.
        workspace(
          "project-2",
          [conversation("a", { lastUserTurnStartedAt: "2026-11-01T09:00:00Z" })],
          "paused",
        ),
      ]),
    ).toEqual({
      "project-1": "2026-12-02T10:00:00.000Z",
      "project-2": "2026-11-01T09:00:00.000Z",
    });
  });

  test("a record without the field counts its latest turn only when the user started it", () => {
    expect(
      coordinatorLastUserPromptByProject([
        workspace("user", [
          conversation("a", { lastTurnOrigin: "user", lastTurnStartedAt: "2026-12-01T10:00:00Z" }),
        ]),
        workspace("mail", [
          conversation("a", { lastTurnOrigin: "mail", lastTurnStartedAt: "2026-12-01T10:00:00Z" }),
        ]),
        workspace("never", [conversation("a")]),
        workspace("garbled", [conversation("a", { lastUserTurnStartedAt: "not a time" })]),
      ]),
    ).toEqual({ user: "2026-12-01T10:00:00.000Z" });
  });
});

describe("parseCoordinatorActivitySnapshot", () => {
  test("keeps working and waiting projects", () => {
    expect(parseCoordinatorActivitySnapshot({ projects: { a: "working", b: "waiting" } })).toEqual({
      projects: { a: "working", b: "waiting" },
    });
  });

  test("keeps valid user prompt times and drops malformed ones", () => {
    expect(
      parseCoordinatorActivitySnapshot({
        projects: {},
        lastUserPromptAt: {
          a: "2026-12-01T10:00:00.000Z",
          b: "yesterday",
          c: 5,
          "": "2026-12-01T10:00:00.000Z",
          d: "2".repeat(80),
        },
      }),
    ).toEqual({ projects: {}, lastUserPromptAt: { a: "2026-12-01T10:00:00.000Z" } });
    // An older backend sends none.
    expect(parseCoordinatorActivitySnapshot({ projects: { a: "working" } })).toEqual({
      projects: { a: "working" },
    });
    expect(parseCoordinatorActivitySnapshot({ projects: {}, lastUserPromptAt: [] })).toEqual({
      projects: {},
    });
  });

  test("drops unknown states and reads malformed answers as no activity", () => {
    expect(
      parseCoordinatorActivitySnapshot({ projects: { a: "idle", b: "busy", c: 1, "": "working" } }),
    ).toEqual({ projects: {} });
    expect(parseCoordinatorActivitySnapshot(null)).toEqual({ projects: {} });
    expect(parseCoordinatorActivitySnapshot({ projects: [] })).toEqual({ projects: {} });
    expect(parseCoordinatorActivitySnapshot("working")).toEqual({ projects: {} });
  });
});

describe("parseCoordinatorCheckoutTurn", () => {
  test("keeps the two turns a backend can name", () => {
    expect(parseCoordinatorCheckoutTurn({ kind: "project-home" })).toEqual({
      kind: "project-home",
    });
    expect(
      parseCoordinatorCheckoutTurn({ kind: "conversation", conversationId: "side-1", extra: 1 }),
    ).toEqual({ kind: "conversation", conversationId: "side-1" });
  });

  test("anything else reads as no turn", () => {
    for (const value of [null, undefined, "x", [], {}, { kind: "conversation" }, { kind: "x" }]) {
      expect(parseCoordinatorCheckoutTurn(value)).toBeNull();
    }
  });
});
