import { describe, expect, mock, test } from "bun:test";
import { gzipSync } from "node:zlib";
import {
  BACKEND_CAPABILITIES,
  BACKEND_HELLO_PATH,
  parseBackendHello,
} from "@orkestrator/protocol/backend-profile";
import {
  MAX_INVOKE_BATCH_ENTRIES,
  MAX_INVOKE_BATCH_RESPONSE_BYTES,
  parseInvokeBatchAnswer,
} from "@orkestrator/protocol/invoke-batch";
import type { BackendHelloIdentity } from "../src/gateway";
import {
  registryCommandAccess,
  registryCommandBatchable,
} from "../src/core/nodes/workspace-grant-test-support.js";
import { readGatewayMetrics, requestUrl, startGateway } from "./gateway-test-harness.js";

// Network-bytes ticket 2037: `{ batch }` on `/__orkestrator/invoke` runs the
// reads a client issued in the same tick, one answer per entry.

const identity: BackendHelloIdentity = {
  installationId: "bk_batch-node",
  generation: "generation-1",
  appVersion: "9.9.9-test",
  profile: {
    revision: 1,
    displayName: "Batch",
    colorToken: "teal",
    updatedAt: "2026-12-12T00:00:00.000Z",
  },
};

function headers(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function postBatch(
  info: { url: string; token: string },
  batch: unknown[],
  token = info.token,
) {
  const response = await requestUrl(`${info.url}__orkestrator/invoke`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({ batch }),
  });
  return response;
}

function batchBackend(
  invoke: (
    command: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ) => unknown = (command, args) => ({
    command,
    args,
  }),
) {
  const calls: string[] = [];
  return {
    calls,
    backend: {
      invoke: mock(
        async (
          command: string,
          args: Record<string, unknown>,
          options?: { signal?: AbortSignal },
        ) => {
          calls.push(command);
          return invoke(command, args, options);
        },
      ),
      hasCommand: () => true,
      commandAccess: registryCommandAccess,
      commandBatchable: registryCommandBatchable,
    },
  };
}

describe("invoke batches", () => {
  test("the hello advertises the capability unless it is turned off", async () => {
    for (const [env, expected] of [
      [{}, 2],
      [{ ORKESTRATOR_INVOKE_BATCH: "off" }, undefined],
    ] as const) {
      const { info } = await startGateway({
        backendHello: async () => identity,
        env: { ORKESTRATOR_GATEWAY_TOKEN: "test-token-123456", ...env },
      });
      const response = await requestUrl(new URL(BACKEND_HELLO_PATH, info.url).toString(), {
        headers: { authorization: `Bearer ${info.token}` },
      });
      const hello = parseBackendHello(response.json());
      expect(hello.capabilities[BACKEND_CAPABILITIES.invokeBatches]).toBe(expected);
    }
  });

  test("three reads become one request with three answers, in order", async () => {
    const { backend, calls } = batchBackend();
    const { info } = await startGateway({ backend });
    const response = await postBatch(info, [
      { command: "get_projects", args: { summaryIcons: true } },
      { command: "get_environment_snapshots", args: {} },
      { command: "get_config" },
    ]);
    expect(response.status).toBe(200);
    const answers = parseInvokeBatchAnswer(response.json(), 3);
    expect(answers).toEqual([
      { result: { command: "get_projects", args: { summaryIcons: true } } },
      { result: { command: "get_environment_snapshots", args: {} } },
      { result: { command: "get_config", args: {} } },
    ]);
    expect(calls.sort()).toEqual(["get_config", "get_environment_snapshots", "get_projects"]);

    // Per-command metrics still see each entry; the batch is counted once.
    const metrics = await readGatewayMetrics(info);
    expect(metrics.commands.get_projects?.count).toBe(1);
    expect(metrics.commands.get_environment_snapshots?.count).toBe(1);
    expect(metrics.commands.get_config?.count).toBe(1);
    expect(metrics.invokeBatches).toEqual({ requests: 1, entries: 3, single: 0 });
    expect(metrics.routes.invoke?.requests).toBe(1);
  });

  test("a slow small read is handed back, and the reads behind it still answer", async () => {
    let release: (value: unknown) => void = () => undefined;
    const { backend, calls } = batchBackend((command) =>
      command === "changes_get_view"
        ? new Promise((resolve) => {
            release = resolve;
          })
        : command,
    );
    const { info } = await startGateway({ backend });
    const response = await postBatch(info, [
      { command: "get_compose_draft", args: { draftKey: "k" } },
      { command: "changes_get_view", args: {} },
      { command: "get_config" },
    ]);
    expect(parseInvokeBatchAnswer(response.json(), 3)).toEqual([
      { result: "get_compose_draft" },
      { single: true },
      { result: "get_config" },
    ]);
    expect(calls).toEqual(["get_compose_draft", "changes_get_view", "get_config"]);
    release(null);
  });

  test("a read handed back as slow is told to stop, and its resend still answers", async () => {
    const signals = new Map<string, AbortSignal>();
    let views = 0;
    const { backend } = batchBackend((command, _args, options) => {
      if (command !== "changes_get_view") {
        signals.set(command, options!.signal!);
        return command;
      }
      views += 1;
      if (views > 1) return "view";
      const signal = options!.signal!;
      signals.set(command, signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
      });
    });
    const { info } = await startGateway({ backend });
    const response = await postBatch(info, [
      { command: "changes_get_view", args: {} },
      { command: "get_compose_draft", args: { draftKey: "k" } },
    ]);
    expect(parseInvokeBatchAnswer(response.json(), 2)).toEqual([
      { single: true },
      { result: "get_compose_draft" },
    ]);
    expect(signals.get("changes_get_view")!.aborted).toBe(true);
    // Only the abandoned read: its neighbour ran under its own signal.
    expect(signals.get("get_compose_draft")!.aborted).toBe(false);
    const resent = await requestUrl(`${info.url}__orkestrator/invoke`, {
      method: "POST",
      headers: headers(info.token),
      body: JSON.stringify({ command: "changes_get_view", args: {} }),
    });
    expect(resent.json()).toEqual({ result: "view" });
  });

  test("after two slow reads the rest is handed back without running", async () => {
    const releases: Array<(value: unknown) => void> = [];
    const { backend, calls } = batchBackend(
      () => new Promise((resolve) => void releases.push(resolve)),
    );
    const { info } = await startGateway({ backend });
    const response = await postBatch(info, [
      { command: "changes_get_view", args: { resource: "a" } },
      { command: "changes_get_view", args: { resource: "b" } },
      { command: "get_config" },
    ]);
    expect(parseInvokeBatchAnswer(response.json(), 3)).toEqual([
      { single: true },
      { single: true },
      { single: true },
    ]);
    expect(calls).toHaveLength(2);
    for (const release of releases) release(null);
  });

  test("one failing entry answers its own error and the others still succeed", async () => {
    const { backend } = batchBackend((command, args) => {
      if (command === "get_environment_snapshots") {
        throw Object.assign(new Error("No such project"), { code: "project-missing" });
      }
      return { command, args };
    });
    const { info } = await startGateway({ backend });
    const response = await postBatch(info, [
      { command: "get_projects", args: {} },
      { command: "get_environment_snapshots", args: {} },
      { command: "get_config", args: {} },
    ]);
    expect(response.status).toBe(200);
    const answers = parseInvokeBatchAnswer(response.json(), 3);
    expect(answers?.[0]).toEqual({ result: { command: "get_projects", args: {} } });
    expect(answers?.[1]).toEqual({
      status: 500,
      error: "No such project",
      code: "project-missing",
    });
    expect(answers?.[2]).toEqual({ result: { command: "get_config", args: {} } });
    const metrics = await readGatewayMetrics(info);
    expect(metrics.commands.get_environment_snapshots?.failures).toBe(1);
  });

  test("a mutation or a hot-path command is never run inside a batch", async () => {
    const { backend, calls } = batchBackend();
    const { info } = await startGateway({ backend });
    const response = await postBatch(info, [
      { command: "get_projects", args: {} },
      { command: "update_backend_profile", args: { expectedRevision: 1, displayName: "x" } },
      { command: "terminal_write", args: { sessionId: "s", data: "rm -rf /\n" } },
      { command: "set_terminal_stream_events", args: {} },
      { command: "public_action", args: {} },
    ]);
    expect(response.status).toBe(200);
    expect(parseInvokeBatchAnswer(response.json(), 5)).toEqual([
      { result: { command: "get_projects", args: {} } },
      { single: true },
      { single: true },
      { single: true },
      { single: true },
    ]);
    expect(calls).toEqual(["get_projects"]);
    expect((await readGatewayMetrics(info)).invokeBatches).toEqual({
      requests: 1,
      entries: 5,
      single: 4,
    });
  });

  test("network-backed reads go alone even when submitted alongside a local read", async () => {
    const { backend, calls } = batchBackend();
    const { info } = await startGateway({ backend });
    const response = await postBatch(info, [
      { command: "list_github_pull_requests" },
      { command: "get_projects" },
    ]);
    expect(parseInvokeBatchAnswer(response.json(), 2)).toEqual([
      { single: true },
      { result: { command: "get_projects", args: {} } },
    ]);
    expect(calls).toEqual(["get_projects"]);
  });

  test("near the cap, later entries go alone without first executing in the batch", async () => {
    const large = "x".repeat(MAX_INVOKE_BATCH_RESPONSE_BYTES - 1024);
    const { backend, calls } = batchBackend((command) =>
      command === "get_projects" ? large : "y".repeat(2048),
    );
    const { info } = await startGateway({ backend });
    const response = await postBatch(info, [
      { command: "get_projects" },
      { command: "get_config" },
      { command: "get_environment_snapshots" },
    ]);
    const answers = parseInvokeBatchAnswer(response.json(), 3);
    expect(answers?.[0]).toEqual({ result: large });
    expect(answers?.slice(1)).toEqual([{ single: true }, { single: true }]);
    expect(calls).toEqual(["get_projects"]);

    for (const command of ["get_config", "get_environment_snapshots"]) {
      const single = await requestUrl(`${info.url}__orkestrator/invoke`, {
        method: "POST",
        headers: headers(info.token),
        body: JSON.stringify({ command }),
      });
      expect(single.status).toBe(200);
    }
    expect(calls).toEqual(["get_projects", "get_config", "get_environment_snapshots"]);
  });

  test("an unexpectedly oversized answer stops further batch execution", async () => {
    const { backend, calls } = batchBackend(() => "x".repeat(MAX_INVOKE_BATCH_RESPONSE_BYTES));
    const { info } = await startGateway({ backend });
    const response = await postBatch(info, [
      { command: "get_projects" },
      { command: "get_config" },
    ]);
    expect(parseInvokeBatchAnswer(response.json(), 2)).toEqual([
      { single: true },
      { single: true },
    ]);
    expect(calls).toEqual(["get_projects"]);
  });

  test("a command body limit refuses only the oversized entry", async () => {
    const { backend, calls } = batchBackend();
    const { info } = await startGateway({
      backend: {
        ...backend,
        // The current limit table covers mutations. Exercise the 413 branch
        // with a stub classifier that treats one limited command as a read.
        commandBatchable: (command) =>
          command === "validate_mcp_mutation" || registryCommandBatchable(command),
      },
    });
    const response = await postBatch(info, [
      { command: "validate_mcp_mutation", args: { pad: "x".repeat(270 * 1024) } },
      { command: "get_config" },
    ]);
    expect(response.status).toBe(200);
    expect(parseInvokeBatchAnswer(response.json(), 2)).toEqual([
      expect.objectContaining({ status: 413, code: "mcp-management" }),
      { result: { command: "get_config", args: {} } },
    ]);
    expect(calls).toEqual(["get_config"]);
  });

  test("a backend that cannot classify commands runs no entry in a batch", async () => {
    const invoke = mock(async () => "ran");
    const { info } = await startGateway({ backend: { invoke } });
    const response = await postBatch(info, [{ command: "get_projects" }]);
    expect(parseInvokeBatchAnswer(response.json(), 1)).toEqual([{ single: true }]);
    expect(invoke).not.toHaveBeenCalled();
  });

  test("each entry is authorized on its own under a workspace grant", async () => {
    const grant = "okg_batch.secret";
    const { backend, calls } = batchBackend();
    const { info } = await startGateway({
      backend: {
        ...backend,
        commandBatchable: (command) =>
          command === "get_database_stats" || registryCommandBatchable(command),
      },
      backendHello: async () => identity,
      nodeHooks: {
        isPortalOriginAllowed: () => false,
        noteControllerContact: () => undefined,
        authenticateGrant: (token: string) => (token === grant ? Date.now() + 60_000 : null),
      },
    });
    const response = await postBatch(
      info,
      [
        { command: "get_projects", args: {} },
        // A read, but an admin one: a workspace grant may not run it.
        { command: "get_database_stats", args: {} },
      ],
      grant,
    );
    expect(response.status).toBe(200);
    const answers = parseInvokeBatchAnswer(response.json(), 2);
    expect(answers?.[0]).toEqual({ result: { command: "get_projects", args: {} } });
    expect(answers?.[1]).toMatchObject({ status: 403 });
    expect(calls).toEqual(["get_projects"]);
  });

  test("an entry's envelope is checked on its own", async () => {
    const { backend, calls } = batchBackend();
    const { info } = await startGateway({ backend });
    const response = await postBatch(info, [
      { command: "get_projects", args: {}, domain: "projects", version: 1 },
      { command: "get_config", args: {}, domain: 7 },
    ]);
    const answers = parseInvokeBatchAnswer(response.json(), 2);
    expect(answers?.[0]).toEqual({ result: { command: "get_projects", args: {} } });
    expect(answers?.[1]).toMatchObject({ status: 400 });
    expect(calls).toEqual(["get_projects"]);
  });

  test("a malformed or oversized batch is refused whole", async () => {
    const { backend, calls } = batchBackend();
    const { info } = await startGateway({ backend });
    for (const batch of [
      [],
      [{ args: {} }],
      ["get_projects"],
      Array.from({ length: MAX_INVOKE_BATCH_ENTRIES + 1 }, () => ({ command: "get_projects" })),
    ]) {
      const response = await postBatch(info, batch);
      expect(response.status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  test("a gzip-coded batch is decoded like any invoke body", async () => {
    const { backend } = batchBackend();
    const { info } = await startGateway({ backend });
    const json = JSON.stringify({
      batch: [
        { command: "get_projects", args: { pad: "x".repeat(32 * 1024) } },
        { command: "get_config", args: {} },
      ],
    });
    const response = await requestUrl(`${info.url}__orkestrator/invoke`, {
      method: "POST",
      headers: { ...headers(info.token), "content-encoding": "gzip" },
      body: gzipSync(json),
    });
    expect(response.status).toBe(200);
    expect(parseInvokeBatchAnswer(response.json(), 2)?.[1]).toEqual({
      result: { command: "get_config", args: {} },
    });
  });
});
