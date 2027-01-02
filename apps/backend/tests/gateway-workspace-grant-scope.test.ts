import { describe, expect, mock, test } from "bun:test";
import { createServer } from "node:http";
import { redactGlobalConfig, stripRendererCredentials } from "../src/core/commands/validation.js";
import type { BackendHelloIdentity } from "../src/gateway";
import type { BackendInvoker } from "../src/gateway-support-core.js";
import {
  registryCommandAccess,
  registryCommands,
} from "../src/core/nodes/workspace-grant-test-support.js";
import { SET_TERMINAL_STREAM_EVENTS_COMMAND } from "@orkestrator/protocol/gateway-event-stream";
import { requestUrl, startGateway } from "./gateway-test-harness.js";

/**
 * Security report I1: a workspace grant, and the relay that carries the same
 * client API, refuse the machine's global settings and host updates while a
 * workspace keeps its terminals.
 */

const identity: BackendHelloIdentity = {
  installationId: "bk_leaf-node",
  generation: "generation-1",
  appVersion: "9.9.9-test",
  profile: {
    revision: 1,
    displayName: "Leaf",
    colorToken: "teal",
    updatedAt: "2026-10-21T00:00:00.000Z",
  },
  nodeMode: "leaf",
};

const leafConfig = {
  global: redactGlobalConfig({
    terminalHistoryEnabled: true,
    allowedDomains: ["github.com"],
    favoriteModels: [{ platform: "claude", modelId: "leaf-model" }],
    githubToken: "",
  } as Parameters<typeof redactGlobalConfig>[0]),
  repositories: {},
};

/** A whole-settings write that changes nothing but the inherited favourites. */
const olderRealmFavouriteEcho = {
  global: {
    ...leafConfig.global,
    favoriteModels: [{ platform: "claude", modelId: "command-node-model" }],
  },
  preserveInheritedSettings: true,
};

const patchEcho = {
  patch: stripRendererCredentials(leafConfig.global),
  unset: ["absentSetting"],
};

/** Settings writes that would change nothing; a workspace client is refused them all the same. */
const unchangedWrites: Array<[string, Record<string, unknown>]> = [
  ["update_global_config", olderRealmFavouriteEcho],
  [
    "update_global_config",
    {
      global: { ...olderRealmFavouriteEcho.global, experimentalCodexRawEventLogging: true },
      preserveInheritedSettings: true,
    },
  ],
  ["patch_global_config", patchEcho],
  ["patch_global_config", { patch: { openCodeProtocol: "v2" } }],
  ["patch_global_config", {}],
];

const changingWrites: Array<[string, Record<string, unknown>]> = [
  [
    "update_global_config",
    {
      global: { ...leafConfig.global, allowedDomains: ["github.com", "example.com"] },
      preserveInheritedSettings: true,
    },
  ],
  ["patch_global_config", { patch: { defaultNetworkMode: "full" } }],
  ["web_annotations_rollout_set", { mode: "enabled" }],
  ["set_container_resource_limits", { memoryMb: 1024 }],
  ["docker_cleanup_preview", {}],
  ["docker_cleanup_execute", { token: "cleanup-token" }],
  ["save_desktop_connections", { desktopConnections: [] }],
  ...[
    "host.update.apply",
    "host.update.channel",
    "host.update.cancel",
    "host.toolchain.repair",
    "host.image.update",
    "host.gh.update",
    "run.retry",
  ].map((action): [string, Record<string, unknown>] => [
    "public_action",
    {
      schemaVersion: 1,
      actionVersion: 1,
      action,
      input: { confirm: true },
      request: { namespace: "test", requestId: "update-1" },
    },
  ]),
  ["request_host_update", {}],
  ["request_host_restart", { requestId: "request-1" }],
  ["cancel_host_restart", { jobId: "restart-1" }],
  ["request_host_update_check", {}],
  ["set_host_update_channel", { channel: "unstable" }],
  ["set_github_token", { token: "ghp_example" }],
];

const terminalCommands: Array<[string, Record<string, unknown>]> = [
  ["start_local_terminal_session", { environmentId: "env-1" }],
  ["local_terminal_write", { sessionId: "term-1", data: "ls\n" }],
  ["start_terminal_session", { containerId: "c-1" }],
  ["terminal_write", { sessionId: "term-1", data: "ls\n" }],
];

describe("a client grant at the leaf's gateway", () => {
  const grant = "okg_scope.secret";
  const nodeHooks = {
    isPortalOriginAllowed: mock(() => false),
    noteControllerContact: mock(() => undefined),
    authenticateGrant: (token: string) => (token === grant ? Date.now() + 60_000 : null),
  };
  const headers = { authorization: `Bearer ${grant}`, "content-type": "application/json" };

  async function gatewayWithBackend() {
    const invoke = mock(async (command: string) => (command === "get_config" ? leafConfig : null));
    const { info } = await startGateway({
      backend: { invoke, commandAccess: registryCommandAccess },
      backendHello: async () => identity,
      nodeHooks,
    });
    const call = (command: string, args: Record<string, unknown>) =>
      requestUrl(new URL("/__orkestrator/invoke", info.url).toString(), {
        method: "POST",
        headers,
        body: JSON.stringify({ command, args }),
      });
    return { invoke, call };
  }

  test("refuses global settings, credentials and host updates", async () => {
    const { invoke, call } = await gatewayWithBackend();
    for (const [command, args] of changingWrites) {
      const refused = await call(command, args);
      expect({ command, status: refused.status }).toEqual({ command, status: 403 });
    }
    expect(invoke.mock.calls).toEqual([]);
  });

  test("allows Work panel Stop but refuses the leaf-only controller command", async () => {
    const { invoke, call } = await gatewayWithBackend();
    const args = {
      scope: { projectId: "project-1", coordinatorId: "c", conversationId: "chat" },
      input: { requestId: "stop-1", environmentId: "env-1", tabId: "tab-1", stoppedBy: "user" },
    };
    expect((await call("stop_coordinator_worker_turn", args)).status).toBe(200);
    expect(invoke).toHaveBeenCalledWith("stop_coordinator_worker_turn", args, {
      signal: expect.any(AbortSignal),
    });
    expect((await call("stop_controller_worker_turn", args)).status).toBe(403);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  test("still runs terminals", async () => {
    const { invoke, call } = await gatewayWithBackend();
    for (const [command, args] of terminalCommands) {
      expect((await call(command, args)).status).toBe(200);
    }
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(
      terminalCommands.map(([command]) => command),
    );
  });

  test("refuses a settings write that would change nothing, without reading the settings", async () => {
    const { invoke, call } = await gatewayWithBackend();
    for (const [command, args] of unchangedWrites) {
      expect((await call(command, args)).status).toBe(403);
    }
    expect(invoke.mock.calls).toEqual([]);
  });
});

describe("the allow-list at the gateway (plan item 7012)", () => {
  const grant = "okg_allow.secret";
  const nodeHooks = {
    isPortalOriginAllowed: mock(() => false),
    noteControllerContact: mock(() => undefined),
    authenticateGrant: (token: string) => (token === grant ? Date.now() + 60_000 : null),
  };
  const headers = { authorization: `Bearer ${grant}`, "content-type": "application/json" };

  async function grantGateway(backend: BackendInvoker) {
    const { info } = await startGateway({ backend, backendHello: async () => identity, nodeHooks });
    return (command: string) =>
      requestUrl(new URL("/__orkestrator/invoke", info.url).toString(), {
        method: "POST",
        headers,
        body: JSON.stringify({ command, args: {} }),
      });
  }

  /**
   * Workspace commands the gateway answers without calling the backend. A
   * terminal stream lives in the gateway, so only it can change the stream's
   * filter (`set_terminal_stream_events`, efficiency 2008 G-2).
   * `push_set_subscriptions` reaches the backend here: this backend has no
   * push hub.
   */
  const gatewayHandled = new Set<string>([SET_TERMINAL_STREAM_EVENTS_COMMAND]);

  test("a grant runs every workspace command and is refused every admin and internal one", async () => {
    const invoke = mock(async (_command: string) => null);
    const call = await grantGateway({ invoke, commandAccess: registryCommandAccess });
    const commands = registryCommands();
    const statuses: Record<string, number> = {};
    const gatewayAnswers: Record<string, unknown> = {};
    for (const [command] of commands) {
      const response = await call(command);
      statuses[command] = response.status;
      if (gatewayHandled.has(command)) gatewayAnswers[command] = response.json();
    }
    const expected = Object.fromEntries(
      commands.map(([command, access]) => [command, access === "workspace" ? 200 : 403]),
    );
    expect(statuses).toEqual(expected);
    const admitted = commands.filter(([, access]) => access === "workspace").map(([c]) => c);
    // The gateway answers these itself, after the same access check, so a
    // workspace grant runs them without the backend being asked.
    for (const command of gatewayHandled) expect(admitted).toContain(command);
    expect(gatewayAnswers).toEqual({
      // The command's own refusal of the empty arguments, not the grant's.
      [SET_TERMINAL_STREAM_EVENTS_COMMAND]: { result: { status: "refused", reason: "invalid" } },
    });
    // Every other workspace command reached the backend, and nothing else did.
    expect(invoke.mock.calls.map(([command]) => command).sort()).toEqual(
      admitted.filter((command) => !gatewayHandled.has(command)).sort(),
    );
  });

  test("an unregistered or undefined command is refused through a grant", async () => {
    const invoke = mock(async () => null);
    const call = await grantGateway({
      invoke,
      commandAccess: (command) =>
        command === "string_registered" ? undefined : registryCommandAccess(command),
      hasCommand: (command) => command === "string_registered",
    });
    for (const command of ["no_such_command", "string_registered", "__proto__"]) {
      expect({ command, status: (await call(command)).status }).toEqual({ command, status: 403 });
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  test("fails closed when the backend cannot say a command's access", async () => {
    const invoke = mock(async () => null);
    const call = await grantGateway({ invoke });
    for (const command of ["get_config", "get_projects", "local_terminal_write"]) {
      expect({ command, status: (await call(command)).status }).toEqual({ command, status: 403 });
    }
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("the relay through the command node", () => {
  async function relayToFakeLeaf() {
    const seen: Array<{ command: string; authorization?: string }> = [];
    const leaf = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const { command } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          command: string;
        };
        seen.push({ command, authorization: request.headers.authorization });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ result: command === "get_config" ? leafConfig : null }));
      });
    });
    await new Promise<void>((resolve) => leaf.listen(0, "127.0.0.1", resolve));
    const port = (leaf.address() as { port: number }).port;
    const { info } = await startGateway({
      backendHello: async () => identity,
      nodeHooks: {
        isPortalOriginAllowed: mock(() => false),
        noteControllerContact: mock(() => undefined),
        relayTarget: (nodeId: string) =>
          nodeId === "bk_leaf"
            ? {
                baseUrl: `http://127.0.0.1:${port}`,
                headers: { authorization: "Bearer leaf-token" },
              }
            : null,
      },
    });
    const call = (command: string, args: Record<string, unknown>) =>
      requestUrl(
        new URL("/__orkestrator/nodes/bk_leaf/__orkestrator/invoke", info.url).toString(),
        {
          method: "POST",
          headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
          body: JSON.stringify({ command, args }),
        },
      );
    const close = () => new Promise<void>((resolve) => leaf.close(() => resolve()));
    return { seen, call, close };
  }

  test("refuses global settings, credentials and host updates; no write reaches the leaf", async () => {
    const { seen, call, close } = await relayToFakeLeaf();
    try {
      for (const [command, args] of changingWrites) {
        const refused = await call(command, args);
        expect({ command, status: refused.status }).toEqual({ command, status: 403 });
      }
      expect(seen).toEqual([]);
    } finally {
      await close();
    }
  });

  test("still relays terminals", async () => {
    const { seen, call, close } = await relayToFakeLeaf();
    try {
      for (const [command, args] of terminalCommands) {
        expect((await call(command, args)).status).toBe(200);
      }
      expect(seen.map(({ command }) => command)).toEqual(
        terminalCommands.map(([command]) => command),
      );
    } finally {
      await close();
    }
  });

  test("relays every workspace command and refuses the rest, unknown names included (7012)", async () => {
    const { seen, call, close } = await relayToFakeLeaf();
    try {
      const commands = registryCommands();
      const statuses: Record<string, number> = {};
      for (const [command] of [...commands, ["no_such_command", undefined] as const]) {
        statuses[command] = (await call(command, {})).status;
      }
      expect(statuses).toEqual({
        ...Object.fromEntries(
          commands.map(([command, access]) => [command, access === "workspace" ? 200 : 403]),
        ),
        no_such_command: 403,
      });
      // Only workspace commands reached the leaf.
      const admitted = commands.filter(([, access]) => access === "workspace").map(([c]) => c);
      expect(seen.map(({ command }) => command).filter((c) => !admitted.includes(c))).toEqual([]);
      expect(
        seen.filter(({ command }) =>
          ["update_global_config", "patch_global_config"].includes(command),
        ),
      ).toEqual([]);
    } finally {
      await close();
    }
  });

  test("refuses a settings write that would change nothing, without reaching the leaf", async () => {
    const { seen, call, close } = await relayToFakeLeaf();
    try {
      for (const [command, args] of unchangedWrites) {
        expect((await call(command, args)).status).toBe(403);
      }
      expect(seen).toEqual([]);
    } finally {
      await close();
    }
  });
});
