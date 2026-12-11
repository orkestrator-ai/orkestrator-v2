import { EventEmitter } from "node:events";
import type { CDPSession, Page } from "@playwright/test";
import {
  describeWaterfall,
  fileTabSubjects,
  fillTailConsistent,
  formatFocusedFirstVisits,
  presentSwitchKeys,
  recordRequests,
  summarizeFocusedFirstVisits,
  switchFocusedPane,
  switchFocusedTab,
  switchSequence,
  waterfallSince,
  type SwitchMeasurement,
} from "./environment-switch-timing";
import { describe, expect, test } from "bun:test";
import { buildWaterfall, chainTo, requestSubject, sessionIdsIn } from "./request-waterfall";

const request = (
  command: string,
  startMs: number,
  endMs: number | null,
  subject = null as string | null,
) => ({
  command,
  subject,
  startMs,
  endMs,
});

describe("buildWaterfall", () => {
  test("a request is one round trip deeper than the deepest that finished before it started", () => {
    const entries = buildWaterfall([
      request("get_pane_layout", 0, 300),
      request("get_environment", 5, 310),
      request("create_local_terminal_session", 320, 640, "switch-b-t1"),
      request("get_terminal_state_snapshot", 650, 980, "switch-b-t1"),
      request("(event stream)", 330, null),
    ]);
    expect(entries.map((entry) => [entry.command, entry.depth])).toEqual([
      ["get_pane_layout", 1],
      ["get_environment", 1],
      ["create_local_terminal_session", 2],
      ["(event stream)", 2],
      ["get_terminal_state_snapshot", 3],
    ]);
    // The latest-finishing predecessor of equal depth is the link.
    expect(entries[2]!.after).toBe(1);
  });

  test("an unfinished request never deepens a later one", () => {
    const entries = buildWaterfall([request("(event stream)", 0, null), request("read", 400, 700)]);
    expect(entries.map((entry) => entry.depth)).toEqual([1, 1]);
  });
});

describe("chainTo", () => {
  const entries = buildWaterfall([
    request("get_pane_layout", 0, 300),
    request("create_local_terminal_session", 320, 640, "switch-b-t1"),
    request("get_terminal_state_snapshot", 650, 980, "switch-b-t1"),
    request("get_file", 320, 1_400, "switch-b-file"),
    request("late", 1_000, 1_300),
  ]);

  test("counts the chain finished by the paint and names its requests", () => {
    const chain = chainTo(entries, 1_000);
    expect(chain.roundTrips).toBe(3);
    expect(chain.requests.map((entry) => entry.command)).toEqual([
      "get_pane_layout",
      "create_local_terminal_session",
      "get_terminal_state_snapshot",
    ]);
  });

  test("restricts the last link to one tab", () => {
    expect(chainTo(entries, 2_000, "switch-b-file").requests.map((entry) => entry.command)).toEqual(
      ["get_pane_layout", "get_file"],
    );
    expect(chainTo(entries, 100, "switch-b-t1")).toEqual({ roundTrips: 0, requests: [] });
  });
});

describe("requestSubject", () => {
  test("finds fixture ids and known session ids, and nothing else", () => {
    expect(requestSubject({ tabId: "switch-b-a1" })).toBe("switch-b-a1");
    expect(requestSubject({ key: "pane:switch-c-file" })).toBe("switch-c-file");
    expect(requestSubject({ tabId: "switch-d-a1" })).toBe("switch-d-a1");
    expect(requestSubject({ key: "pane:switch-e-file" })).toBe("switch-e-file");
    expect(requestSubject({ tabId: "switch-f-a1" })).toBeNull();
    expect(requestSubject({ sessionId: "term-1" }, new Map([["term-1", "switch-b-t1"]]))).toBe(
      "switch-b-t1",
    );
    expect(requestSubject({ environmentId: "e1", path: "server.ts" })).toBeNull();
    expect(
      requestSubject({ nested: { deeper: { deepest: { tabId: "switch-a-t1" } } } }),
    ).toBeNull();
  });
});

describe("sessionIdsIn", () => {
  test("takes short session id fields and bare string answers only", () => {
    expect(sessionIdsIn({ sessionId: "s1", providerSessionId: "p1", output: "x" })).toEqual([
      "s1",
      "p1",
    ]);
    expect(sessionIdsIn("s2")).toEqual(["s2"]);
    expect(sessionIdsIn(["s3"])).toEqual([]);
    expect(sessionIdsIn(null)).toEqual([]);
  });
});

test.each([0, 300])("uses the trusted click after a %ims dispatch delay", async (delayMs) => {
  const cdp = Object.assign(new EventEmitter(), { send: async () => ({}) });
  const requests = await recordRequests(cdp as unknown as CDPSession, {
    a: { id: "env-a" },
    b: { id: "env-b" },
    c: { id: "env-c" },
  });
  const click = 10_000 + delayMs;
  const send = (command: string, start: number, finish: number) => {
    cdp.emit("Network.requestWillBeSent", {
      requestId: command,
      request: {
        url: "http://127.0.0.1/__orkestrator/invoke",
        postData: JSON.stringify({ command, args: { environmentId: "env-b" } }),
      },
      wallTime: (click + start) / 1000,
      timestamp: (click + start) / 1000,
    });
    cdp.emit("Network.loadingFinished", {
      requestId: command,
      timestamp: (click + finish) / 1000,
      encodedDataLength: 600,
    });
  };
  send("get_projects", -5, -1);
  send("open_environment", 5, 20);
  send("get_pane_layout", 10, 40);

  const waterfall = describeWaterfall(waterfallSince(requests, click), "b", [null, null, 30]);
  expect(waterfall.requests.map(({ command }) => command)).toEqual([
    "open_environment",
    "get_pane_layout",
  ]);
  expect(waterfall.requests[0]?.encodedBytes).toBe(600);
  expect(waterfall.parts.find(({ part }) => part === "terminal")?.tabChain).toMatchObject({
    roundTrips: 1,
    requests: [{ command: "open_environment", subject: "switch-b-t1" }],
  });
});

test("clearing the terminal after first paint fails the content check", async () => {
  let rows = [118, 119, 120];
  const page = { evaluate: async () => rows } as unknown as Page;
  expect(await fillTailConsistent(page, "switch-b-t1")).toBe(true);
  rows = [];
  expect(await fillTailConsistent(page, "switch-b-t1")).toBe(false);
});

describe("focused-tab fixtures (to-do 8373 task 1)", () => {
  test("A, B and C focus their first terminal; D its first agent tab; E its file tab", () => {
    expect(["a", "b", "c", "d", "e"].map((key) => switchFocusedTab(key as "a"))).toEqual([
      "switch-a-t1",
      "switch-b-t1",
      "switch-c-t1",
      "switch-d-a1",
      "switch-e-file",
    ]);
    expect(switchFocusedPane("d")).toBe("switch-d-agents");
    expect(switchFocusedPane("e")).toBe("switch-e-files");
  });

  test("the focused-tab visits follow the plain run and end back on A", () => {
    expect(switchSequence(false).map(({ to }) => to)).toEqual(["b", "a", "c", "a"]);
    expect(switchSequence(true).map(({ to }) => to)).toEqual([
      "b",
      "a",
      "c",
      "a",
      "d",
      "a",
      "e",
      "a",
    ]);
    const base = { a: { id: "a" }, b: { id: "b" }, c: { id: "c" } };
    expect(presentSwitchKeys(base)).toEqual(["a", "b", "c"]);
    expect(presentSwitchKeys({ ...base, d: { id: "d" }, e: { id: "e" } })).toHaveLength(5);
    expect(() => presentSwitchKeys({ ...base, d: { id: "d" } })).toThrow("together");
  });

  test("open_environment is attributed to the focused tab only where it seeds one", async () => {
    const cdp = Object.assign(new EventEmitter(), { send: async () => ({}) });
    const requests = await recordRequests(cdp as unknown as CDPSession, {
      a: { id: "env-a" },
      b: { id: "env-b" },
      c: { id: "env-c" },
      d: { id: "env-d" },
      e: { id: "env-e" },
    });
    for (const [index, environmentId] of ["env-b", "env-d", "env-e"].entries()) {
      cdp.emit("Network.requestWillBeSent", {
        requestId: environmentId,
        request: {
          url: "http://127.0.0.1/__orkestrator/invoke",
          postData: JSON.stringify({ command: "open_environment", args: { environmentId } }),
        },
        wallTime: (1_000 + index) / 1000,
        timestamp: (1_000 + index) / 1000,
      });
    }
    // Only a terminal is seeded today, so the agent and file fixtures' call is no tab's.
    expect(requests.map(({ subject }) => subject)).toEqual(["switch-b-t1", null, null]);
  });

  test("a file tab's reads are attributed by worktree and file, and by draft key", () => {
    const subject = fileTabSubjects({
      a: { id: "env-a", worktreePath: "/w/a" },
      b: { id: "env-b" },
      c: { id: "env-c" },
      d: { id: "env-d" },
      e: { id: "env-e", worktreePath: "/w/e" },
    });
    expect(subject({ worktreePath: "/w/e", filePath: "server.ts" })).toBe("switch-e-file");
    expect(subject({ worktreePath: "/w/a", filePath: "server.ts" })).toBe("switch-a-file");
    expect(subject({ worktreePath: "/w/e", filePath: "other.ts" })).toBeNull();
    expect(subject({ worktreePath: "/w/x", filePath: "server.ts" })).toBeNull();
    expect(subject({ draftKey: "file:env-d:server.ts" })).toBe("switch-d-file");
    expect(subject({ draftKey: "file:env-x:server.ts" })).toBeNull();
    expect(subject(null)).toBeNull();
  });

  test("the recorder assigns both file invokes to the fixture file tab", async () => {
    const cdp = Object.assign(new EventEmitter(), { send: async () => ({}) });
    const requests = await recordRequests(cdp as unknown as CDPSession, {
      a: { id: "env-a", worktreePath: "/w/a" },
      b: { id: "env-b" },
      c: { id: "env-c" },
      d: { id: "env-d" },
      e: { id: "env-e", worktreePath: "/w/e" },
    });
    const invokes = [
      { command: "read_local_file", args: { worktreePath: "/w/e", filePath: "server.ts" } },
      { command: "get_file_draft", args: { draftKey: "file:env-e:server.ts" } },
      { command: "read_local_file", args: { worktreePath: "/w/a", filePath: "server.ts" } },
      { command: "get_file_draft", args: { draftKey: "file:other-env:server.ts" } },
    ];
    for (const [index, invoke] of invokes.entries()) {
      cdp.emit("Network.requestWillBeSent", {
        requestId: String(index),
        request: {
          url: "http://127.0.0.1/__orkestrator/invoke",
          postData: JSON.stringify(invoke),
        },
        wallTime: 1 + index / 1_000,
        timestamp: 1 + index / 1_000,
      });
    }
    expect(requests.map(({ command, subject }) => [command, subject])).toEqual([
      ["read_local_file", "switch-e-file"],
      ["get_file_draft", "switch-e-file"],
      ["read_local_file", "switch-a-file"],
      ["get_file_draft", null],
    ]);
  });

  test("summarizes each focus by its focused tab's paint and chain", () => {
    const entries = buildWaterfall([
      request("open_environment", 0, 300, "switch-d-a1"),
      request("ensure_native_agent_session", 310, 620, "switch-d-a1"),
      request("get_native_agent_transcript_update", 630, 950, "switch-d-a1"),
      request("get_file", 310, 640, "switch-d-file"),
    ]);
    const measurement = (run: number, paint: number): SwitchMeasurement => ({
      run,
      switch: "Switch to an unvisited environment, agent tab focused",
      from: "a",
      to: "d",
      partsMs: [10, 20, 400, paint, 700],
      lastPaintMs: paint,
      eventDurationMs: null,
      requests: { total: 4, reads: 4, streamOpens: 0, otherInvokes: 0, byCommand: {} },
      scrollKept: null,
      sameXterm: null,
      waterfall: describeWaterfall(entries, "d", [10, 20, 400, paint, 700]),
      terminalContentConsistent: true,
    });
    const rows = summarizeFocusedFirstVisits([measurement(1, 960), measurement(2, 1_000)]);
    expect(rows).toEqual([
      {
        focus: "agent",
        samples: 2,
        painted: 2,
        focusedPaintMedianMs: 980,
        roundTripsMedian: 3,
        tabChainRoundTripsMedian: 3,
      },
    ]);
    expect(formatFocusedFirstVisits([measurement(1, 960)])[1]).toBe("agent | 1/1 | 960.0 | 3 | 3");
  });
});
