import { relayController } from "../src/core/public-api/relay-context.js";
import { describe, expect, mock, test } from "bun:test";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import {
  BACKEND_CAPABILITIES,
  BACKEND_HELLO_PATH,
  parseBackendHello,
} from "@orkestrator/protocol/backend-profile";
import path from "node:path";
import { buildInvokeEnvelope } from "@orkestrator/protocol/contract/command";
import {
  collectSelfImprovementConversationsCommand,
  collectSelfImprovementDiagnosticsCommand,
} from "@orkestrator/protocol/contract/domains/system";
import { unknownCommand } from "@orkestrator/protocol/contract/errors";
import { CONTROLLER_HEADER, type NodeRecord } from "@orkestrator/protocol/command-nodes";
import type { CommandContext } from "../src/core/commands/context.js";
import { createCommandRegistry } from "../src/core/commands/registry.js";
import { selfImprovementFleet } from "../src/core/commands/registry-self-improvement.js";
import { ClientGrantService } from "../src/core/nodes/client-grants.js";
import { NodeLink } from "../src/core/nodes/node-link.js";
import { readBundleArchive } from "../src/core/self-improvement/bundle.js";
import { withTemporaryStorage } from "../src/core/storage/test-support.js";
import type { BackendHelloIdentity } from "../src/gateway";
import { registryCommandAccess } from "../src/core/nodes/workspace-grant-test-support.js";
import { requestUrl, startGateway } from "./gateway-test-harness.js";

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

function hooks(allowed: string[]) {
  return {
    isPortalOriginAllowed: mock((origin: string) => allowed.includes(origin)),
    noteControllerContact: mock((_id: string) => undefined),
  };
}

test("self-improvement collectors negotiate over a node link and refuse a workspace grant", async () => {
  await withTemporaryStorage(async (storage, dataDir) => {
    const controllerId = "bk_command" as NodeRecord["nodeId"];
    const nodeId = identity.installationId as NodeRecord["nodeId"];
    const controllers: Array<{ controllerId: string }> = [];
    const context = {
      storage,
      runtime: {},
      nodes: {
        attachController: (args: { controllerId: string }) => {
          controllers.push({ controllerId: args.controllerId });
          return { nodeId, mode: "leaf" };
        },
        listControllers: () => controllers,
      },
    } as unknown as CommandContext;
    const registry = createCommandRegistry();
    const seen: Array<[string, number | undefined]> = [];
    const grants = new ClientGrantService();
    const grant = grants.issue({ controllerId, label: "self-improvement test", ttlMs: 60_000 });
    const { info } = await startGateway({
      backendHello: async () => ({ ...identity, domains: registry.helloDomains() }),
      nodeHooks: {
        ...hooks([]),
        authenticateGrant: (token) => grants.authenticate(token)?.expiresAt ?? null,
      },
      backend: {
        hasCommand: (command) => registry.has(command),
        commandAccess: (command) => registry.contracts.get(command)?.access,
        invoke: (command, args, invocation) => {
          seen.push([command, invocation?.version]);
          const handler = registry.get(command);
          if (!handler) throw unknownCommand(command);
          return handler(args, context, invocation);
        },
      },
    });

    const route = {
      id: "route" as NodeRecord["routeOrder"][number],
      kind: "https",
      enabled: true,
      origin: info.url,
    } as const;
    const record: NodeRecord = {
      nodeId,
      enabled: true,
      fallbackName: "Leaf",
      routes: [route],
      routeOrder: [route.id],
      credential: { token: info.token },
      addedAt: "",
      attachment: { status: "pending" },
      source: "portal",
    };
    const link = new NodeLink(record, {
      selfId: controllerId,
      ssh: null,
      onChange: () => {},
      onVerified: () => {},
      attachInfo: async () => ({ displayName: "Command", portalOrigins: [] }),
    });

    const originalClaude = process.env.CLAUDE_CONFIG_DIR;
    const originalCodex = process.env.CODEX_HOME;
    process.env.CLAUDE_CONFIG_DIR = path.join(dataDir, "claude");
    process.env.CODEX_HOME = path.join(dataDir, "codex");
    try {
      await link.start();
      expect(link.connected).toBe(true);
      const fleet = await selfImprovementFleet({
        nodes: {
          mode: () => "command",
          selfIdentity: async () => controllerId,
          selfProfile: async () => ({ displayName: "Command" }),
          listNodes: async () => ({ nodes: [{ ...record, connection: link.view }] }),
          link: () => link,
        },
      } as unknown as CommandContext);
      const leaf = fleet!.leaves[0]!;
      expect((await readBundleArchive(await leaf.diagnostics())).manifest.platform).toBe(
        process.platform,
      );
      expect(
        await leaf.conversations({
          cursor: { schemaVersion: 1, conversations: {} },
          maxSegments: 0,
        }),
      ).toEqual({ segments: [], skipped: [], waiting: 0 });

      const expected = [
        collectSelfImprovementDiagnosticsCommand,
        collectSelfImprovementConversationsCommand,
      ];
      expect(seen.slice(-2)).toEqual(expected.map((definition) => [definition.name, 2]));
      for (const definition of expected) {
        const response = await requestUrl(new URL("/__orkestrator/invoke", info.url).toString(), {
          method: "POST",
          headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
          body: JSON.stringify(buildInvokeEnvelope(definition, { controllerId }, 2)),
        });
        expect(response.status).toBe(403);
      }
      expect(seen.slice(-2)).toEqual(expected.map((definition) => [definition.name, 2]));
    } finally {
      link.stop();
      if (originalClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = originalClaude;
      if (originalCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodex;
    }
  });
});

describe("AT-05 hello for command nodes", () => {
  test("advertises node attachment and the node's mode", async () => {
    const { info } = await startGateway({ backendHello: async () => identity });
    const response = await requestUrl(new URL(BACKEND_HELLO_PATH, info.url).toString(), {
      headers: { authorization: `Bearer ${info.token}` },
    });
    const hello = parseBackendHello(response.json());
    expect(hello.capabilities[BACKEND_CAPABILITIES.nodeAttachment]).toBe(1);
    expect(hello.nodeMode).toBe("leaf");
  });

  test("an identity without a node mode does not claim the capability", async () => {
    const { nodeMode: _omit, ...older } = identity;
    const { info } = await startGateway({ backendHello: async () => older });
    const response = await requestUrl(new URL(BACKEND_HELLO_PATH, info.url).toString(), {
      headers: { authorization: `Bearer ${info.token}` },
    });
    const hello = parseBackendHello(response.json());
    expect(hello.capabilities[BACKEND_CAPABILITIES.nodeAttachment]).toBeUndefined();
    expect(hello.nodeMode).toBeUndefined();
  });
});

describe("AT-03 attached command nodes' portal origins", () => {
  test("are allowed by CORS; other origins are not", async () => {
    const nodeHooks = hooks(["https://command.example.ts.net"]);
    const { info } = await startGateway({ backendHello: async () => identity, nodeHooks });
    const url = new URL(BACKEND_HELLO_PATH, info.url).toString();
    const allowed = await requestUrl(url, {
      method: "OPTIONS",
      headers: {
        origin: "https://command.example.ts.net",
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
      },
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://command.example.ts.net");

    const refused = await requestUrl(url, {
      method: "OPTIONS",
      headers: { origin: "https://elsewhere.example", "access-control-request-method": "GET" },
    });
    expect(refused.status).toBe(403);
  });
});

describe("AT-04 controller contact", () => {
  test("is recorded only for authenticated requests", async () => {
    const nodeHooks = hooks([]);
    const { info } = await startGateway({ backendHello: async () => identity, nodeHooks });
    const url = new URL(BACKEND_HELLO_PATH, info.url).toString();
    await requestUrl(url, { headers: { [CONTROLLER_HEADER]: "bk_command" } });
    expect(nodeHooks.noteControllerContact).not.toHaveBeenCalled();

    await requestUrl(url, {
      headers: { authorization: `Bearer ${info.token}`, [CONTROLLER_HEADER]: "bk_command" },
    });
    expect(nodeHooks.noteControllerContact).toHaveBeenCalledWith("bk_command");
  });

  test("the hello answers whether the named controller is attached (network-bytes 2015)", async () => {
    const nodeHooks = {
      ...hooks([]),
      controllerAttached: mock((id: string) => id === "bk_command"),
    };
    const { info } = await startGateway({ backendHello: async () => identity, nodeHooks });
    const url = new URL(BACKEND_HELLO_PATH, info.url).toString();
    const hello = async (headers: Record<string, string>) =>
      parseBackendHello(
        (
          await requestUrl(url, { headers: { authorization: `Bearer ${info.token}`, ...headers } })
        ).json(),
      );
    expect((await hello({ [CONTROLLER_HEADER]: "bk_command" })).controllerAttached).toBe(true);
    expect((await hello({ [CONTROLLER_HEADER]: "bk_other" })).controllerAttached).toBe(false);
    // An older command node names nobody on its hello: no answer, and it keeps
    // asking `list_controllers` as before.
    const unnamed = (
      await requestUrl(url, { headers: { authorization: `Bearer ${info.token}` } })
    ).json() as Record<string, unknown>;
    expect("controllerAttached" in unnamed).toBe(false);
    // An older parser rebuilds the hello field by field, so it never sees it;
    // a gateway without the hook (an older leaf) never answers.
    const { info: older } = await startGateway({
      backendHello: async () => identity,
      nodeHooks: hooks([]),
    });
    const olderHello = (
      await requestUrl(new URL(BACKEND_HELLO_PATH, older.url).toString(), {
        headers: { authorization: `Bearer ${older.token}`, [CONTROLLER_HEADER]: "bk_command" },
      })
    ).json() as Record<string, unknown>;
    expect("controllerAttached" in olderHello).toBe(false);
  });
});

test("public relay identity comes from the authenticated node transport, never request JSON or a workspace grant", async () => {
  const grant = "okg_relay.secret";
  const observed: unknown[] = [];
  const { info } = await startGateway({
    backend: {
      invoke: async (_command, args) => {
        observed.push(relayController(args ?? {}));
        return { ok: true };
      },
    },
    backendHello: async () => identity,
    nodeHooks: {
      ...hooks([]),
      authenticateGrant: (token) => (token === grant ? Date.now() + 60_000 : null),
    },
  });
  const url = new URL("/__orkestrator/invoke", info.url).toString();
  for (const [token, controller] of [
    [info.token, undefined],
    [info.token, "bk_command"],
    [grant, "bk_command"],
  ]) {
    const response = await requestUrl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(controller ? { [CONTROLLER_HEADER]: controller } : {}),
      },
      body: JSON.stringify({
        command: "public_action",
        args: {
          controllerId: "bk_forged",
          relayedAuthority: { controllerId: "bk_command", authority: "control-mcp:alice" },
        },
      }),
    });
    expect(response.status).toBe(token === grant ? 403 : 200);
  }
  expect(observed).toEqual([undefined, "bk_command"]);
});

describe("DP-02 client grants at the leaf's gateway", () => {
  function grantHooks(grant: string) {
    return {
      ...hooks([]),
      authenticateGrant: (token: string) => (token === grant ? Date.now() + 60_000 : null),
    };
  }

  test("a grant runs ordinary commands but never administrative ones or other routes", async () => {
    const grant = "okg_abc.secret";
    const invoke = mock(async () => ({ ok: true }));
    const { info } = await startGateway({
      backend: { invoke, commandAccess: registryCommandAccess },
      backendHello: async () => identity,
      nodeHooks: grantHooks(grant),
    });
    const headers = { authorization: `Bearer ${grant}`, "content-type": "application/json" };
    const ordinary = await requestUrl(new URL("/__orkestrator/invoke", info.url).toString(), {
      method: "POST",
      headers,
      body: JSON.stringify({ command: "get_projects", args: {} }),
    });
    expect(ordinary.status).toBe(200);
    for (const command of [
      "create_control_mcp_credential",
      "rotate_control_mcp_credential",
      "revoke_control_mcp_credential",
      "create_client_grant",
      "attach_controller",
      "add_node",
      "preview_command_handover",
      "hand_over_command",
      "accept_command_handover",
      "list_nodes",
      "deliver_node_mail",
      "record_node_environment_origin",
      "read_node_file",
      "begin_node_file_write",
      "check_node_files",
      "read_node_files",
      "write_node_files",
    ]) {
      const refused = await requestUrl(new URL("/__orkestrator/invoke", info.url).toString(), {
        method: "POST",
        headers,
        body: JSON.stringify({
          command,
          args: {
            controllerId: "bk_attached",
            scope: { seedEnvironmentId: ".." },
            path: "gateway-auth.json",
          },
        }),
      });
      expect(refused.status).toBe(403);
    }
    expect(invoke).toHaveBeenCalledTimes(1);
    for (const route of [
      "/__orkestrator/gateway-settings",
      "/__orkestrator/metrics",
      "/__orkestrator/nodes/bk_x/__orkestrator/hello",
    ]) {
      expect((await requestUrl(new URL(route, info.url).toString(), { headers })).status).toBe(403);
    }
    const hello = await requestUrl(new URL(BACKEND_HELLO_PATH, info.url).toString(), { headers });
    expect(hello.status).toBe(200);
    // An unknown grant-looking token is just unauthenticated.
    expect(
      (
        await requestUrl(new URL(BACKEND_HELLO_PATH, info.url).toString(), {
          headers: { authorization: "Bearer okg_other.x" },
        })
      ).status,
    ).toBe(401);
  });
});

describe("DP-03 relay through the command node", () => {
  test("forwards client API traffic with the leaf's credential, never the client's", async () => {
    const seen: Array<{
      url: string;
      authorization?: string;
      controller?: string;
      cookie?: string;
    }> = [];
    const leaf = createServer((request, response) => {
      seen.push({
        url: request.url ?? "",
        authorization: request.headers.authorization,
        controller: request.headers[CONTROLLER_HEADER] as string | undefined,
        cookie: request.headers.cookie,
      });
      response.writeHead(200, { "content-type": "application/json", "set-cookie": "leaf=1" });
      response.end(JSON.stringify({ result: { relayed: true } }));
    });
    await new Promise<void>((resolve) => leaf.listen(0, "127.0.0.1", resolve));
    const port = (leaf.address() as { port: number }).port;
    try {
      const nodeHooks = {
        ...hooks([]),
        relayTarget: (nodeId: string) =>
          nodeId === "bk_leaf"
            ? {
                baseUrl: `http://127.0.0.1:${port}`,
                headers: { authorization: "Bearer leaf-token", [CONTROLLER_HEADER]: "bk_command" },
              }
            : null,
      };
      const { info } = await startGateway({ backendHello: async () => identity, nodeHooks });
      const relayed = await requestUrl(
        new URL("/__orkestrator/nodes/bk_leaf/__orkestrator/invoke", info.url).toString(),
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${info.token}`,
            cookie: "orkestrator_gateway_auth=client",
            "content-type": "application/json",
          },
          body: JSON.stringify({ command: "get_projects", args: {} }),
        },
      );
      expect(relayed.status).toBe(200);
      expect(relayed.json()).toEqual({ result: { relayed: true } });
      expect(relayed.headers["set-cookie"]).toBeUndefined();
      expect(seen[0]).toEqual({
        url: "/__orkestrator/invoke",
        authorization: "Bearer leaf-token",
        controller: "bk_command",
        cookie: undefined,
      });
      // Administrative commands and unknown paths are not relayed.
      const refused = await requestUrl(
        new URL("/__orkestrator/nodes/bk_leaf/__orkestrator/invoke", info.url).toString(),
        {
          method: "POST",
          headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
          body: JSON.stringify({ command: "create_client_grant", args: {} }),
        },
      );
      expect(refused.status).toBe(403);
      for (const command of [
        "create_control_mcp_credential",
        "rotate_control_mcp_credential",
        "revoke_control_mcp_credential",
        "deliver_node_mail",
        "record_node_environment_origin",
        "read_node_file",
        "begin_node_file_write",
        "check_node_files",
        "read_node_files",
        "write_node_files",
      ]) {
        const blocked = await requestUrl(
          new URL("/__orkestrator/nodes/bk_leaf/__orkestrator/invoke", info.url).toString(),
          {
            method: "POST",
            headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
            body: JSON.stringify({
              command,
              args: { controllerId: "bk_command", scope: { seedEnvironmentId: ".." } },
            }),
          },
        );
        expect(blocked.status).toBe(403);
      }
      expect(seen).toHaveLength(1);
      expect(
        (
          await requestUrl(
            new URL(
              "/__orkestrator/nodes/bk_leaf/__orkestrator/gateway-settings",
              info.url,
            ).toString(),
            {
              headers: { authorization: `Bearer ${info.token}` },
            },
          )
        ).status,
      ).toBe(404);
      // An unconnected node answers 503; an unauthenticated caller gets nothing.
      expect(
        (
          await requestUrl(
            new URL("/__orkestrator/nodes/bk_other/__orkestrator/hello", info.url).toString(),
            {
              headers: { authorization: `Bearer ${info.token}` },
            },
          )
        ).status,
      ).toBe(503);
      expect(
        (
          await requestUrl(
            new URL("/__orkestrator/nodes/bk_leaf/__orkestrator/hello", info.url).toString(),
          )
        ).status,
      ).toBe(401);
      expect(seen).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => leaf.close(() => resolve()));
    }
  });

  test("relays /status with the forwarded grant, so a revoked grant answers the leaf's 401", async () => {
    const grant = "okg_relayed.secret";
    const live = new Set([grant]);
    const { info: leaf } = await startGateway({
      backendHello: async () => identity,
      nodeHooks: {
        ...hooks([]),
        authenticateGrant: (token: string) => (live.has(token) ? Date.now() + 60_000 : null),
      },
    });
    const { info } = await startGateway({
      backendHello: async () => identity,
      nodeHooks: {
        ...hooks([]),
        relayTarget: () => ({ baseUrl: leaf.url, headers: { authorization: `Bearer ${grant}` } }),
      },
    });
    const relayed = (path: string, token = info.token) =>
      requestUrl(
        new URL(`/__orkestrator/nodes/bk_leaf/__orkestrator/${path}`, info.url).toString(),
        {
          headers: { authorization: `Bearer ${token}` },
        },
      );

    const accepted = await relayed("status");
    expect(accepted.status).toBe(200);
    // The leaf's verdict and nothing else: no identity, version or profile.
    expect(accepted.json()).toEqual({ ok: true });
    // A cookie session is the command node's own business, never relayed.
    expect((await relayed("session")).status).toBe(404);

    live.delete(grant);
    const revoked = await relayed("status");
    expect(revoked.status).toBe(401);
    expect(revoked.headers["set-cookie"]).toBeUndefined();
    // The client's own command-node credential is checked before anything is relayed.
    expect((await relayed("status", "wrong-token-123456")).status).toBe(401);
  });

  test("relays a compressed leaf answer decoded, compressed again only for the client hop", async () => {
    const payload = JSON.stringify({ result: { text: "x".repeat(64 * 1024) } });
    const leaf = createServer((_request, response) => {
      const encoded = gzipSync(payload);
      // The gateway declares the length of a buffered invoke response.
      response.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": encoded.byteLength,
      });
      response.end(encoded);
    });
    await new Promise<void>((resolve) => leaf.listen(0, "127.0.0.1", resolve));
    const port = (leaf.address() as { port: number }).port;
    try {
      const { info } = await startGateway({
        backendHello: async () => identity,
        nodeHooks: {
          ...hooks([]),
          relayTarget: () => ({ baseUrl: `http://127.0.0.1:${port}`, headers: {} }),
        },
      });
      const relayed = await fetch(
        new URL("/__orkestrator/nodes/bk_leaf/__orkestrator/invoke", info.url),
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${info.token}`,
            "content-type": "application/json",
            "accept-encoding": "gzip",
          },
          body: JSON.stringify({ command: "get_projects", args: {} }),
        },
      );
      // The leaf's own encoding is never repeated over bytes `fetch` decoded;
      // the encoding the client sees is this command node's (plan item 2009).
      expect(relayed.headers.get("content-encoding")).toBe("gzip");
      expect(await relayed.text()).toBe(payload);
    } finally {
      leaf.close();
    }
  });

  test("relays a terminal WebSocket to the leaf's terminal endpoint", async () => {
    const { info: leafInfo } = await startGateway({ backendHello: async () => identity });
    const nodeHooks = {
      ...hooks([]),
      relayTarget: () => ({
        baseUrl: leafInfo.url,
        headers: { authorization: `Bearer ${leafInfo.token}`, [CONTROLLER_HEADER]: "bk_command" },
      }),
    };
    const { gateway, info } = await startGateway({ backendHello: async () => identity, nodeHooks });
    const session = (gateway as unknown as { issueBrowserSession(): string }).issueBrowserSession();
    const { WebSocket } = await import("ws");
    const { TERMINAL_WEBSOCKET_SUBPROTOCOL } =
      await import("@orkestrator/protocol/terminal-websocket");
    const socket = new WebSocket(
      `${info.url.replace(/^http/, "ws")}__orkestrator/nodes/bk_leaf/__orkestrator/terminal`,
      TERMINAL_WEBSOCKET_SUBPROTOCOL,
      {
        headers: {
          cookie: `orkestrator_gateway_auth=${session}`,
          origin: new URL(info.url).origin,
        },
      },
    );
    const firstText = await new Promise<string>((resolve, reject) => {
      socket.once("message", (data) => resolve(data.toString()));
      socket.once("error", reject);
      socket.once("unexpected-response", (_request, response) =>
        reject(new Error(`upgrade refused: ${response.statusCode}`)),
      );
    });
    expect(JSON.parse(firstText)).toMatchObject({ type: "ready" });
    socket.close();
  });

  test("a relayed terminal WebSocket keeps the subprotocol the leaf selects", async () => {
    const { info: leafInfo } = await startGateway({ backendHello: async () => identity });
    const nodeHooks = {
      ...hooks([]),
      relayTarget: () => ({
        baseUrl: leafInfo.url,
        headers: { authorization: `Bearer ${leafInfo.token}`, [CONTROLLER_HEADER]: "bk_command" },
      }),
    };
    const { gateway, info } = await startGateway({ backendHello: async () => identity, nodeHooks });
    const session = (gateway as unknown as { issueBrowserSession(): string }).issueBrowserSession();
    const { WebSocket } = await import("ws");
    const { TERMINAL_WEBSOCKET_SUBPROTOCOL } =
      await import("@orkestrator/protocol/terminal-websocket");
    const socket = new WebSocket(
      `${info.url.replace(/^http/, "ws")}__orkestrator/nodes/bk_leaf/__orkestrator/terminal`,
      [TERMINAL_WEBSOCKET_SUBPROTOCOL],
      {
        headers: {
          cookie: `orkestrator_gateway_auth=${session}`,
          origin: new URL(info.url).origin,
        },
      },
    );
    const firstText = await new Promise<string>((resolve, reject) => {
      socket.once("message", (data) => resolve(data.toString()));
      socket.once("error", reject);
      socket.once("unexpected-response", (_request, response) =>
        reject(new Error(`upgrade refused: ${response.statusCode}`)),
      );
    });
    expect(JSON.parse(firstText)).toMatchObject({ type: "ready" });
    expect(socket.protocol).toBe(TERMINAL_WEBSOCKET_SUBPROTOCOL);
    socket.close();
  });
});
