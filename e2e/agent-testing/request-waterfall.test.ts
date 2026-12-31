import { EventEmitter } from "node:events";
import type { CDPSession, Page } from "@playwright/test";
import {
  agentPaintDependencies,
  agentPaintFaults,
  deliveredOnce,
  describeWaterfall,
  fileTabSubjects,
  fillTailConsistent,
  formatFocusedFirstVisits,
  formatFocusedTranscripts,
  formatWaterfalls,
  presentSwitchKeys,
  readSwitchTraffic,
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

describe("agent paint dependencies", () => {
  const LIMIT_MS = 30_000;
  const events = [
    { kind: "layout", source: "prefetch", startedAt: -100, answeredAt: 100, at: 101 },
    { kind: "ensure", startedAt: 105, answeredAt: 200, at: 201 },
    { kind: "adopt", startedAt: 215, answeredAt: 350, at: 351 },
    {
      kind: "state",
      command: "get_native_agent_session_state_update",
      startedAt: 220,
      establishedAt: 200,
      at: 390,
    },
    { kind: "connection", connected: true, failed: false, at: 400 },
    {
      kind: "state",
      command: "get_native_agent_live_update",
      startedAt: 410,
      at: 480,
    },
  ] as const satisfies Parameters<typeof agentPaintDependencies>[0];

  test("uses the accepted state before the connected commit and its own establishment", () => {
    const trace = agentPaintDependencies(events, 500, LIMIT_MS);
    expect(trace.layout).toEqual(events[0]);
    expect(trace.awaitedEstablishment).toEqual(events[1]);
    expect(trace.state).toEqual(events[3]);
    expect(trace.connectedAt).toBe(400);
    expect(trace.dependentRoundTrips).toBe(3);
  });

  test("a seed overlaps layout and waits for establishment before being accepted", () => {
    const trace = agentPaintDependencies(
      [
        events[0],
        events[1],
        { ...events[3], command: "open_environment", startedAt: 5 },
        events[4],
      ],
      500,
      LIMIT_MS,
    );
    expect(trace.awaitedEstablishment).toEqual(events[1]);
    expect(trace.dependentRoundTrips).toBe(2);
  });

  test("follows the projection that enabled a state read during adoption", () => {
    const projection = {
      kind: "projection",
      command: "get_native_agent_transcript_update",
      startedAt: 210,
      establishedAt: 200,
      acceptedAt: 260,
      at: 260,
    } as const;
    const trace = agentPaintDependencies(
      [
        events[0],
        events[1],
        projection,
        { ...events[2], startedAt: 270 },
        { ...events[3], startedAt: 280, establishedAt: undefined, projectionAt: 260 },
        events[4],
      ],
      500,
      LIMIT_MS,
    );
    expect(trace.priorProjection).toEqual(projection);
    expect(trace.awaitedEstablishment).toEqual(events[1]);
    expect(trace.dependentRoundTrips).toBe(4);
  });

  // The recorded failure: the transcript answered before the state read, so its
  // rows brought the composer up at 262 ms and the connection followed at 307 ms.
  const rowsFirst = [
    { kind: "layout", source: "prefetch", startedAt: 5, answeredAt: 70, at: 75 },
    { kind: "connection", connected: false, failed: false, at: 137 },
    { kind: "ensure", startedAt: 160, answeredAt: 175, at: 175 },
    {
      kind: "projection",
      command: "get_native_agent_transcript_update",
      startedAt: 185,
      establishedAt: 175,
      acceptedAt: 224,
      at: 224,
    },
    { kind: "adopt", startedAt: 252, answeredAt: 304, at: 304 },
    {
      kind: "state",
      command: "get_native_agent_session_state_update",
      startedAt: 252,
      projectionAt: 224,
      at: 304,
    },
    { kind: "connection", connected: true, failed: false, at: 307 },
  ] as const satisfies Parameters<typeof agentPaintDependencies>[0];

  const NO_CONNECTION = "no connection followed the composer within the time limit";
  const failedAt = (at: number) =>
    ({ kind: "connection", connected: false, failed: true, at }) as const;

  test("a composer that saved rows brought up before the connection is not a fault", () => {
    const trace = agentPaintDependencies(rowsFirst, 262, LIMIT_MS);
    expect(trace.composerFrame).toBe("connecting");
    expect(trace.connectedAt).toBe(307);
    expect(trace.state).toEqual(rowsFirst[5]);
    expect(trace.awaitedEstablishment).toEqual(rowsFirst[2]);
    expect(agentPaintFaults(trace)).toEqual([]);
  });

  test("a connected composer is not a fault", () => {
    const trace = agentPaintDependencies(
      [
        events[0],
        events[1],
        { ...rowsFirst[3], startedAt: 210, establishedAt: 200, acceptedAt: 260, at: 260 },
        ...events.slice(3),
      ],
      500,
      LIMIT_MS,
    );
    expect(trace.composerFrame).toBe("connected");
    expect(agentPaintFaults(trace)).toEqual([]);
  });

  test("a composer whose connection never follows is a fault", () => {
    const trace = agentPaintDependencies(rowsFirst.slice(0, -1), 262, LIMIT_MS);
    expect(trace.connectedAt).toBeNull();
    expect(trace.state).toBeNull();
    expect(agentPaintFaults(trace)).toEqual([NO_CONNECTION]);
  });

  test("the connection counts up to the switch's time limit and no later", () => {
    const connectedAt = (at: number) => [...rowsFirst.slice(0, -1), { ...rowsFirst[6], at }];
    expect(agentPaintFaults(agentPaintDependencies(connectedAt(LIMIT_MS), 262, LIMIT_MS))).toEqual(
      [],
    );
    const late = agentPaintDependencies(connectedAt(LIMIT_MS + 1), 262, LIMIT_MS);
    expect(late.connectedAt).toBeNull();
    expect(agentPaintFaults(late)).toEqual([NO_CONNECTION]);
  });

  test("a composer on a failed connection is the only fault when it recovers later", () => {
    const trace = agentPaintDependencies(
      [...rowsFirst.slice(0, 4), failedAt(250), ...rowsFirst.slice(4)],
      262,
      LIMIT_MS,
    );
    expect(trace.composerFrame).toBe("failed");
    expect(trace.connectedAt).toBe(307);
    expect(agentPaintFaults(trace)).toEqual(["the composer painted on a failed connection"]);
    // A connection that was there, was lost by the composer's frame and never came back.
    const lost = agentPaintDependencies([...events, failedAt(490)], 500, LIMIT_MS);
    expect(lost.state).toBeNull();
    expect(agentPaintFaults(lost)).toEqual([
      "the composer painted on a failed connection",
      NO_CONNECTION,
    ]);
  });

  test("a connection that fails after the composer painted is a fault, even if it recovers", () => {
    const failsAfterPaint = [...rowsFirst.slice(0, 4), failedAt(280), ...rowsFirst.slice(4)];
    const trace = agentPaintDependencies(failsAfterPaint, 262, LIMIT_MS);
    expect(trace.composerFrame).toBe("connecting");
    expect(trace.connectedAt).toBe(307);
    expect(agentPaintFaults(trace)).toEqual(["the connection failed after the composer painted"]);
    expect(
      agentPaintFaults(agentPaintDependencies(failsAfterPaint.slice(0, -1), 262, LIMIT_MS)),
    ).toEqual(["the connection failed after the composer painted", NO_CONNECTION]);
  });

  test("a composer with no connection recorded before it is the only fault when one follows", () => {
    const trace = agentPaintDependencies(
      rowsFirst.filter((event) => event.kind !== "connection" || event.connected),
      262,
      LIMIT_MS,
    );
    expect(trace.composerFrame).toBeNull();
    expect(trace.connectedAt).toBe(307);
    expect(agentPaintFaults(trace)).toEqual(["no connection was recorded before the composer"]);
  });

  test("a composer that leads the connection with no saved conversation is a fault", () => {
    const trace = agentPaintDependencies(
      rowsFirst.filter(({ kind }) => kind !== "projection"),
      262,
      LIMIT_MS,
    );
    expect(agentPaintFaults(trace)).toEqual([
      "the composer painted before the connection without a saved conversation",
    ]);
  });

  test("a connection without its state read or establishment is a fault", () => {
    expect(
      agentPaintFaults(
        agentPaintDependencies(
          rowsFirst.filter(({ kind }) => kind !== "state"),
          262,
          LIMIT_MS,
        ),
      ),
    ).toEqual(["no accepted state read before the connection"]);
    expect(
      agentPaintFaults(
        agentPaintDependencies(
          rowsFirst.filter(({ kind }) => kind !== "ensure"),
          262,
          LIMIT_MS,
        ),
      ),
    ).toEqual(["no ensure or adopt before the composer and connection"]);
    // The composer never painted, so nothing came before it.
    expect(agentPaintFaults(agentPaintDependencies(rowsFirst, null, LIMIT_MS))).toEqual([
      "no layout answer before the composer",
      "no connection was recorded before the composer",
      "no ensure or adopt before the composer and connection",
    ]);
    expect(agentPaintFaults(undefined)).toEqual(["no trace was recorded"]);
  });
});

describe("readSwitchTraffic", () => {
  const recorded = (command: string, at: number) => ({
    command,
    subject: null,
    at,
    endAt: null,
    encodedBytes: null,
  });
  const connected = [
    { kind: "layout", source: "prefetch", startedAt: 5, answeredAt: 70, at: 75 },
    { kind: "connection", connected: false, failed: false, at: 137 },
  ] as const;
  /** A page whose agent connects during the wait; `onWait` sees that wait's limit. */
  const pageWith = (onWait: (timeoutMs: number) => void, connectedAt: number) =>
    ({
      waitForTimeout: async () => undefined,
      waitForFunction: async (_: unknown, __: unknown, { timeout }: { timeout: number }) =>
        onWait(timeout),
      evaluate: async () => [
        ...connected,
        { kind: "connection", connected: true, failed: false, at: connectedAt },
      ],
    }) as unknown as Page;

  test("traffic during the wait for the connection is not the switch's", async () => {
    const start = Date.now() - 2_000;
    const requests = [recorded("get_pane_layout", start + 10)];
    const page = pageWith(() => requests.push(recorded("get_projects", Date.now())), 2_400);
    const traffic = await readSwitchTraffic(page, requests, start, {
      paintMs: 262,
      timeoutMs: 30_000,
    });
    expect(requests).toHaveLength(2);
    expect(traffic.requestCounts.byCommand).toEqual({ get_pane_layout: 1 });
    expect(traffic.entries.map(({ command }) => command)).toEqual(["get_pane_layout"]);
    expect(traffic.agentPaintTrace?.connectedAt).toBe(2_400);
  });

  test("requests after the window's 10 s cap are not counted", async () => {
    const start = Date.now() - 12_000;
    const requests = [recorded("in time", start + 9_900), recorded("late", start + 11_900)];
    const { requestCounts, agentPaintTrace } = await readSwitchTraffic(
      pageWith(() => undefined, 0),
      requests,
      start,
      null,
    );
    expect(requestCounts.byCommand).toEqual({ "in time": 1 });
    expect(agentPaintTrace).toBeUndefined();
  });

  test("the wait for the connection gets only what the switch left of its limit", async () => {
    const waits: number[] = [];
    const page = pageWith((timeoutMs) => waits.push(timeoutMs), 6_000);
    const agent = { paintMs: 5_000, timeoutMs: 30_000 };
    await readSwitchTraffic(page, [], Date.now() - 12_000, agent);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(0);
    expect(waits[0]).toBeLessThanOrEqual(18_000);
    // Nothing is left: Playwright would read a timeout of 0 as no limit.
    await readSwitchTraffic(page, [], Date.now() - 30_000, agent);
    expect(waits).toHaveLength(1);
  });
});

describe("deliveredOnce", () => {
  const once = { marker: "SWEARLYSENDX", modelCalls: 1, rows: 1, composerText: "" };

  test("needs exactly one model call, one row and an empty composer", () => {
    expect(deliveredOnce(once)).toBe(true);
    // A duplicate send that the transcript shows as a single row.
    expect(deliveredOnce({ ...once, modelCalls: 2 })).toBe(false);
    expect(deliveredOnce({ ...once, modelCalls: 0 })).toBe(false);
    expect(deliveredOnce({ ...once, rows: 2 })).toBe(false);
    expect(deliveredOnce({ ...once, composerText: "SWEARLYSENDX" })).toBe(false);
  });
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
    expect(requests.map(({ subject }) => subject)).toEqual(["switch-b-t1", "switch-d-a1", null]);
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

  const agentWaterfall = buildWaterfall([
    request("get_pane_layout", 0, 300),
    request("delete_compose_draft", 310, 640, "switch-a-a1"),
    request("get_native_agent_session_state_update", 650, 710, "switch-d-a1"),
    request("get_file_draft", 660, 700, "switch-d-file"),
    request("resize_terminal", 720, 800, "switch-d-t1"),
  ]);

  const measurement = (
    to: "d" | "e",
    partsMs: SwitchMeasurement["partsMs"],
    entries = agentWaterfall,
  ): SwitchMeasurement => ({
    run: 1,
    switch: "Switch to an unvisited environment",
    from: "a",
    to,
    partsMs,
    lastPaintMs: null,
    eventDurationMs: null,
    requests: { total: 5, reads: 3, streamOpens: 0, otherInvokes: 2, byCommand: {} },
    scrollKept: null,
    sameXterm: null,
    waterfall: describeWaterfall(entries, to, partsMs),
    terminalContentConsistent: true,
  });

  test("reports the first row independently of the composer and counts each focused response", () => {
    const visit = measurement(
      "d",
      [10, 20, 850, 900, 850],
      buildWaterfall([
        { ...request("open_environment", 0, 700, "switch-d-a1"), encodedBytes: 64000 },
        request("get_native_agent_transcript_update", 100, 500, "switch-a-a1"),
        {
          ...request("get_native_agent_transcript_update", 810, 1900, "switch-d-a1"),
          encodedBytes: 480000,
        },
      ]),
    );
    expect(formatFocusedTranscripts([{ ...visit, firstRowMs: 800 }, measurement("e", [])])).toEqual(
      [
        "Focused transcript run 1 | first row 800 ms | open_environment 64000 encoded bytes at 700 ms | get_native_agent_transcript_update 480000 encoded bytes at 1900 ms",
      ],
    );
  });

  test("labels chains by the final request and preserves outgoing-tab predecessors", () => {
    const visit = measurement("d", [10, 20, 850, 900, 850]);
    expect(
      visit.waterfall?.parts
        .find(({ part }) => part === "agent")
        ?.tabChain?.requests.map(({ subject }) => subject),
    ).toEqual([null, "switch-a-a1", "switch-d-a1"]);
    const [header, terminal, agent, file] = formatWaterfalls([visit]);
    expect(header).toContain("| focus |");
    expect(header).toContain("timing chain ending in a request attributed to the tab");
    expect(terminal).toContain("| agent | 1 | terminal |");
    expect(agent).toBe(
      "switch-d | agent | 1 | agent (focused) | 900 | 4 | get_pane_layout@300 > delete_compose_draft@640 > get_native_agent_session_state_update@710",
    );
    expect(file).toContain("| agent | 1 | file |");
  });

  test("groups focus kinds and excludes missing paint and chain samples from medians", () => {
    const paintWithoutWaterfall = measurement("e", [10, 20, 860, 900, 900], []);
    const filePart = paintWithoutWaterfall.waterfall!.parts.find(({ part }) => part === "file")!;
    filePart.chain = null;
    filePart.tabChain = null;
    const visits = [
      measurement("d", [10, 20, 850, 900, 850]),
      measurement("e", [10, 20, 850, 900, null], []),
      paintWithoutWaterfall,
      measurement("d", [10, 20, 850, null, 850]),
      measurement(
        "e",
        [10, 20, 850, 900, 850],
        buildWaterfall([
          request("get_pane_layout", 0, 300),
          request("get_file_draft", 310, 700, "switch-e-file"),
        ]),
      ),
    ];
    expect(summarizeFocusedFirstVisits(visits)).toEqual([
      {
        focus: "agent",
        samples: 2,
        painted: 1,
        focusedPaintMedianMs: 900,
        roundTripsMedian: 4,
        tabChainRoundTripsMedian: 3,
      },
      {
        focus: "file",
        samples: 3,
        painted: 2,
        focusedPaintMedianMs: 875,
        roundTripsMedian: 2,
        tabChainRoundTripsMedian: 2,
      },
    ]);
    const [header, ...rows] = formatFocusedFirstVisits(visits);
    expect(header).toContain(
      "median depth of timing chain ending in a request attributed to the tab",
    );
    expect(rows).toEqual(["agent | 1/2 | 900.0 | 4 | 3", "file | 2/3 | 875.0 | 2 | 2"]);
  });
});
