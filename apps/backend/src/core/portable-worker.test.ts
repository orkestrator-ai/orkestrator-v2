import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  NodeImportEntry,
  NodeRecord,
  NodeRegistry,
} from "@orkestrator/protocol/command-nodes";
import type { BackendId, RouteId } from "@orkestrator/protocol/federation";
import {
  TestNodeNetwork,
  stopTestNodeNetworks,
  type TestNode,
} from "./nodes/node-network-test-support.js";
import {
  assertPortableDispatch,
  consumePairCode,
  exchangePairCode,
  PAIR_PATH,
  PORTABLE_REFUSED_COMMANDS,
  PortableWorkerPolicyError,
} from "./portable-worker.js";

afterEach(stopTestNodeNetworks);
const code = "orkpair_" + "p".repeat(43);
const token = "orkworker_" + "w".repeat(43);
const route = {
  id: "primary" as RouteId,
  kind: "https" as const,
  enabled: true,
  origin: "https://node.example.ts.net",
};

test("expired, malformed and replayed pairing codes fail closed", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ork-pair-"));
  try {
    const seed = (expires: number) =>
      writeFileSync(
        path.join(dir, "pair"),
        JSON.stringify({ digest: createHash("sha256").update(code).digest("hex"), expires }),
      );
    seed(Date.now() - 1);
    expect(consumePairCode(code, dir)).toBe(false);
    seed(Date.now() + 60_000);
    expect(consumePairCode(null, dir)).toBe(false);
    expect(consumePairCode("orkpair_" + "x".repeat(43), dir)).toBe(false);
    expect(consumePairCode(code, dir)).toBe(true);
    expect(consumePairCode(code, dir)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pairing never sends the secret off tailnet or accepts a normal node token", async () => {
  let calls = 0;
  const send = (async () => {
    calls++;
    return new Response(null, {
      status: 204,
      headers: { "x-orkestrator-worker": "normal-node-token" },
    });
  }) as unknown as typeof fetch;
  for (const origin of [
    "http://node.example.ts.net",
    "https://node.example.ts.net.invalid",
    "https://example.com",
    "https://node.example.ts.net:8443",
  ])
    await expect(exchangePairCode(code, [{ ...route, origin }], send)).rejects.toThrow("Tailscale");
  await expect(exchangePairCode(code, [route, route], send)).rejects.toThrow("one enabled");
  expect(calls).toBe(0);
  await expect(exchangePairCode(code, [route], send)).rejects.toThrow("pairing failed");
  expect(calls).toBe(1);
});

test("pair, attach, re-pair the same installation and refuse command handover on both ends", async () => {
  const net = new TestNodeNetwork();
  const leaf = await net.add("worker", { extra: { portable: true } });
  await expect(leaf.service.importDesktopConnections([])).rejects.toThrow("portable worker");
  leaf.origin = route.origin;
  leaf.token = token;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname !== PAIR_PATH) return net.fetch(input, init);
    expect(init?.redirect).toBe("error");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + code);
    return new Response(null, { status: 204, headers: { "x-orkestrator-worker": leaf.token } });
  }) as typeof fetch;
  const controller = await net.add("controller", { forceRegistration: true, extra: { fetchImpl } });
  const { nodeId } = await controller.service.addNode({ routes: [route], token: code });
  expect((await controller.storage.getNodeRegistry()).nodes[0]?.credential?.token).toBe(token);
  expect((await leaf.service.status()).mode).toBe("leaf");
  await expect(
    controller.service.handOverCommand({ nodeId, includeSelf: true, entries: [] }),
  ).rejects.toThrow("portable worker");
  await expect(leaf.service.acceptHandover("bk_controller", [])).rejects.toThrow("portable worker");
  await expect(leaf.service.setRegistrationEnabled(true)).rejects.toThrow("portable worker");
  await expect(controller.service.updateNode({ nodeId, token: "not-a-worker" })).rejects.toThrow(
    "worker-pair",
  );
  await expect(
    controller.service.updateNode({
      nodeId,
      routes: [{ ...route, origin: "https://other.example.ts.net" }],
    }),
  ).rejects.toThrow("fresh code");
  const link = controller.service.link(nodeId)!;
  await expect(link.invoke("set_anthropic_api_key", { apiKey: "fixture" })).rejects.toThrow(
    "cannot receive",
  );
  expect(leaf.received.some((call) => call.command === "set_anthropic_api_key")).toBe(false);
  leaf.token = "orkworker_" + "z".repeat(43);
  await controller.service.updateNode({ nodeId, token: code });
  expect((await controller.storage.getNodeRegistry()).nodes[0]?.credential?.token).toBe(leaf.token);
});

test("the controller refuses credential copies before serialization but admits temporary development grants and upgrades", () => {
  for (const name of [
    "set_cursor_api_key",
    "set_anthropic_api_key",
    "set_opencode_provider_api_key",
    "set_opencode_zen_api_key",
    "set_github_token",
    "set_command_node_enabled",
    "connect_linear",
    "add_node",
    "update_node",
    "create_credential_connection",
    "replace_credential_connection_value",
    "accept_command_handover",
  ])
    expect(() => assertPortableDispatch(name, {})).toThrow();
  for (const source of [
    { kind: "connection" },
    { kind: "value", value: "dev", saveAs: { name: "save" } },
    { kind: "value", value: "sk-test" },
  ])
    expect(() => assertPortableDispatch("approve_credential_request", { source })).toThrow();
  assertPortableDispatch("approve_credential_request", {
    source: { kind: "value", value: "temporary-development-token" },
  });
  assertPortableDispatch("request_host_update", { drain: "when-idle" });
});

// Argument names that carry a key, token or password. Every command whose
// arguments use one is either refused on a portable worker or exempted here
// with the reason it hands the worker no lasting secret.
const SECRET_ARGUMENT = /(^key$|apikey|token|secret|password|passphrase|privatekey|credential)/i;
const SECRET_NAME_EXEMPTIONS: Record<string, string> = {
  changes_apply_restore: "actionToken is a one-time confirmation of a shown change",
  design_cancel: "token names a design operation",
  design_execute: "token names a design operation",
  design_operation_status: "token names a design operation",
  docker_cleanup_execute: "selectionToken confirms a cleanup selection",
  fingerprint_project_files: "internal; key is an idempotency key, never routed to a worker",
  launch_controller_terminal: "internal; key is an idempotency key, never routed to a worker",
  open_controller_browser: "internal; key is an idempotency key, never routed to a worker",
  run_controller_worker_command: "internal; key is an idempotency key, never routed to a worker",
  push_set_subscriptions: "key names a push subscription",
  revoke_control_mcp_credential: "credentialId names a credential; no value is sent",
  rotate_control_mcp_credential: "credentialId names a credential; no value is sent",
  start_project_removal: "token confirms a removal the user reviewed",
  switch_project_git_branch: "confirmationToken confirms a branch switch",
  update_backend_profile: "colorToken is a colour name",
  web_annotation_component_groups: "key names an annotation group",
  web_annotation_request_prepare: "key names an annotation request",
};

function argumentNames(node: unknown, definitions: Record<string, unknown>, out: Set<string>) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) argumentNames(item, definitions, out);
    return;
  }
  const schema = node as Record<string, unknown>;
  for (const [name, value] of Object.entries((schema.properties as object) ?? {})) {
    out.add(name);
    argumentNames(value, definitions, out);
  }
  for (const key of ["items", "anyOf", "oneOf", "allOf", "additionalProperties"])
    argumentNames(schema[key], definitions, out);
  if (typeof schema.$ref === "string") {
    const name = schema.$ref.split("/").pop()!;
    const target = definitions[name];
    if (target && !out.has(`$ref:${name}`)) {
      out.add(`$ref:${name}`);
      argumentNames(target, definitions, out);
    }
  }
}

test("every secret-bearing command is refused on a portable worker or exempted with a reason", () => {
  const contracts = path.resolve(import.meta.dir, "../../../../packages/protocol/contracts");
  const manifest = JSON.parse(readFileSync(path.join(contracts, "manifest.json"), "utf8")) as {
    commands: Record<string, { read: boolean; argsDigest: string }>;
  };
  const unclassified: string[] = [];
  for (const [command, entry] of Object.entries(manifest.commands)) {
    if (entry.read) continue;
    const file = path.join(contracts, "schemas", `${entry.argsDigest.slice(7, 23)}.json`);
    const { document } = JSON.parse(readFileSync(file, "utf8")) as {
      document: { schema: unknown; definitions?: Record<string, unknown> };
    };
    const names = new Set<string>();
    argumentNames(document.schema, document.definitions ?? {}, names);
    if (![...names].some((name) => SECRET_ARGUMENT.test(name))) continue;
    if (PORTABLE_REFUSED_COMMANDS.has(command) || SECRET_NAME_EXEMPTIONS[command]) continue;
    unclassified.push(command);
  }
  expect(unclassified).toEqual([]);
  // Neither list may name a command the contract no longer has.
  for (const command of [...PORTABLE_REFUSED_COMMANDS, ...Object.keys(SECRET_NAME_EXEMPTIONS)])
    expect({ command, known: command in manifest.commands }).toEqual({ command, known: true });
  for (const command of PORTABLE_REFUSED_COMMANDS)
    expect(() => assertPortableDispatch(command, {})).toThrow("Portable workers cannot receive");
});

test("connect_linear and other setters never reach a paired worker over its link", async () => {
  const net = new TestNodeNetwork();
  const leaf = await net.add("worker", { extra: { portable: true } });
  leaf.origin = route.origin;
  leaf.token = token;
  const controller = await net.add("controller", {
    forceRegistration: true,
    extra: { fetchImpl: pairingFetch(net, () => leaf.token) },
  });
  const { nodeId } = await controller.service.addNode({ routes: [route], token: code });
  const link = controller.service.link(nodeId)!;
  for (const [command, args] of [
    ["connect_linear", { apiKey: "lin_api_fixture" }],
    ["set_github_token", { token: "fixture" }],
    ["set_opencode_zen_api_key", { apiKey: "fixture" }],
    ["set_command_node_enabled", { enabled: true }],
  ] as const)
    await expect(link.invoke(command, args)).rejects.toThrow("cannot receive");
  expect(leaf.received.map((call) => call.command)).not.toContain("connect_linear");
  expect(leaf.received.some((call) => PORTABLE_REFUSED_COMMANDS.has(call.command))).toBe(false);
  // The relay sees the flag through the link's transport, and the view marks the worker.
  expect(link.transport()?.portableWorker).toBe(true);
  expect((await controller.service.getNode(nodeId)).portableWorker).toBe(true);
});

test("a replaced pairing code stays redeemable exactly once", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ork-pair-"));
  const publish = (value: string) => {
    const pending = path.join(dir, "pending");
    writeFileSync(
      pending,
      JSON.stringify({
        digest: createHash("sha256").update(value).digest("hex"),
        expires: Date.now() + 60_000,
      }),
    );
    renameSync(pending, path.join(dir, "pair"));
  };
  const newer = "orkpair_" + "n".repeat(43);
  try {
    publish(code);
    // worker-pair replaces the file between the check and the claim.
    expect(consumePairCode(code, dir, { afterCheck: () => publish(newer) })).toBe(false);
    expect(consumePairCode(newer, dir)).toBe(true);
    expect(consumePairCode(newer, dir)).toBe(false);
    // A wrong code leaves a valid pending code alone.
    publish(code);
    expect(consumePairCode(newer, dir)).toBe(false);
    expect(consumePairCode(code, dir)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requests this node refuses locally do not consume the pairing code", async () => {
  const net = new TestNodeNetwork();
  const leaf = await net.add("worker", { extra: { portable: true } });
  leaf.origin = route.origin;
  leaf.token = token;
  let exchanges = 0;
  const controller = await net.add("controller", {
    forceRegistration: true,
    extra: {
      fetchImpl: pairingFetch(net, () => {
        exchanges++;
        return leaf.token;
      }),
    },
  });
  await expect(
    controller.service.addNode({ routes: [route], token: code, displayName: "" }),
  ).rejects.toThrow();
  await expect(
    controller.service.addNode({
      routes: [{ ...route, origin: "https://example.com" }],
      token: code,
    }),
  ).rejects.toThrow("Tailscale");
  expect(exchanges).toBe(0);
  const { nodeId } = await controller.service.addNode({ routes: [route], token: code });
  expect(exchanges).toBe(1);
  await expect(
    controller.service.updateNode({ nodeId, token: code, enabled: "yes" }),
  ).rejects.toThrow("enabled");
  await expect(
    controller.service.updateNode({ nodeId: "bk_unknown", token: code }),
  ).rejects.toThrow("not registered");
  expect(exchanges).toBe(1);
});

test("over capacity, a registration is refused before the code is redeemed", async () => {
  const net = new TestNodeNetwork();
  let exchanges = 0;
  const controller = await net.add("controller", {
    forceRegistration: true,
    extra: {
      fetchImpl: pairingFetch(net, () => {
        exchanges++;
        return token;
      }),
    },
  });
  controller.storage.registry.nodes = Array.from({ length: 64 }, (_, index) =>
    nodeRecord(`bk_full${index}`, "https://full.example.ts.net", null),
  );
  await controller.service.stop();
  await controller.service.start();
  await expect(controller.service.addNode({ routes: [route], token: code })).rejects.toThrow(
    "Too many nodes",
  );
  expect(exchanges).toBe(0);
});

test("a code redeemed for an edit must belong to the same installation", async () => {
  const net = new TestNodeNetwork();
  const leaf = await net.add("worker", { extra: { portable: true } });
  leaf.origin = route.origin;
  leaf.token = token;
  const controller = await net.add("controller", {
    forceRegistration: true,
    extra: { fetchImpl: pairingFetch(net, () => leaf.token) },
  });
  const { nodeId } = await controller.service.addNode({ routes: [route], token: code });
  leaf.impersonate = "bk_someone-else";
  leaf.token = "orkworker_" + "q".repeat(43);
  await expect(controller.service.updateNode({ nodeId, token: code })).rejects.toThrow(
    "different worker",
  );
  expect((await controller.storage.getNodeRegistry()).nodes[0]?.credential?.token).toBe(token);
});

describe("a portable worker whose volume already reaches other machines", () => {
  for (const [label, seed] of [
    [
      "registered machines",
      (registry: NodeRegistry, target: string) => {
        registry.nodes = [nodeRecord("bk_target", target, "token-target-secret")];
      },
    ],
    [
      "a pending detach",
      (registry: NodeRegistry, target: string) => {
        registry.tombstones = [
          {
            nodeId: "bk_target" as BackendId,
            routes: [{ ...route, origin: target }],
            routeOrder: [route.id],
            credential: { token: "token-target-secret" },
            forgottenAt: "2026-12-01T00:00:00.000Z",
          } as NodeRegistry["tombstones"][number],
        ];
      },
    ],
    [
      "a pending handover",
      (registry: NodeRegistry) => {
        registry.pendingHandover = {} as NonNullable<NodeRegistry["pendingHandover"]>;
      },
    ],
  ] as const) {
    test(`refuses to start with ${label} and contacts nobody`, async () => {
      const net = new TestNodeNetwork();
      const target = await net.add("target");
      const worker = await net.add("worker", { extra: { portable: true } });
      await worker.service.stop();
      seed(worker.storage.registry, target.origin);
      const before = target.requests.length;
      await expect(worker.service.assertPortableVolume()).rejects.toThrow(
        PortableWorkerPolicyError,
      );
      await expect(worker.service.start()).rejects.toThrow("dedicated data volume");
      // A second attempt checks again rather than counting as started.
      await expect(worker.service.start()).rejects.toThrow("dedicated data volume");
      // The refusal comes before any link or detach retry exists: firing every
      // pending timer still reaches nobody.
      net.timers.runAll();
      expect(target.requests.length).toBe(before);
      expect(worker.service.link("bk_target" as BackendId)).toBeNull();
    });
  }
});

describe("imports and handovers never carry a pairing code or misroute a worker bearer", () => {
  const entry = (overrides: Partial<NodeImportEntry> = {}): NodeImportEntry => ({
    importedFrom: "handover:bk_worker",
    fallbackName: "worker",
    routes: [route],
    routeOrder: [route.id],
    token,
    enabled: true,
    verifiedNodeId: "bk_worker" as BackendId,
    ...overrides,
  });

  test("a desktop import with a pairing code is refused before anything is saved", async () => {
    const net = new TestNodeNetwork();
    const controller = await net.add("controller", { forceRegistration: true });
    const writes = controller.storage.writes.registry;
    await expect(
      controller.service.importDesktopConnections([
        entry({ token: code, importedFrom: "desktop:1", verifiedNodeId: undefined }),
      ]),
    ).rejects.toThrow("pairing code");
    await expect(
      controller.service.importDesktopConnections([
        entry({
          importedFrom: "desktop:2",
          routes: [{ ...route, origin: "https://plain.example.com" }],
        }),
      ]),
    ).rejects.toThrow("Tailscale");
    expect(controller.storage.writes.registry).toBe(writes);
  });

  test("an incoming handover with a pairing code is refused before anything is saved", async () => {
    const net = new TestNodeNetwork();
    const target = await net.add("target", { forceRegistration: true });
    await attachedTo(target, "bk_source");
    const writes = target.storage.writes.registry;
    await expect(
      target.service.acceptHandover("bk_source", [entry({ token: code })]),
    ).rejects.toThrow("pairing code");
    expect(target.storage.writes.registry).toBe(writes);
  });

  test("a transferred worker bearer attaches only to a saved record on the paired origin", async () => {
    const net = new TestNodeNetwork();
    const target = await net.add("target", { forceRegistration: true });
    const stale = "https://stale.example.ts.net";
    target.storage.registry.nodes = [
      nodeRecord("bk_worker", stale, null),
      nodeRecord("bk_other", route.origin, null),
    ];
    await attachedTo(target, "bk_source");
    await target.service
      .acceptHandover("bk_source", [
        entry(),
        entry({ importedFrom: "handover:bk_other", verifiedNodeId: "bk_other" as BackendId }),
      ])
      .catch(() => undefined);
    const nodes = (await target.storage.getNodeRegistry()).nodes;
    expect(nodes.find((node) => node.nodeId === "bk_worker")?.credential).toBeNull();
    expect(nodes.find((node) => node.nodeId === "bk_other")?.credential?.token).toBe(token);
  });
});

/** Restart `node` attached to `controllerId`, as a handover target is. */
async function attachedTo(node: TestNode, controllerId: string): Promise<void> {
  await node.service.stop();
  node.storage.attachments.controllers = [
    {
      controllerId: controllerId as BackendId,
      displayName: controllerId,
      portalOrigins: [],
      attachedAt: "2026-12-01T00:00:00.000Z",
      lastContactAt: "2026-12-01T00:00:00.000Z",
    },
  ];
  await node.service.start();
}

function nodeRecord(nodeId: string, origin: string, credential: string | null): NodeRecord {
  return {
    nodeId: nodeId as BackendId,
    enabled: true,
    routes: [{ ...route, origin }],
    routeOrder: [route.id],
    credential: credential ? { token: credential } : null,
    fallbackName: nodeId,
    attachment: { status: "pending" },
    addedAt: "2026-12-01T00:00:00.000Z",
    source: "portal",
  };
}

/** The test network, plus a worker's pairing endpoint that answers `session()`. */
function pairingFetch(net: TestNodeNetwork, session: () => string): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname !== PAIR_PATH) return net.fetch(input, init);
    return new Response(null, { status: 204, headers: { "x-orkestrator-worker": session() } });
  }) as typeof fetch;
}
