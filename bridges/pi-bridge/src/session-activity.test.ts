import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AddressInfo } from "node:net";
import { testApprovalDeadline } from "./testing/approval-fixtures.js";

// `config.ts` reads its environment once, at import, so the bridge modules are
// loaded after this suite's environment is in place (see `http.test.ts`).
process.env.PORT = "0";
process.env.HOSTNAME = "127.0.0.1";
process.env.PI_BRIDGE_TOKEN = "test-token";
process.env.PI_BRIDGE_LIBRARY_ONLY = "1";
delete process.env.PI_BRIDGE_STATE_DIR;

const { server, start, shutdown } = await import("./server.js");
const { authToken: TOKEN } = await import("./config.js");
const { newSessionState, setAgentSessionTestHooks } = await import("./agent-session.js");
const { sessions } = await import("./state.js");
const { changeEvidence: piChangeEvidence } = await import("./change-evidence.js");
const { nativeFetch } = await import("./testing/native-fetch.js");
const { sessionActivityObservation } = await import("./session-activity.js");
const { applySessionEvent } = await import("./translate.js");

let origin: string;

beforeAll(async () => {
  await start(0);
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await shutdown();
});

function seedSession(): ReturnType<typeof newSessionState> {
  const state = newSessionState();
  sessions.set(state.id, state);
  return state;
}

async function batch(body: unknown, authorize = true): Promise<Response> {
  return nativeFetch(`${origin}/sessions/activity`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authorize ? { authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function single(id: string): Promise<unknown> {
  const response = await nativeFetch(`${origin}/session/${encodeURIComponent(id)}/activity`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  expect(response.status).toBe(200);
  return response.json();
}

describe("POST /sessions/activity", () => {
  test("requires the bridge token", async () => {
    expect((await batch({ version: 1, sessionIds: ["a"] }, false)).status).toBe(401);
  });

  test("answers each session as the single route does, without touching or hydrating", async () => {
    let hydrations = 0;
    setAgentSessionTestHooks({
      hydrateComposer: async (composer) => {
        hydrations += 1;
        return composer;
      },
    });
    const idle = seedSession();
    const running = seedSession();
    running.status = "running";
    const waiting = seedSession();
    waiting.approvals.set("a1", {
      id: "a1",
      toolCallId: "call-1",
      toolName: "bash",
      input: { command: "ls" },
      createdAt: Date.now(),
      deadline: testApprovalDeadline(),
      settle: () => undefined,
    });
    for (const state of [idle, running, waiting]) state.lastAccessed = 0;
    try {
      const ids = [idle.id, running.id, waiting.id, "does-not-exist"];
      const response = await batch({ version: 1, sessionIds: ids });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { observations: Record<string, unknown> };
      // Every answer reports where this process's evidence spool stands, so
      // the backend reads `/change-evidence` only when it moved (2033).
      const changeEvidence = piChangeEvidence().spool.position();
      expect(body).toEqual({
        version: 1,
        observations: {
          // A held session also reports its context generation (2032).
          [idle.id]: { activity: "idle", changeEvidence, contextGeneration: expect.any(String) },
          [running.id]: {
            activity: "working",
            changeEvidence,
            contextGeneration: expect.any(String),
          },
          [waiting.id]: {
            activity: "waiting",
            changeEvidence,
            contextGeneration: expect.any(String),
          },
          "does-not-exist": { activity: "missing", changeEvidence },
        },
      });
      for (const id of ids) expect(body.observations[id]).toEqual(await single(id));
      // The backend sweeps every persisted session every couple of seconds;
      // refreshing liveness here would put idle detaching out of reach.
      for (const state of [idle, running, waiting]) {
        expect(state.lastAccessed).toBe(0);
        expect(state.session).toBeNull();
      }
      expect(hydrations).toBe(0);
    } finally {
      for (const state of [idle, running, waiting]) sessions.delete(state.id);
      setAgentSessionTestHooks(undefined);
    }
  });

  test("refuses requests outside the contract", async () => {
    expect((await batch("{")).status).toBe(400);
    expect(
      (await batch({ version: 1, sessionIds: Array.from({ length: 65 }, (_, i) => `s-${i}`) }))
        .status,
    ).toBe(400);
    expect((await batch("x".repeat(200_000))).status).toBe(413);
  });
});

describe("the context generation (network-bytes 2032)", () => {
  const generation = (id: string) => sessionActivityObservation(id).contextGeneration;

  test("an unknown session reports none", () => {
    expect(sessionActivityObservation("nobody")).not.toHaveProperty("contextGeneration");
  });

  test("reading it neither moves it nor touches the session", () => {
    const state = seedSession();
    state.lastAccessed = 1;
    try {
      const first = generation(state.id);
      expect(typeof first).toBe("string");
      expect(generation(state.id)).toBe(first);
      expect(state.lastAccessed).toBe(1);
    } finally {
      sessions.delete(state.id);
    }
  });

  test("a finished compaction moves it; an aborted or failed one does not", () => {
    const state = seedSession();
    state.status = "running";
    try {
      const before = generation(state.id);
      applySessionEvent(state, { type: "compaction_end", reason: "manual", aborted: true });
      applySessionEvent(state, {
        type: "compaction_end",
        reason: "threshold",
        aborted: false,
        errorMessage: "summary failed",
      });
      expect(generation(state.id)).toBe(before);
      applySessionEvent(state, {
        type: "compaction_end",
        reason: "threshold",
        aborted: false,
        result: { summary: "kept the plan" },
      });
      expect(generation(state.id)).not.toBe(before);
    } finally {
      sessions.delete(state.id);
    }
  });

  test("another session object never repeats a token", () => {
    const first = seedSession();
    const second = seedSession();
    try {
      expect(generation(first.id)).not.toBe(generation(second.id));
    } finally {
      sessions.delete(first.id);
      sessions.delete(second.id);
    }
  });
});
