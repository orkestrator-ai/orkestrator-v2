import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RouteId } from "@orkestrator/protocol/federation";
import { TestNodeNetwork, stopTestNodeNetworks } from "./nodes/node-network-test-support.js";
import {
  assertPortableDispatch,
  consumePairCode,
  exchangePairCode,
  PAIR_PATH,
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
