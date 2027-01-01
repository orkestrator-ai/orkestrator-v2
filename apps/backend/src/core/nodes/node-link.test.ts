import { afterEach, expect, test } from "bun:test";
import { BACKEND_CAPABILITIES, BACKEND_HELLO_PATH } from "@orkestrator/protocol/backend-profile";
import type { NodeRecord } from "@orkestrator/protocol/command-nodes";
import {
  UnsupportedVersionError,
  incompatibility,
  toWire,
  unsupportedVersion,
} from "@orkestrator/protocol/contract/errors";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { defineCommand } from "@orkestrator/protocol/contract/command";
import { defineDomain } from "@orkestrator/protocol/contract/domain";
import * as Schema from "effect/Schema";
import { remoteShellExchangeCommand } from "@orkestrator/protocol/contract/domains/nodes";
import { nodeMailClient } from "@orkestrator/protocol/contract/domains/node-mail";
import { LINK_HEADER, LINK_STABLE_HEADER } from "./diagnostics-link.js";
import {
  contractEnvelopeFor,
  isInvalidNodeResponse,
  NodeLink,
  NodeOutcomeUnknownError,
  NodeUnavailableError,
} from "./node-link.js";
import { linkDomainApi } from "./node-domain-clients.js";
import { NodeOutcomeLedger, routeToNode } from "./node-routing.js";
import { stopTestNodeNetworks, TestNodeNetwork, settle } from "./node-network-test-support.js";

// Stop every node a test left running; see `stopTestNodeNetworks`.
afterEach(stopTestNodeNetworks);

async function setup(
  fetchOverride?: (input: string | URL | Request, init?: RequestInit) => Promise<Response | null>,
) {
  const network = new TestNodeNetwork();
  const leaf = await network.add("leaf");
  const record: NodeRecord = {
    nodeId: "bk_leaf" as never,
    enabled: true,
    fallbackName: "Leaf",
    routes: [{ id: "a" as never, kind: "https", enabled: true, origin: leaf.origin }],
    routeOrder: ["a" as never],
    credential: { token: leaf.token } as never,
    addedAt: "",
    attachment: { status: "attached" },
    source: "portal",
  };
  const link = new NodeLink(record, {
    selfId: "bk_cmd" as never,
    ssh: null,
    timers: network.timers,
    onChange: () => {},
    onVerified: () => {},
    attachInfo: async () => ({ displayName: "Command", portalOrigins: [] }),
    fetchImpl: (async (input, init) =>
      (await fetchOverride?.(input, init)) ?? network.fetch(input, init)) as typeof fetch,
  });
  return { network, leaf, record, link };
}

for (const invalidate of ["update", "reconnect"])
  test(`pending hello survives ${invalidate} with a fresh attempt`, async () => {
    let release!: () => void;
    let held = false;
    const origins: string[] = [];
    const { network, leaf, record, link } = await setup(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("hello")) {
        origins.push(url.origin);
        if (!held) {
          held = true;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
      }
      return null;
    });
    const first = link.start();
    await settle();
    let next: Promise<void> | undefined;
    if (invalidate === "update") {
      const origin = "https://alternate.test";
      network.nodes.set("alternate", { ...leaf, origin });
      link.update({ ...record, routes: [{ ...record.routes[0]!, origin } as never] });
    } else {
      link.stop();
      next = link.start({ interactive: true });
    }
    release();
    await first;
    await next;
    await settle();
    expect(origins).toHaveLength(2);
    expect(origins[1]).toBe(invalidate === "update" ? "https://alternate.test" : leaf.origin);
    expect(link.connected).toBe(true);
    link.stop();
  });

test("a write that returns nothing is a success, not an unknown outcome", async () => {
  const { leaf, link } = await setup();
  let dispatches = 0;
  leaf.commands.set("mutate", async () => {
    dispatches++;
  });
  await link.start();
  const outcomes = new NodeOutcomeLedger();
  const result = await routeToNode({
    nodeId: "bk_leaf" as never,
    link,
    command: "mutate",
    args: {},
    outcomes,
  });
  expect(result).toEqual({ outcome: "ok", result: undefined });
  expect(dispatches).toBe(1);
  expect(outcomes.list()).toHaveLength(0);
  link.stop();
});

for (const body of ["null", "[]", '{"status":"ok"}', '{"error":"failed"}'])
  test(`a successful status with an unexpected body stays unknown (${body})`, async () => {
    const { link } = await setup(async (_input, init) =>
      init?.body && JSON.parse(String(init.body)).command === "mutate"
        ? new Response(body, { status: 200 })
        : null,
    );
    await link.start();
    const outcomes = new NodeOutcomeLedger();
    const result = await routeToNode({
      nodeId: "bk_leaf" as never,
      link,
      command: "mutate",
      args: {},
      outcomes,
    });
    expect(result.outcome).toBe("unknown");
    expect(outcomes.list()).toHaveLength(1);
    link.stop();
  });

// Ticket admission treats a peer that cannot answer as offline, but not one
// whose answer cannot be read (ticket-admission-copies.ts).
for (const [label, body, invalid] of [
  ["malformed JSON", '{"result":', true],
  ["an incomplete envelope", '{"status":"ok"}', true],
  ["a lost connection", null, false],
] as const)
  test(`a read that fails on ${label} ${invalid ? "is" : "is not"} an invalid response`, async () => {
    const { link } = await setup(async (_input, init) => {
      if (!init?.body || JSON.parse(String(init.body)).command !== "read") return null;
      if (body === null) throw new TypeError("connection reset");
      return new Response(body, { status: 200 });
    });
    await link.start();
    const error = await link.invoke("read", {}).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NodeOutcomeUnknownError);
    expect(isInvalidNodeResponse(error)).toBe(invalid);
    link.stop();
  });

for (const malformed of [false, true])
  test(`lost successful response records durable unknown (malformed=${malformed})`, async () => {
    let dispatches = 0;
    const { link } = await setup(async (_input, init) => {
      if (init?.body && JSON.parse(String(init.body)).command === "mutate") {
        dispatches++;
        if (malformed) return new Response('{"result":', { status: 200 });
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"result":'));
              setTimeout(() => controller.error(new Error("reset")), 0);
            },
          }),
          { status: 200 },
        );
      }
      return null;
    });
    await link.start();
    let durable: unknown = null;
    const outcomes = new NodeOutcomeLedger({
      load: async () => [],
      save: async (records) => {
        durable = structuredClone(records);
      },
    });
    const result = await routeToNode({
      nodeId: "bk_leaf" as never,
      link,
      command: "mutate",
      args: {},
      outcomes,
    });
    expect(result.outcome).toBe("unknown");
    expect(dispatches).toBe(1);
    expect(durable).toEqual(outcomes.list());
    expect(outcomes.list()).toHaveLength(1);
    link.stop();
  });

// A throwaway definition in a domain no node command is in.
const probeSystem = defineDomain({ name: "system", version: 2, min: 1 });
const probeMutate = defineCommand({
  domain: probeSystem,
  name: "mutate",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ value: Schema.String, steer: Schema.optionalKey(Schema.Boolean) }),
  result: Schema.Struct({}),
  critical: ["steer"],
});

for (const [label, domains, expected] of [
  [
    "advertises the domain",
    { system: { min: 1, max: 2 } },
    { domain: "system", version: 2, critical: ["steer"] },
  ],
  ["is contract-aware without the domain", {}, undefined],
  ["is pre-contract", undefined, undefined],
] as const)
  test(`a defined command's invoke carries the envelope only when the node ${label}`, async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const { leaf, link } = await setup(async (_input, init) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      if (body?.command === "mutate") bodies.push(body);
      return null;
    });
    if (domains) leaf.helloOverrides = { domains };
    leaf.commands.set("mutate", async () => ({}));
    await link.start();
    expect(link.hello?.domains).toEqual(domains);
    await link.invokeCommand(probeMutate, { value: "x", steer: true });
    expect(bodies).toEqual([{ command: "mutate", args: { value: "x", steer: true }, ...expected }]);
    // A critical field the call does not carry is not listed.
    expect(contractEnvelopeFor(link.hello, probeMutate, { value: "x" })).toEqual(
      expected ? { domain: "system", version: 2 } : undefined,
    );
    // The untyped path is unchanged.
    await link.invoke("mutate", { value: "y" });
    expect(bodies[1]).toEqual({ command: "mutate", args: { value: "y" } });
    link.stop();
  });

test("a domain client's picked envelope is the one sent, and none is today's body (plan item 1010)", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const { leaf, link } = await setup(async (_input, init) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    if (body && typeof body.command === "string" && body.command !== "attach_controller") {
      bodies.push(body);
    }
    return null;
  });
  leaf.helloOverrides = {
    domains: { system: { min: 1, max: 2 }, "node-mail": { min: 1, max: 1 } },
  };
  leaf.commands.set("mutate", async () => ({}));
  leaf.commands.set("return_node_outbox_mail", async () => ({ returned: true }));
  await link.start();
  // The negotiated version, not the definition's own (2).
  await link.invokeCommand(
    probeMutate,
    { value: "x" },
    { envelope: { domain: "system", version: 1 } },
  );
  // The legacy adapter passes none: a pre-contract body.
  await link.invokeCommand(probeMutate, { value: "y" }, { envelope: undefined });
  // Through the node-mail client over this link: version 1, picked from the hello.
  await linkDomainApi(link, nodeMailClient).returnOutboxMail({ controllerId: "bk_cmd", seq: 1 });
  expect(bodies).toEqual([
    { command: "mutate", args: { value: "x" }, domain: "system", version: 1 },
    { command: "mutate", args: { value: "y" } },
    {
      command: "return_node_outbox_mail",
      args: { controllerId: "bk_cmd", seq: 1 },
      domain: "node-mail",
      version: 1,
    },
  ]);
  link.stop();
});

test("a typed incompatibility keeps its code and details through the link (plan item 1005)", async () => {
  const body = toWire(
    unsupportedVersion({ domain: "node-mail", range: { min: 2, max: 3 }, command: "deliver" }),
  );
  const { link } = await setup(async (_input, init) =>
    init?.body && JSON.parse(String(init.body)).command === "deliver"
      ? new Response(JSON.stringify(body), { status: 500 })
      : null,
  );
  await link.start();
  const failure = await link.invoke("deliver", {}).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(UnsupportedVersionError);
  expect((failure as Error).message).toBe(body.error);
  expect(incompatibility(failure, "deliver")).toEqual({
    code: "unsupported-version",
    domain: "node-mail",
    range: { min: 2, max: 3 },
    command: "deliver",
  });
  // A node without the command answers it coded; the legacy text is unchanged.
  const unknown = await link.invoke("not_registered", {}).catch((error: unknown) => error);
  expect((unknown as { code?: string }).code).toBe("unknown-command");
  expect((unknown as Error).message).toBe(unknownBackendCommandMessage("not_registered"));
  expect(incompatibility(unknown, "not_registered")?.command).toBe("not_registered");
  link.stop();
});

const PROOF = "orklink_" + "P".repeat(43);

/**
 * A link that does not know its proof until the test sets `known`, and what it
 * sent: each command with its proof headers. `onProofAttach` may hold or fail
 * an attachment that carries the proof.
 */
async function proofLink(
  onProofAttach?: () => Promise<void>,
  /** Runs before the leaf answers a hello. */
  onHello?: () => Promise<void>,
) {
  const { leaf, record, network } = await setup();
  const proof = { known: undefined as string | undefined };
  const sent: Array<[string, string | null, string | null]> = [];
  const link = new NodeLink(record, {
    selfId: "bk_cmd" as never,
    linkProof: async () => proof.known,
    ssh: null,
    timers: network.timers,
    onChange: () => {},
    onVerified: () => {},
    attachInfo: async () => ({ displayName: "Command", portalOrigins: [] }),
    fetchImpl: (async (input, init) => {
      if (String(input).endsWith("/invoke")) {
        const headers = new Headers(init?.headers);
        const { command } = JSON.parse(String(init?.body)) as { command: string };
        sent.push([command, headers.get(LINK_HEADER), headers.get(LINK_STABLE_HEADER)]);
        if (command === "attach_controller" && headers.has(LINK_HEADER)) await onProofAttach?.();
      } else if (new URL(String(input)).pathname === BACKEND_HELLO_PATH) {
        await onHello?.();
      }
      return network.fetch(input, init);
    }) as typeof fetch,
  });
  for (const command of ["get_node_diagnostics", "remote_shell_exchange"])
    leaf.commands.set(command, () => ({}));
  await link.start();
  await settle();
  // Never a made-up proof: the leaf would bind it and refuse the real one.
  expect(sent).toEqual([["attach_controller", null, null]]);
  sent.length = 0;
  return { leaf, link, network, proof, record, sent };
}

const shellRequest = {
  sourceId: "bk_cmd",
  targetId: "bk_leaf",
  agent: "agent-1",
  action: "request",
  ask: true,
} as const;
/** Both ways a proof-gated command is sent: remote shells use only the typed one. */
const gated = {
  get_node_diagnostics: (link: NodeLink) => link.invoke("get_node_diagnostics", {}),
  remote_shell_exchange: (link: NodeLink) =>
    link.invokeCommand(remoteShellExchangeCommand, shellRequest),
};
const gatedCommands = Object.keys(gated) as Array<keyof typeof gated>;

for (const command of gatedCommands)
  test(`a link without its proof yet offers the real one before ${command}`, async () => {
    const { link, proof, sent } = await proofLink();
    proof.known = PROOF;
    await gated[command](link);
    expect(sent).toEqual([
      ["attach_controller", PROOF, "1"],
      [command, PROOF, null],
    ]);
    await link.offerProof();
    expect(sent).toHaveLength(2);
    link.stop();
  });

for (const retry of ["heartbeat", "read"])
  test(`a proof whose attachment failed is offered again by the next ${retry}`, async () => {
    let fail = true;
    const { link, network, proof, sent } = await proofLink(async () => {
      if (fail) throw new TypeError("fetch failed");
    });
    proof.known = PROOF;
    await link.offerProof();
    expect(link.connected).toBe(true);
    expect(sent).toHaveLength(1);
    fail = false;
    if (retry === "heartbeat") {
      network.timers.runAll();
      await settle();
    } else {
      await gated.get_node_diagnostics(link);
    }
    expect(sent.slice(0, 2)).toEqual([
      ["attach_controller", PROOF, "1"],
      ["attach_controller", PROOF, "1"],
    ]);
    // Offered now, so nothing offers it again.
    sent.length = 0;
    await link.offerProof();
    expect(sent).toEqual([]);
    link.stop();
  });

for (const command of gatedCommands)
  for (const change of ["disabled", "rerouted", "given another token"])
    test(`${command} is not sent when the link is ${change} while its proof is offered`, async () => {
      const held = Promise.withResolvers<void>();
      let holding = true;
      const { leaf, link, network, proof, record, sent } = await proofLink(async () => {
        if (!holding) return;
        holding = false;
        await held.promise;
      });
      proof.known = PROOF;
      const pending = gated[command](link).then(
        () => null,
        (error: unknown) => error,
      );
      await settle();
      expect(sent).toEqual([["attach_controller", PROOF, "1"]]);
      if (change === "disabled") link.stop();
      else if (change === "rerouted") {
        const origin = "https://alternate.test";
        network.nodes.set("alternate", { ...leaf, origin });
        link.update({ ...record, routes: [{ ...record.routes[0]!, origin } as never] });
      } else link.update({ ...record, credential: { token: "rotated" } as never });
      await settle();
      held.resolve();
      expect(await pending).toBeInstanceOf(NodeUnavailableError);
      expect(sent.map(([name]) => name)).not.toContain(command);
      link.stop();
    });

test("a request whose signal is already aborted is not sent, and rejects with its reason", async () => {
  const { leaf, link } = await setup();
  let dispatches = 0;
  leaf.commands.set("read_thing", async () => {
    dispatches++;
    return { ok: true };
  });
  await link.start();
  const caller = new AbortController();
  caller.abort(new Error("caller left"));
  await expect(link.invoke("read_thing", {}, { signal: caller.signal })).rejects.toThrow(
    "caller left",
  );
  expect(dispatches).toBe(0);
  // A live signal still reaches the node.
  expect(await link.invoke("read_thing", {}, { signal: new AbortController().signal })).toEqual({
    ok: true,
  });
  expect(dispatches).toBe(1);
  link.stop();
});

test("a routed guarded upload checks the active hello after reconnecting", async () => {
  let dispatched: unknown;
  const { leaf, link } = await setup();
  leaf.helloOverrides = {
    capabilities: { "node-attachment": 1, "node-file-sync": 1 },
  };
  leaf.commands.set("begin_node_file_write", async (args) => {
    dispatched = args;
    return { uploadId: "upload" };
  });
  const outcomes = new NodeOutcomeLedger({ load: async () => [], save: async () => {} });
  const send = () =>
    routeToNode({
      nodeId: "bk_leaf" as never,
      link,
      command: "begin_node_file_write",
      args: { expectedSha256: null },
      outcomes,
    });
  await link.start();
  expect(await send()).toEqual({ outcome: "ok", result: { uploadId: "upload" } });
  expect(dispatched).toEqual({ expectedSha256: null });
  dispatched = undefined;
  link.stop();
  leaf.helloOverrides = { capabilities: { "node-attachment": 1 } };
  await link.start({ interactive: true });
  await expect(send()).rejects.toThrow("Update Orkestrator");
  expect(dispatched).toBeUndefined();
  link.stop();
});

// Network-bytes ticket 2017: a large invoke body goes gzip-coded to a node that
// advertises `coded-invoke-bodies`, and as identity to one that does not.
const sourceText = Array.from(
  { length: 1_200 },
  (_, line) =>
    `export function handler${line % 97}(input: Record<string, unknown>): string { return String(input.value${line % 13}); }\n`,
).join("");

for (const capable of [true, false])
  test(`a large file chunk is ${capable ? "gzip-coded" : "identity"} for a node ${capable ? "with" : "without"} coded invoke bodies`, async () => {
    const { leaf, link } = await setup();
    leaf.codedInvokeBodies = capable;
    leaf.commands.set("store_chunk", async (args) => ({
      bytes: Buffer.from(String(args.contentBase64), "base64").byteLength,
    }));
    await link.start();
    const contentBase64 = Buffer.from(sourceText).toString("base64");
    const result = await link.invoke<{ bytes: number }>("store_chunk", { contentBase64 });
    expect(result.bytes).toBe(Buffer.byteLength(sourceText));
    const sent = leaf.invokeBodies.find((body) => body.command === "store_chunk")!;
    expect(sent.encoding).toBe(capable ? "gzip" : null);
    if (capable) expect(sent.wireBytes * 2).toBeLessThan(sent.bytes);
    else expect(sent.wireBytes).toBe(sent.bytes);
    link.stop();
  });

test("a small invoke body stays identity even for a capable node", async () => {
  const { leaf, link } = await setup();
  leaf.codedInvokeBodies = true;
  leaf.commands.set("small", async () => "ok");
  await link.start();
  expect(await link.invoke("small", { value: "x".repeat(1_000) })).toBe("ok");
  expect(leaf.invokeBodies.find((body) => body.command === "small")!.encoding).toBeNull();
  link.stop();
});

test("the relay target says whether the node takes coded invoke bodies", async () => {
  const { leaf, link } = await setup();
  leaf.codedInvokeBodies = true;
  await link.start();
  expect(link.transport()?.codedInvokeBodies).toBe(true);
  link.stop();
});

test("a repair detaches and attaches over the live route, and counts as a new connection", async () => {
  const { leaf, link, network, proof, sent } = await proofLink();
  // Without the proof the attachment would stay open to the next client that offers one.
  await expect(link.rebind()).rejects.toThrow("still starting");
  expect(sent).toEqual([]);
  proof.known = PROOF;
  const { epoch } = link.view;
  const hellos = leaf.requests.length;
  await link.rebind();
  expect(sent).toEqual([
    ["detach_controller", null, null],
    ["attach_controller", PROOF, "1"],
  ]);
  expect(leaf.requests.slice(hellos).every((entry) => entry.command)).toBe(true);
  expect(link.view).toMatchObject({ state: "connected", epoch: epoch + 1 });
  // One heartbeat goes on.
  expect(network.timers.pending.size).toBe(1);
  link.stop();
});

test("a repair of another connection than the one that was checked sends nothing", async () => {
  const { link, proof, sent } = await proofLink();
  proof.known = PROOF;
  const { epoch } = link.view;
  link.stop("connecting");
  await link.start();
  sent.length = 0;
  await expect(link.rebind({ epoch })).rejects.toThrow("Nothing was changed there");
  expect(sent).toEqual([]);
  expect(link.connected).toBe(true);
  link.stop();
});

/** The older leaf, which says in between that this command node is not attached. */
function detaches({ leaf, link }: Awaited<ReturnType<typeof proofLink>>) {
  leaf.linkRelease = false;
  delete link.hello!.capabilities[BACKEND_CAPABILITIES.nodeLinkRelease];
}

test("a heartbeat answered in the gap of a repair does not end the connection", async () => {
  const attaching = Promise.withResolvers<void>();
  const attach = Promise.withResolvers<void>();
  const hello = Promise.withResolvers<void>();
  let holding = false;
  const world = await proofLink(
    async () => {
      attaching.resolve();
      await attach.promise;
    },
    async () => {
      if (holding) await hello.promise;
    },
  );
  const { link, leaf, network, proof, sent } = world;
  detaches(world);
  holding = true;
  // This one is asked before the repair and answered inside it.
  network.timers.runAll();
  await settle();
  proof.known = PROOF;
  const { epoch } = link.view;
  const run = link.rebind();
  await attaching.promise;
  expect(leaf.service.listControllers()).toEqual([]);
  expect(network.timers.pending.size).toBe(0);
  hello.resolve();
  await settle();
  attach.resolve();
  expect(await run).toBe("rebound");
  await settle();
  expect(link.view).toMatchObject({ state: "connected", epoch: epoch + 1 });
  expect(link.view.lastError).toBeUndefined();
  expect(sent.map(([command]) => command)).toEqual(["detach_controller", "attach_controller"]);
  link.stop();
});

for (const change of ["stopped", "rerouted"])
  test(`a repair attaches nothing on a link ${change} after the detach`, async () => {
    const world = await proofLink();
    const { link, leaf, network, proof, record, sent } = world;
    detaches(world);
    proof.known = PROOF;
    const reached = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    leaf.commands.set("detach_controller", async (args) => {
      const result = await leaf.service.detachController(args.controllerId);
      reached.resolve();
      await answer.promise;
      return result;
    });
    const run = link.rebind().catch((error: Error) => error.message);
    await reached.promise;
    if (change === "stopped") link.stop();
    else {
      const origin = "https://alternate.test";
      network.nodes.set("alternate", { ...leaf, origin });
      link.update({ ...record, routes: [{ ...record.routes[0]!, origin } as never] });
    }
    await settle();
    answer.resolve();
    expect(await run).toContain(change === "stopped" ? "disconnected from it" : "stopped halfway");
    await settle();
    // Only the new connection's own attachment, never one for the old route.
    expect(sent.map(([command]) => command)).toEqual(
      change === "stopped" ? ["detach_controller"] : ["detach_controller", "attach_controller"],
    );
    expect(leaf.service.listControllers()).toHaveLength(change === "stopped" ? 0 : 1);
    expect(link.connected).toBe(change === "rerouted");
    link.stop();
  });

test("a repair that stops halfway reconnects, and connecting attaches again", async () => {
  let fail = true;
  const { link, leaf, proof, sent } = await proofLink(async () => {
    if (!fail) return;
    fail = false;
    throw new TypeError("fetch failed");
  });
  proof.known = PROOF;
  await expect(link.rebind()).rejects.toThrow("stopped halfway");
  await settle();
  expect(link.connected).toBe(true);
  expect(sent.map(([command]) => command)).toEqual([
    "detach_controller",
    "attach_controller",
    "attach_controller",
  ]);
  expect(leaf.service.listControllers().map((entry) => entry.controllerId)).toEqual([
    "bk_cmd",
  ] as never);
  link.stop();
});

const DIAGNOSTICS = {
  nodeId: "bk_leaf",
  capturedAt: "2027-01-01T12:00:00Z",
  version: "9.9.9",
  buildCommit: null,
  uptimeSeconds: 1,
  freeMemoryBytes: 1,
  freeDiskBytes: null,
  logs: [],
  truncated: false,
  failures: [],
};

test("the view says that the leaf refuses the link, until a read or an attachment succeeds", async () => {
  const { leaf, link, proof } = await proofLink();
  proof.known = PROOF;
  const answer = (error?: Error) =>
    leaf.commands.set("get_node_diagnostics", () => {
      if (error) throw error;
      return DIAGNOSTICS;
    });
  const read = () => link.invoke("get_node_diagnostics", {}).catch(() => undefined);
  const refusals = [
    Object.assign(new Error("No."), { code: "node-diagnostics-link" }),
    new Error("Diagnostics require an attached command node."),
  ];
  for (const refusal of refusals) {
    answer(refusal);
    await read();
    expect(link.view.linkRefused).toBe(true);
    // Another failure says nothing about the link.
    answer(new Error("The node could not provide diagnostics."));
    await read();
    expect(link.view.linkRefused).toBe(true);
    // Nor does an answer that the log view could not show.
    leaf.commands.set("get_node_diagnostics", () => ({}));
    await read();
    expect(link.view.linkRefused).toBe(true);
    answer();
    await read();
    expect(link.view.linkRefused).toBeUndefined();
  }
  // Asked how it is set up too, a leaf answers that and withholds the rest.
  const withhold = async (reason: string) => {
    leaf.commands.set("get_node_diagnostics", () => ({
      ...DIAGNOSTICS,
      withheld: { reason, parts: ["logs", "failures"] },
    }));
    await read();
  };
  await withhold("link");
  expect(link.view.linkRefused).toBe(true);
  // An answer that was asked for nothing protected did not try the proof.
  await withhold("not-asked");
  expect(link.view.linkRefused).toBe(true);
  await withhold("link");
  expect(link.view.linkRefused).toBe(true);
  // It took the proof and only could not read the logs.
  await withhold("unreadable");
  expect(link.view.linkRefused).toBeUndefined();
  const attached = (linkAccepted?: boolean) =>
    leaf.commands.set("attach_controller", () => ({
      nodeId: "bk_leaf",
      mode: "leaf",
      linkAccepted,
    }));
  attached(false);
  await link.reattach();
  expect(link.view.linkRefused).toBe(true);
  // A leaf from before the answer leaves what is known.
  attached();
  await link.reattach();
  expect(link.view.linkRefused).toBe(true);
  attached(true);
  await link.reattach();
  expect(link.view.linkRefused).toBeUndefined();
  link.stop();
});
