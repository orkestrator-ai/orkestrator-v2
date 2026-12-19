import { expect, jest, mock, setSystemTime, test } from "bun:test";
import {
  DIRECT_GRACE_MS,
  DIRECT_PROBE_TIMEOUT_MS,
  NodeWorkspaceScopes,
  openNodeWorkspace,
  PATIENT_PROBE_TIMEOUT_MS,
  WORKSPACE_DIRECT_RETRY_MS,
  type WorkspaceBinding,
} from "../electron/node-workspaces";

const binding = (id: string, port: number): WorkspaceBinding => ({
  workspaceId: id,
  nodeId: "bk_c",
  baseUrl: `http://127.0.0.1:${port}`,
  token: `grant-${id}`,
  params: { node: "C", path: "relay" },
});

test("remote command node relay is used when C is absent from local registry", async () => {
  const calls: string[] = [];
  const opened = await openNodeWorkspace({
    nodeId: "bk_c",
    commandNodeName: "B",
    invoke: async (command) => {
      calls.push(command);
      return {
        workspaceId: "w",
        nodeId: "bk_c",
        nodeName: "C",
        grant: { token: "grant", expiresAt: Date.now() + 60_000 },
        directOrigins: [],
        relayBase: "/__orkestrator/nodes/bk_c",
      };
    },
    relay: () => ({ baseUrl: "http://127.0.0.1:45001", token: "command-b-token" }),
  });
  expect(calls).toEqual(["open_node_workspace"]);
  expect(opened.baseUrl).toBe("http://127.0.0.1:45001/__orkestrator/nodes/bk_c");
  expect(opened.nodeId).toBe("bk_c");
  expect(opened.token).toBe("command-b-token");
  expect(opened.relayGrant).toBe("grant");
});

test("workspace epoch changes and failed grant renewal replace binding through captured command node", async () => {
  const calls: Array<[string, unknown]> = [];
  let epoch = 1;
  let failed = false;
  let next = 0;
  const retargeted: WorkspaceBinding[] = [];
  const invoke = async (command: string, args: Record<string, unknown>) => {
    calls.push([command, args]);
    if (failed && command === "renew_node_workspace") throw new Error("grant lost after restart");
    return {};
  };
  const scopes = new NodeWorkspaceScopes(async () => {
    throw new Error("Local A must not be used");
  });
  scopes.track("panel", "old", {
    invoke,
    epoch: () => epoch,
    reopen: async () => binding(`new-${++next}`, 45000 + next),
    retarget: (value) => {
      retargeted.push(value);
    },
  });
  epoch++;
  await scopes.reconcile("panel");
  expect(retargeted[0]!.baseUrl).toBe("http://127.0.0.1:45001");
  failed = true;
  await scopes.reconcile("panel");
  expect(retargeted[1]!.workspaceId).toBe("new-2");
  scopes.release("panel");
  await Promise.resolve();
  expect(calls).toContainEqual(["close_node_workspace", { workspaceId: "new-2" }]);
  expect(calls).toContainEqual(["close_node_workspace", { workspaceId: "old" }]);
});

const directBinding = (id: string): WorkspaceBinding => ({
  workspaceId: id,
  nodeId: "bk_c",
  baseUrl: "https://c.example.ts.net",
  token: `grant-${id}`,
  params: { node: "C", path: "direct", route: "https" },
});

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

test("a relayed panel in use retries its direct route after the retry interval", async () => {
  setSystemTime(new Date("2026-10-25T00:00:00.000Z"));
  try {
    const calls: Array<[string, unknown]> = [];
    const retargeted: WorkspaceBinding[] = [];
    let reopens = 0;
    const scopes = new NodeWorkspaceScopes(async () => ({}));
    scopes.track("panel", "relayed", {
      invoke: async (command, args) => {
        calls.push([command, args]);
        return {};
      },
      reopen: async () => {
        reopens++;
        return reopens === 1 ? binding("still-relayed", 45001) : directBinding("direct");
      },
      retarget: (value) => retargeted.push(value),
      relayed: true,
    });

    // Used, but within the interval of the probe that chose the relay.
    scopes.noteUse("panel");
    await settle();
    expect(reopens).toBe(0);

    // The direct route still fails: the trial workspace is closed, the relay kept.
    setSystemTime(new Date(Date.now() + WORKSPACE_DIRECT_RETRY_MS));
    scopes.noteUse("panel");
    await settle();
    expect(reopens).toBe(1);
    expect(retargeted).toEqual([]);
    expect(calls).toContainEqual(["close_node_workspace", { workspaceId: "still-relayed" }]);

    // Idle time alone never probes; the next use after the interval does.
    setSystemTime(new Date(Date.now() + 3 * WORKSPACE_DIRECT_RETRY_MS));
    expect(reopens).toBe(1);
    scopes.noteUse("panel");
    await settle();
    expect(reopens).toBe(2);
    expect(retargeted.map((value) => value.workspaceId)).toEqual(["direct"]);
    expect(calls).toContainEqual(["close_node_workspace", { workspaceId: "relayed" }]);

    // Once direct, use never probes again.
    setSystemTime(new Date(Date.now() + 2 * WORKSPACE_DIRECT_RETRY_MS));
    scopes.noteUse("panel");
    await settle();
    expect(reopens).toBe(2);
    scopes.release("panel");
  } finally {
    setSystemTime();
  }
});

test("a direct panel is never re-probed on use", async () => {
  setSystemTime(new Date("2026-10-25T00:00:00.000Z"));
  try {
    let reopens = 0;
    const scopes = new NodeWorkspaceScopes(async () => ({}));
    scopes.track("panel", "direct", {
      invoke: async () => ({}),
      reopen: async () => {
        reopens++;
        return directBinding("other");
      },
    });
    setSystemTime(new Date(Date.now() + 2 * WORKSPACE_DIRECT_RETRY_MS));
    scopes.noteUse("panel");
    scopes.noteUse("unknown-scope");
    await settle();
    expect(reopens).toBe(0);
    scopes.release("panel");
  } finally {
    setSystemTime();
  }
});

for (const retained of [false, true]) {
  test(`only the background upgrade asks for the full direct window (retained access=${retained})`, async () => {
    setSystemTime(new Date("2026-10-25T00:00:00Z"));
    const flags: Array<[string, boolean | undefined]> = [];
    const scopes = new NodeWorkspaceScopes(async () => ({}));
    const reopen = (via: string) => async (upgrade?: boolean) => {
      flags.push([via, upgrade]);
      return binding(`relay-${flags.length}`, 45000 + flags.length);
    };
    scopes.track("panel", "old", {
      invoke: async () => ({}),
      relayed: true,
      reopen: reopen("scope"),
      ...(retained
        ? {
            retain: async () => ({
              invoke: async () => ({}),
              reopen: reopen("retained"),
              release: () => undefined,
            }),
          }
        : {}),
    });
    try {
      const via = retained ? "retained" : "scope";
      setSystemTime(new Date(Date.now() + WORKSPACE_DIRECT_RETRY_MS));
      scopes.noteUse("panel");
      await settle();
      await settle();
      expect(flags).toEqual([[via, true]]);
      // A reconcile replaces a lost grant: a foreground open, grace and all.
      scopes.invalidate("panel");
      await settle();
      await settle();
      expect(flags).toEqual([
        [via, true],
        [via, undefined],
      ]);
    } finally {
      scopes.releaseAll();
      setSystemTime();
    }
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

for (const change of ["release", "replace", "invalidate", "epoch", "retarget-throw"] as const) {
  test(`a pending upgrade cleans its candidate after ${change}`, async () => {
    setSystemTime(new Date("2026-10-25T00:00:00Z"));
    const pending = deferred<WorkspaceBinding>();
    const revoked: string[] = [];
    let portalReleased = false;
    let retained = false;
    let releases = 0;
    let epoch = 1;
    const applied: string[] = [];
    const scopes = new NodeWorkspaceScopes(async () => ({}));
    const invoke = (command: string, args: Record<string, unknown>) => {
      if (portalReleased) throw new Error("Scope is released");
      if (command === "close_node_workspace") revoked.push(String(args.workspaceId));
      return Promise.resolve({});
    };
    scopes.track("panel", "old", {
      invoke,
      relayed: true,
      epoch: () => epoch,
      reopen: () => pending.promise,
      retain: async () => {
        retained = true;
        return {
          invoke: async (command, args) => {
            expect(retained).toBe(true);
            if (command === "close_node_workspace") revoked.push(String(args.workspaceId));
            return {};
          },
          reopen: () => pending.promise,
          release: () => {
            retained = false;
            releases++;
          },
        };
      },
      retarget: (value) => {
        if (change === "retarget-throw") throw new Error("callback failed synchronously");
        applied.push(value.workspaceId);
      },
    });
    try {
      setSystemTime(new Date(Date.now() + WORKSPACE_DIRECT_RETRY_MS));
      scopes.noteUse("panel");
      await settle();
      expect(retained).toBe(true);
      if (change === "release") scopes.release("panel");
      if (change === "replace") scopes.track("panel", "replacement", { invoke });
      if (change === "invalidate") scopes.invalidate("panel");
      if (change === "epoch") epoch++;
      portalReleased = true;
      pending.resolve(directBinding("trial"));
      await settle();
      await settle();
      expect(applied).toEqual([]);
      expect(revoked).toContain("trial");
      if (change === "release" || change === "replace") expect(revoked).toContain("old");
      expect(releases).toBe(1);
      expect(retained).toBe(false);
      // Even release callbacks that throw synchronously are contained.
      expect(() => scopes.releaseAll()).not.toThrow();
    } finally {
      scopes.releaseAll();
      setSystemTime();
    }
  });
}

test("a rejected retry releases retained access and the next use can recover", async () => {
  setSystemTime(new Date("2026-10-25T00:00:00Z"));
  const pending = deferred<WorkspaceBinding>();
  let reopens = 0;
  let releases = 0;
  const applied: string[] = [];
  const scopes = new NodeWorkspaceScopes(async () => ({}));
  const reopen = () =>
    ++reopens === 1 ? pending.promise : Promise.resolve(directBinding("recovered"));
  scopes.track("panel", "old", {
    relayed: true,
    reopen,
    retain: async () => ({
      invoke: async () => ({}),
      reopen,
      release: () => {
        releases++;
      },
    }),
    retarget: (value) => {
      applied.push(value.workspaceId);
    },
  });
  try {
    setSystemTime(new Date(Date.now() + WORKSPACE_DIRECT_RETRY_MS));
    scopes.noteUse("panel");
    await settle();
    pending.reject(new Error("probe failed"));
    await settle();
    await settle();
    expect(releases).toBe(1);
    setSystemTime(new Date(Date.now() + WORKSPACE_DIRECT_RETRY_MS));
    scopes.noteUse("panel");
    await settle();
    await settle();
    expect(applied).toEqual(["recovered"]);
    expect(releases).toBe(2);
  } finally {
    scopes.releaseAll();
    setSystemTime();
  }
});

test("invalidation during a retry rejects the candidate and reconcile re-arms relay retries", async () => {
  setSystemTime(new Date("2026-10-25T00:00:00Z"));
  const pending = deferred<WorkspaceBinding>();
  const applied: string[] = [];
  const revoked: string[] = [];
  let reopens = 0;
  const scopes = new NodeWorkspaceScopes(async (command, args) => {
    if (command === "close_node_workspace") revoked.push(String(args.workspaceId));
    return {};
  });
  scopes.track("panel", "old", {
    relayed: true,
    reopen: () => {
      reopens++;
      if (reopens === 1) return pending.promise;
      return Promise.resolve(reopens === 2 ? binding("new-relay", 45002) : directBinding("direct"));
    },
    retarget: (value) => {
      applied.push(value.workspaceId);
    },
  });
  try {
    setSystemTime(new Date(Date.now() + WORKSPACE_DIRECT_RETRY_MS));
    scopes.noteUse("panel");
    await settle();
    scopes.invalidate("panel");
    pending.resolve(directBinding("stale"));
    await settle();
    await settle();
    expect(revoked).toContain("stale");
    expect(applied).toEqual([]);
    await scopes.reconcile("panel");
    expect(applied).toEqual(["new-relay"]);
    scopes.noteUse("panel");
    await settle();
    expect(reopens).toBe(2);
    setSystemTime(new Date(Date.now() + WORKSPACE_DIRECT_RETRY_MS));
    scopes.noteUse("panel");
    await settle();
    await settle();
    expect(applied).toEqual(["new-relay", "direct"]);
  } finally {
    scopes.releaseAll();
    setSystemTime();
  }
});

test("logs the grant and every route probe with its node, outcome and duration, and no origin", async () => {
  const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
  const logs = captureLogs();
  let clock = 0;
  try {
    const opened = await openNodeWorkspace({
      nodeId: "bk_c",
      commandNodeName: "B",
      now: () => (clock += 25),
      invoke: async () => ({
        workspaceId: "w",
        nodeId: "bk_c",
        nodeName: "omarchy-hp",
        grant: { token: "grant-secret", expiresAt: Date.now() + 60_000 },
        directOrigins: ["https://wrong.example.ts.net", "https://c.example.ts.net"],
        relayBase: "/__orkestrator/nodes/bk_c",
      }),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.startsWith("https://wrong")) throw new TypeError("fetch failed");
        return new Response("{}", { status: 401 });
      }) as typeof fetch,
      relay: () => ({ baseUrl: "http://127.0.0.1:45001", token: "command-b-token" }),
    });
    expect(opened.params.path).toBe("relay");
    const records = logs
      .records()
      .filter((record) => record.area === "workspaces")
      .map(({ level, event, fields }) => ({ level, event, fields }));
    expect(records[0]).toEqual({
      level: "info",
      event: "workspace.opened",
      fields: { nodeId: "bk_c", nodeName: "omarchy-hp", durationMs: 25, directRoutes: 2 },
    });
    expect(records.slice(1)).toEqual([
      {
        level: "info",
        event: "workspace.route-probed",
        fields: {
          nodeId: "bk_c",
          nodeName: "omarchy-hp",
          route: "direct",
          attempt: 1,
          outcome: "unreachable",
          durationMs: 50,
        },
      },
      {
        level: "info",
        event: "workspace.route-probed",
        fields: {
          nodeId: "bk_c",
          nodeName: "omarchy-hp",
          route: "direct",
          attempt: 2,
          outcome: "authentication-required",
          durationMs: 50,
        },
      },
    ]);
    const text = JSON.stringify(records);
    expect(text).not.toContain("example.ts.net");
    expect(text).not.toContain("grant-secret");
  } finally {
    logs.restore();
  }
});

// `protocol`: a route that does not answer the hello fails its check.
for (const outcome of ["hello", "other-node", "protocol"] as const) {
  test(`logs the loopback ${outcome} outcome without grant or origin data`, async () => {
    const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
    const logs = captureLogs();
    const calls: string[] = [];
    let clock = 0;
    try {
      const opening = openNodeWorkspace({
        nodeId: "bk_c",
        commandNodeName: "B",
        now: () => (clock += 25),
        invoke: async (command) => {
          calls.push(command);
          return {
            workspaceId: "w",
            nodeId: "bk_c",
            nodeName: "Leaf",
            grant: { token: "grant-secret", expiresAt: Date.now() + 60_000 },
            directOrigins: [],
            loopbackOrigin: "http://127.0.0.1:45002",
            relayBase: "/__orkestrator/nodes/bk_c",
          };
        },
        fetchImpl: (async (_input: string | URL | Request) => {
          if (outcome === "protocol") return new Response("{}", { status: 404 });
          return Response.json({
            schemaVersion: 1,
            installationId: outcome === "hello" ? "bk_c" : "bk_other",
            generation: "test",
            appVersion: "1.0.0",
            clientApi: { minVersion: 1, maxVersion: 1 },
            capabilities: {},
            endpointRole: "client",
            profile: {
              revision: 1,
              displayName: "Leaf",
              colorToken: "teal",
              updatedAt: "2026-11-06T00:00:00.000Z",
            },
          });
        }) as typeof fetch,
      });
      if (outcome === "hello") {
        const opened = await opening;
        expect(opened.baseUrl).toBe("http://127.0.0.1:45002");
        expect(opened.params.path).toBe("relay");
      } else {
        await expect(opening).rejects.toThrow("cannot be reached");
        expect(calls).toContain("close_node_workspace");
      }
      const probes = logs.records().filter((record) => record.event === "workspace.route-probed");
      expect(probes.map(({ fields }) => fields)).toEqual([
        {
          nodeId: "bk_c",
          nodeName: "Leaf",
          route: "loopback",
          attempt: 1,
          outcome,
          durationMs: 25,
        },
      ]);
      const text = JSON.stringify(logs.records());
      expect(text).not.toContain("grant-secret");
      expect(text).not.toContain("127.0.0.1");
    } finally {
      logs.restore();
    }
  });
}

const leafHello = (installationId: string) =>
  JSON.stringify({
    schemaVersion: 1,
    installationId,
    generation: "test",
    appVersion: "1.0.0",
    clientApi: { minVersion: 1, maxVersion: 1 },
    capabilities: {},
    endpointRole: "client",
    profile: {
      revision: 1,
      displayName: "Leaf",
      colorToken: "teal",
      updatedAt: "2026-11-06T00:00:00.000Z",
    },
  });

/**
 * A leaf whose hello answers `delayMs` after each request (never, for null),
 * on fake timers. A request aborted before then fails as fetch does.
 */
function slowLeaf(delayMs: number | null) {
  const requests: string[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    requests.push(String(input instanceof Request ? input.url : input));
    return new Promise((resolve, reject) => {
      const signal = init?.signal;
      const timer =
        delayMs === null
          ? undefined
          : setTimeout(
              () => resolve({ status: 200, text: async () => leafHello("bk_c") } as Response),
              delayMs,
            );
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

/** Advance fake time in small steps until `promise` settles; returns the time taken. */
async function driveFakeTime(promise: Promise<unknown>, limitMs = 60_000): Promise<number> {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  let elapsed = 0;
  await settle();
  while (!settled && elapsed < limitMs) {
    jest.advanceTimersByTime(100);
    elapsed += 100;
    await settle();
  }
  return elapsed;
}

const leafWorkspace = (calls: string[], extra: Record<string, unknown> = {}) =>
  (async (command: string) => {
    calls.push(command);
    return {
      workspaceId: "w",
      nodeId: "bk_c",
      nodeName: "Leaf",
      grant: { token: "grant", expiresAt: Date.now() + 60_000 },
      directOrigins: ["https://c.example.ts.net"],
      relayBase: "/__orkestrator/nodes/bk_c",
      ...extra,
    };
  }) as (command: string, args: Record<string, unknown>) => Promise<unknown>;

for (const delayMs of [4_000, 7_000, 10_000]) {
  test(`with no relay, a direct route whose hello answers after ${delayMs} ms still opens`, async () => {
    const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
    const logs = captureLogs();
    jest.useFakeTimers();
    try {
      const calls: string[] = [];
      const leaf = slowLeaf(delayMs);
      const opening = openNodeWorkspace({
        nodeId: "bk_c",
        commandNodeName: "B",
        now: () => 0,
        invoke: leafWorkspace(calls),
        fetchImpl: leaf.fetchImpl,
      });
      const elapsed = await driveFakeTime(opening);
      const opened = await opening;
      expect(opened.baseUrl).toBe("https://c.example.ts.net");
      expect(opened.params.path).toBe("direct");
      expect(calls).toEqual(["open_node_workspace"]);
      // The short probe gave up, the patient one was answered.
      expect(leaf.requests).toHaveLength(2);
      expect(elapsed).toBeLessThanOrEqual(DIRECT_PROBE_TIMEOUT_MS + delayMs + 200);
      const outcomes = logs
        .records()
        .filter((record) => record.event === "workspace.route-probed")
        .map(({ fields }) => [fields?.outcome, fields?.patient ?? false]);
      expect(outcomes).toEqual([
        ["timeout", false],
        ["hello", true],
      ]);
    } finally {
      jest.useRealTimers();
      logs.restore();
    }
  });
}

test("with no relay, a slow loopback route also gets the patient probe", async () => {
  jest.useFakeTimers();
  try {
    const calls: string[] = [];
    const leaf = slowLeaf(5_000);
    const opening = openNodeWorkspace({
      nodeId: "bk_c",
      commandNodeName: "B",
      now: () => 0,
      invoke: leafWorkspace(calls, {
        directOrigins: [],
        loopbackOrigin: "http://127.0.0.1:45002",
      }),
      fetchImpl: leaf.fetchImpl,
    });
    await driveFakeTime(opening);
    const opened = await opening;
    expect(opened.baseUrl).toBe("http://127.0.0.1:45002");
    expect(opened.params.path).toBe("relay");
    expect(leaf.requests).toHaveLength(2);
  } finally {
    jest.useRealTimers();
  }
});

test("with no relay, a leaf that never answers fails within the bounded probes", async () => {
  jest.useFakeTimers();
  try {
    const calls: string[] = [];
    const leaf = slowLeaf(null);
    const opening = openNodeWorkspace({
      nodeId: "bk_c",
      commandNodeName: "B",
      now: () => 0,
      invoke: leafWorkspace(calls, {
        directOrigins: ["https://c.example.ts.net", "https://c-lan.example.ts.net"],
      }),
      fetchImpl: leaf.fetchImpl,
    });
    const outcome = opening.then(
      () => null,
      (error: Error) => error.message,
    );
    const elapsed = await driveFakeTime(outcome);
    expect(await outcome).toBe("Leaf cannot be reached from this computer right now.");
    expect(calls).toEqual(["open_node_workspace", "close_node_workspace"]);
    // Both passes run their probes together.
    expect(leaf.requests).toHaveLength(4);
    expect(elapsed).toBeGreaterThanOrEqual(DIRECT_PROBE_TIMEOUT_MS + PATIENT_PROBE_TIMEOUT_MS);
    expect(elapsed).toBeLessThanOrEqual(DIRECT_PROBE_TIMEOUT_MS + PATIENT_PROBE_TIMEOUT_MS + 200);
  } finally {
    jest.useRealTimers();
  }
});

test("with no relay, the first route to answer its patient probe wins", async () => {
  jest.useFakeTimers();
  try {
    const calls: string[] = [];
    const dead = slowLeaf(null);
    const slow = slowLeaf(6_000);
    const opening = openNodeWorkspace({
      nodeId: "bk_c",
      commandNodeName: "B",
      now: () => 0,
      invoke: leafWorkspace(calls, {
        directOrigins: ["https://dead.example.ts.net", "https://c.example.ts.net"],
      }),
      fetchImpl: ((input: string | URL | Request, init?: RequestInit) =>
        String(input).startsWith("https://dead")
          ? dead.fetchImpl(input, init)
          : slow.fetchImpl(input, init)) as typeof fetch,
    });
    const elapsed = await driveFakeTime(opening);
    const opened = await opening;
    expect(opened.baseUrl).toBe("https://c.example.ts.net");
    // Not held until the dead route's patient probe times out.
    expect(elapsed).toBeLessThan(DIRECT_PROBE_TIMEOUT_MS + PATIENT_PROBE_TIMEOUT_MS);
  } finally {
    jest.useRealTimers();
  }
});

test("several stalled routes share one sub-second grace period before relay", async () => {
  const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
  const logs = captureLogs();
  jest.useFakeTimers();
  try {
    const calls: string[] = [];
    const leaf = slowLeaf(5_000);
    const opening = openNodeWorkspace({
      nodeId: "bk_c",
      commandNodeName: "B",
      now: () => 0,
      invoke: leafWorkspace(calls, {
        directOrigins: ["https://one.test", "https://two.test", "https://three.test"],
      }),
      fetchImpl: leaf.fetchImpl,
      relay: () => ({ baseUrl: "http://127.0.0.1:45001", token: "command-b-token" }),
    });
    const elapsed = await driveFakeTime(opening);
    const opened = await opening;
    expect(opened.params.path).toBe("relay");
    expect(opened.baseUrl).toBe("http://127.0.0.1:45001/__orkestrator/nodes/bk_c");
    expect(leaf.requests).toHaveLength(3);
    expect(elapsed).toBeLessThan(1000);
    expect(elapsed).toBeGreaterThanOrEqual(DIRECT_GRACE_MS);
    const probes = logs.records().filter((r) => r.event === "workspace.route-probed");
    expect(probes.map((r) => r.fields?.outcome)).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(JSON.stringify(probes)).not.toContain(".test");
    await settle();
    expect(logs.records().filter((r) => r.event === "workspace.route-probed")).toHaveLength(3);
    expect(elapsed).toBeLessThanOrEqual(DIRECT_GRACE_MS + 200);
  } finally {
    logs.restore();
    jest.useRealTimers();
  }
});

for (const backgroundUpgrade of [false, true]) {
  test(`first matching hello wins despite a wrong node and a stalled route (upgrade=${backgroundUpgrade})`, async () => {
    jest.useFakeTimers();
    try {
      const slow = slowLeaf(null);
      const delay = backgroundUpgrade ? 900 : 100;
      const leaf = slowLeaf(delay);
      const opening = openNodeWorkspace({
        nodeId: "bk_c",
        commandNodeName: "B",
        backgroundUpgrade,
        invoke: leafWorkspace([], {
          directOrigins: ["https://wrong.test", "https://dead.test", "https://leaf.test"],
        }),
        relay: () => ({ baseUrl: "https://relay.test", token: "relay" }),
        fetchImpl: (async (input: URL, init?: RequestInit) => {
          if (input.hostname === "wrong.test") return new Response(leafHello("bk_other"));
          return (input.hostname === "dead.test" ? slow : leaf).fetchImpl(input, init);
        }) as typeof fetch,
      });
      const elapsed = await driveFakeTime(opening);
      expect((await opening).baseUrl).toBe("https://leaf.test");
      expect(elapsed).toBeLessThanOrEqual(delay + 200);
      expect(slow.requests).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });
}

test("a verified SSH forward can win while direct routes are stalled", async () => {
  jest.useFakeTimers();
  try {
    const dead = slowLeaf(null);
    const forward = slowLeaf(100);
    const loopbackOrigin = "http://127.0.0.1:45002";
    const opening = openNodeWorkspace({
      nodeId: "bk_c",
      commandNodeName: "B",
      invoke: leafWorkspace([], { loopbackOrigin }),
      fetchImpl: ((input: URL, init?: RequestInit) =>
        (input.origin === loopbackOrigin ? forward : dead).fetchImpl(input, init)) as typeof fetch,
    });
    expect(await driveFakeTime(opening)).toBeLessThan(1000);
    expect((await opening).baseUrl).toBe(loopbackOrigin);
    expect(forward.requests).toHaveLength(1);
  } finally {
    jest.useRealTimers();
  }
});

test("when the relay returns null, only timed-out direct routes get the patient probe", async () => {
  const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
  const logs = captureLogs();
  jest.useFakeTimers();
  try {
    const calls: string[] = [];
    const leaf = slowLeaf(5_000);
    const unreachable = "https://unreachable.example.ts.net";
    const slow = "https://c.example.ts.net";
    const requests: string[] = [];
    const relay = mock(() => null);
    const opening = openNodeWorkspace({
      nodeId: "bk_c",
      commandNodeName: "B",
      invoke: leafWorkspace(calls, {
        directOrigins: [unreachable, slow],
        loopbackOrigin: "http://127.0.0.1:45002",
      }),
      relay,
      fetchImpl: (async (input: URL, init?: RequestInit) => {
        requests.push(input.origin);
        if (input.origin === unreachable) throw new TypeError("Failed to fetch");
        return leaf.fetchImpl(input, init);
      }) as typeof fetch,
    });
    const elapsed = await driveFakeTime(opening);
    const opened = await opening;
    expect(opened.baseUrl).toBe(slow);
    expect(opened.params.path).toBe("direct");
    expect(relay).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([unreachable, slow, slow]);
    expect(calls).toEqual(["open_node_workspace"]);
    // The grace period did not cut the slow route's first check short: it ran
    // its full timeout, and only then did the patient probe start.
    const outcomes = logs
      .records()
      .filter((record) => record.event === "workspace.route-probed")
      .map(({ fields }) => [fields?.outcome, fields?.patient ?? false]);
    expect(outcomes).toEqual([
      ["unreachable", false],
      ["timeout", false],
      ["hello", true],
    ]);
    expect(elapsed).toBeGreaterThanOrEqual(DIRECT_PROBE_TIMEOUT_MS + 5_000);
    expect(elapsed).toBeLessThanOrEqual(DIRECT_PROBE_TIMEOUT_MS + 5_000 + 200);
  } finally {
    jest.useRealTimers();
    logs.restore();
  }
});

for (const scenario of [
  { name: "grace period", relay: true, abortAfterMs: 200 },
  { name: "patient probe", relay: false, abortAfterMs: DIRECT_PROBE_TIMEOUT_MS + 500 },
] as const) {
  test(`aborting the caller during the ${scenario.name} cancels each probe once and revokes the grant`, async () => {
    const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
    const logs = captureLogs();
    jest.useFakeTimers();
    try {
      const calls: string[] = [];
      const leaf = slowLeaf(null);
      const relay = mock(() => ({ baseUrl: "http://127.0.0.1:45001", token: "command-b-token" }));
      const caller = new AbortController();
      const reason = new Error("Node scope was released");
      const opening = openNodeWorkspace({
        nodeId: "bk_c",
        commandNodeName: "B",
        now: () => 0,
        signal: caller.signal,
        invoke: leafWorkspace(calls, {
          directOrigins: ["https://one.test", "https://two.test"],
        }),
        fetchImpl: leaf.fetchImpl,
        ...(scenario.relay ? { relay } : {}),
      });
      const outcome = opening.then(
        () => null,
        (error: unknown) => error,
      );
      await settle();
      jest.advanceTimersByTime(scenario.abortAfterMs);
      await settle();
      await settle();
      const probesBefore = scenario.relay ? 2 : 4;
      expect(leaf.requests).toHaveLength(probesBefore);
      let settled = false;
      void outcome.then(() => (settled = true));
      caller.abort(reason);
      // Settles without advancing the clock: no grace or probe timer is awaited.
      for (let i = 0; i < 20 && !settled; i++) await settle();
      expect(settled).toBe(true);
      expect(await outcome).toBe(reason);
      expect(relay).not.toHaveBeenCalled();
      expect(calls).toEqual(["open_node_workspace", "close_node_workspace"]);
      const outcomes = () =>
        logs
          .records()
          .filter((record) => record.event === "workspace.route-probed")
          .map(({ fields }) => [fields?.outcome, fields?.patient ?? false]);
      const expected = scenario.relay
        ? [
            ["cancelled", false],
            ["cancelled", false],
          ]
        : [
            ["timeout", false],
            ["timeout", false],
            ["cancelled", true],
            ["cancelled", true],
          ];
      expect(outcomes()).toEqual(expected);
      // Nothing more is logged or opened once the timers would have fired.
      jest.advanceTimersByTime(PATIENT_PROBE_TIMEOUT_MS + DIRECT_PROBE_TIMEOUT_MS);
      await settle();
      expect(outcomes()).toEqual(expected);
      expect(leaf.requests).toHaveLength(probesBefore);
      expect(calls).toEqual(["open_node_workspace", "close_node_workspace"]);
    } finally {
      jest.useRealTimers();
      logs.restore();
    }
  });
}
