import { afterEach, describe, expect, test } from "bun:test";
import { createCredentialHarness } from "./credentials/service-test-support.js";
import { createCommandRegistry } from "./commands/registry.js";
import type { CommandContext } from "./commands/context.js";
import { readStoredNodeRegistry } from "./nodes/node-store-format.js";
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
  WORKER_GITHUB_PATH,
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
  leaf.token = "orkworker_" + "z".repeat(43);
  await controller.service.updateNode({ nodeId, token: code });
  expect((await controller.storage.getNodeRegistry()).nodes[0]?.credential?.token).toBe(leaf.token);
});

// Classify credential-bearing writes explicitly, including opaque approval
// sources and connection values whose field names alone don't identify them.
const SECRET_ARGUMENT = /(^key$|apikey|token|secret|password|passphrase|privatekey|credential)/i;
const SECRET_NAME_EXEMPTIONS: Record<string, string> = {
  start_host_provider_login: "Pi provider key sent to the machine’s credential store",
  set_cursor_api_key: "leaf-owned Cursor key",
  set_anthropic_api_key: "leaf-owned Anthropic key",
  set_opencode_provider_api_key: "leaf-owned provider login",
  set_opencode_zen_api_key: "leaf-owned Zen key",
  connect_linear: "leaf-owned Linear connection",
  create_credential_connection: "leaf vault, admin only",
  replace_credential_connection_value: "leaf vault, admin only",
  approve_credential_request: "leaf grant policy and human approval",
  changes_apply_restore: "actionToken is a one-time confirmation of a shown change",
  design_cancel: "token names a design operation",
  design_execute: "token names a design operation",
  design_operation_status: "token names a design operation",
  delegate_home_project_work:
    "internal; key is a project directory key, command node only, never routed to a worker",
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
  // Only the private paired protocol may provision GitHub access after opt-in.
  expect(PORTABLE_REFUSED_COMMANDS.has("set_worker_github_access")).toBe(true);
  expect(manifest.commands.set_worker_github_access?.read).toBe(false);
  // A worker never signs itself in to GitHub: access comes from a trusting command node.
  expect(() => assertPortableDispatch("start_github_cli_login")).toThrow(
    "administrative credentials",
  );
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
    expect(() => assertPortableDispatch(command)).toThrow("Portable workers cannot receive");
});

test("paired writes persist on the worker and return metadata only, GitHub and topology stay restricted", async () => {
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
  const h = await createCredentialHarness();
  const original = globalThis.fetch;
  const drain = { requestDrain() {} };
  const context = {
    storage: h.storage,
    credentials: h.service,
    runtime: {
      linearMergedLabels: drain,
      linearCompletionComments: drain,
      // A Cursor credential write marks local Cursor bridges for replacement.
      localServers: { markLoginStale() {} },
    },
  } as unknown as CommandContext;
  const registry = createCommandRegistry();
  const secret = "fixture-provider-secret";
  const linear = "lin_api_fixture";
  try {
    globalThis.fetch = (async () =>
      Response.json({
        data: { viewer: { id: "viewer", name: "Worker", email: "worker@example.test" } },
      })) as unknown as typeof fetch;
    const send = async (command: string, args: Record<string, unknown>) => {
      leaf.commands.set(command, (input) => registry.get(command)!(input, context));
      const result = await link.invoke(command, args);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(linear);
      return result;
    };
    for (const [command, field] of [
      ["set_anthropic_api_key", "anthropicApiKey"],
      ["set_opencode_zen_api_key", "openCodeZenApiKey"],
      ["set_cursor_api_key", "cursorApiKey"],
    ] as const) {
      await send(command, { apiKey: secret });
      expect((await h.storage.loadConfig()).global[field]).toBe(secret);
      await send(command, { apiKey: null });
      expect((await h.storage.loadConfig()).global[field]).toBeUndefined();
    }
    await send("connect_linear", { apiKey: linear });
    expect((await h.storage.kanban.getLinearAuth())?.apiKey).toBe(linear);
    await send("disconnect_linear", {});
    expect((await h.storage.kanban.getLinearAuth())?.apiKey).toBeFalsy();
    await send("create_credential_connection", { name: "Worker", value: secret });
    const [connection] = h.service.overview().connections;
    expect(h.vault.size()).toBe(1);
    await send("replace_credential_connection_value", {
      id: connection!.id,
      revision: connection!.revision,
      value: secret + "2",
    });
    const [updated] = h.service.overview().connections;
    await send("delete_credential_connection", { id: updated!.id, revision: updated!.revision });
    expect(h.service.overview().connections).toHaveLength(0);
  } finally {
    globalThis.fetch = original;
    await h.close();
  }
  for (const command of PORTABLE_REFUSED_COMMANDS)
    await expect(link.invoke(command, {})).rejects.toThrow("cannot receive");
  expect(leaf.received.some((call) => PORTABLE_REFUSED_COMMANDS.has(call.command))).toBe(false);
  // The relay sees the flag through the link's transport, and the view marks the worker.
  expect(link.transport()?.portableWorker).toBe(true);
  expect((await controller.service.getNode(nodeId)).portableWorker).toBe(true);
});

test("trust is per installation, refreshes the selected credential and revokes on reconnect", async () => {
  const net = new TestNodeNetwork();
  const leaf = await net.add("worker", { extra: { portable: true } });
  leaf.origin = route.origin;
  leaf.token = token;
  const paired = pairingFetch(net, () => leaf.token);
  let current: string | undefined = "gho_fixture";
  const sent: Record<string, unknown>[] = [];
  // The worker's copy: a fresh pairing clears it, as the real gateway does.
  let present = false;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname === PAIR_PATH) present = false;
    if (url.pathname !== WORKER_GITHUB_PATH) return paired(input, init);
    expect(url.origin).toBe(route.origin);
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    if (body.token) present = true;
    if (body.trusted === false) present = false;
    return new Response(null, {
      status: 204,
      headers: {
        "x-orkestrator-github": crypto.randomUUID(),
        "x-orkestrator-github-state": present ? "present" : "absent",
      },
    });
  }) as typeof fetch;
  const controller = await net.add("controller", {
    forceRegistration: true,
    extra: { fetchImpl, resolveGitHub: async () => current },
  });
  const { nodeId } = await controller.service.addNode({ routes: [route], token: code });
  const link = controller.service.link(nodeId)!;
  await link.github.sync();
  expect(sent).toEqual([]);
  const set = (args: Record<string, unknown>) =>
    controller.service.setWorkerGitHubAccess({ nodeId, ...args });
  const view = await set({ trusted: true, source: "command", containers: false });
  expect(view.workerGitHubSync).toBe("synced");
  expect(sent).toHaveLength(2);
  expect(sent[0]).toEqual({ installationId: nodeId, generation: "generation-1", trusted: true });
  expect(sent[1]).toMatchObject({ token: current, containers: false });
  expect(JSON.stringify(view)).not.toContain(current);
  current = "gho_changed";
  controller.service.syncSettingsToLeaves();
  await link.github.sync();
  expect(sent.at(-1)?.token).toBe(current);
  current = undefined;
  await link.github.sync();
  expect(sent.at(-1)).toMatchObject({ trusted: false });
  expect((await controller.service.getNode(nodeId)).workerGitHubSync).toBe("unavailable");
  await expect(
    set({ trusted: true, source: "dedicated", containers: true, token: "sk-fake" }),
  ).rejects.toThrow("GitHub");
  const dedicated = await set({
    trusted: true,
    source: "dedicated",
    containers: true,
    token: "ghp_dedicated",
  });
  expect(JSON.stringify(dedicated)).not.toContain("ghp_dedicated");
  expect(sent.at(-1)).toMatchObject({ token: "ghp_dedicated", containers: true });
  const restored = readStoredNodeRegistry(controller.storage.registry, true).registry;
  expect(restored.nodes[0]?.workerGitHub?.source).toBe("dedicated");
  const wrongSession = {
    ...restored,
    nodes: restored.nodes.map((node) => ({ ...node, credential: null })),
  };
  expect(
    readStoredNodeRegistry(wrongSession, true).registry.nodes[0]?.workerGitHub,
  ).toBeUndefined();
  const beforePair = sent.length;
  await controller.service.updateNode({ nodeId, token: code });
  await link.github.sync();
  // The new pairing cleared the worker's copy: the reconnect sends it once
  // more (begin and transfer), and the next heartbeat only checks it.
  expect(sent.slice(beforePair).map((body) => body.token ?? body.trusted)).toEqual([
    true,
    "ghp_dedicated",
    true,
  ]);
  for (const command of PORTABLE_REFUSED_COMMANDS)
    await expect(link.invoke(command, { token: "ghp_forged" })).rejects.toThrow("cannot receive");
  await controller.service.updateNode({ nodeId, enabled: false });
  expect((await set({ trusted: false })).workerGitHubSync).toBe("pending");
  expect(JSON.stringify(controller.storage.registry)).not.toContain("ghp_dedicated");
  await controller.service.updateNode({ nodeId, enabled: true });
  await controller.service.reconnectNode(nodeId);
  await link.github.sync();
  expect(sent.at(-1)).toEqual({
    installationId: nodeId,
    generation: "generation-1",
    trusted: false,
  });
  expect((await controller.service.getNode(nodeId)).workerGitHub).toBeUndefined();
  expect(controller.storage.registry.nodes[0]?.workerGitHub).toBeUndefined();
  const afterRemoval = sent.length;
  await controller.service.reconnectNode(nodeId);
  await link.github.sync();
  expect(sent).toHaveLength(afterRemoval);
});

test("a failed credential lookup keeps the worker's copy instead of revoking it", async () => {
  const net = new TestNodeNetwork();
  const leaf = await net.add("worker", { extra: { portable: true } });
  leaf.origin = route.origin;
  leaf.token = token;
  const paired = pairingFetch(net, () => leaf.token);
  let lookup: () => Promise<string | undefined> = async () => "gho_fixture";
  let present = false;
  const sent: Record<string, unknown>[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname !== WORKER_GITHUB_PATH) return paired(input, init);
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    if (body.token) present = true;
    if (body.trusted === false) present = false;
    return new Response(null, {
      status: 204,
      headers: {
        "x-orkestrator-github": crypto.randomUUID(),
        "x-orkestrator-github-state": present ? "present" : "absent",
      },
    });
  }) as typeof fetch;
  const controller = await net.add("controller", {
    forceRegistration: true,
    extra: { fetchImpl, resolveGitHub: () => lookup() },
  });
  const { nodeId } = await controller.service.addNode({ routes: [route], token: code });
  const link = controller.service.link(nodeId)!;
  await controller.service.setWorkerGitHubAccess({
    nodeId,
    trusted: true,
    source: "command",
    containers: true,
  });
  expect(link.github.state).toBe("synced");
  // A heartbeat that finds the credential still present only checks it.
  const checked = sent.length;
  await link.github.sync();
  expect(sent.slice(checked)).toEqual([
    { installationId: nodeId, generation: "generation-1", trusted: true },
  ]);
  // gh timing out or failing is not "signed out": nothing is sent.
  lookup = async () => {
    throw new Error("Could not read the GitHub credential.");
  };
  const before = sent.length;
  await link.github.sync();
  expect(sent).toHaveLength(before);
  expect(present).toBe(true);
  expect(link.github.state).toBe("failed");
  lookup = async () => "gho_fixture";
  await link.github.sync();
  expect(link.github.state).toBe("synced");
  expect(sent.some((body) => body.trusted === false)).toBe(false);
});

test("a stored GitHub policy that no longer reads fails closed as a pending removal", () => {
  const record = {
    nodeId: "bk_worker",
    routes: [route],
    routeOrder: [route.id],
    credential: { token },
    fallbackName: "worker",
    enabled: true,
    source: "portal",
  };
  const read = (workerGitHub: unknown) =>
    readStoredNodeRegistry({ version: 1, nodes: [{ ...record, workerGitHub }] }, true).registry
      .nodes[0]?.workerGitHub;
  expect(read(undefined)).toBeUndefined();
  expect(read(null)).toBeNull();
  expect(read({ source: "command", containers: false })).toEqual({
    source: "command",
    containers: false,
  });
  for (const corrupt of [
    { source: "device", containers: true },
    { source: "dedicated", containers: true, token: "sk-not-github" },
    { source: "command" },
    "trusted",
  ])
    expect(read(corrupt)).toBeNull();
});

test("detaching a controller clears only the GitHub login it transferred, and retries a failed clear", async () => {
  let owner: string | undefined;
  let fail = false;
  const clearWorkerGitHub = async (onlyIf: (owner: string | undefined) => boolean) => {
    if (fail) {
      fail = false;
      throw new Error("Disk failure");
    }
    if (onlyIf(owner)) owner = undefined;
  };
  const net = new TestNodeNetwork();
  const leaf = await net.add("worker", { extra: { portable: true, clearWorkerGitHub } });
  await leaf.service.start();
  for (const controllerId of ["bk_first", "bk_second"])
    await leaf.service.attachController({
      controllerId,
      displayName: controllerId,
      portalOrigins: [],
    });
  owner = "bk_first";
  // Another controller never provisioned it.
  expect(await leaf.service.detachController("bk_second")).toEqual({ detached: true });
  expect(owner).toBe("bk_first");
  // The owner's detach removes the attachment, then the clear fails: the
  // detach rejects so its sender keeps the tombstone and asks again.
  fail = true;
  await expect(leaf.service.detachController("bk_first")).rejects.toThrow("Disk failure");
  expect(owner).toBe("bk_first");
  expect(leaf.service.listControllers()).toEqual([]);
  expect(await leaf.service.detachController("bk_first")).toEqual({ detached: false });
  expect(owner).toBeUndefined();

  // A cleanup interrupted before any retry is finished at the next start.
  owner = "bk_gone";
  const restarted = await net.add("restarted", { extra: { portable: true, clearWorkerGitHub } });
  await restarted.service.start();
  for (let i = 0; i < 100 && owner !== undefined; i++) await Bun.sleep(5);
  expect(owner).toBeUndefined();
});

test("revoking while the worker prepares a grant prevents the credential from leaving", async () => {
  const net = new TestNodeNetwork();
  const leaf = await net.add("worker", { extra: { portable: true } });
  leaf.origin = route.origin;
  leaf.token = token;
  const paired = pairingFetch(net, () => leaf.token);
  const requested = Promise.withResolvers<void>();
  const grant = Promise.withResolvers<Response>();
  const sent: Record<string, unknown>[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname !== WORKER_GITHUB_PATH) return paired(input, init);
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    if (body.trusted === true) {
      requested.resolve();
      return grant.promise;
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const controller = await net.add("controller", { forceRegistration: true, extra: { fetchImpl } });
  const { nodeId } = await controller.service.addNode({ routes: [route], token: code });
  const enable = controller.service.setWorkerGitHubAccess({
    nodeId,
    trusted: true,
    source: "dedicated",
    containers: true,
    token: "ghp_never_sent",
  });
  await requested.promise;
  const revoked = Promise.withResolvers<void>();
  const unsubscribe = controller.service.subscribe(() => {
    if (controller.storage.registry.nodes[0]?.workerGitHub === null) revoked.resolve();
  });
  const revoke = controller.service.setWorkerGitHubAccess({ nodeId, trusted: false });
  await revoked.promise;
  unsubscribe();
  grant.resolve(
    new Response(null, {
      status: 204,
      headers: { "x-orkestrator-github": crypto.randomUUID() },
    }),
  );
  await Promise.all([enable, revoke]);
  expect(sent.map((body) => body.trusted)).toEqual([true, false]);
  expect(JSON.stringify(sent)).not.toContain("ghp_never_sent");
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
