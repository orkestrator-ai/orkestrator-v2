import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { OrkestratorGateway } from "./gateway.js";
import { loadPortableGatewayToken } from "./gateway-support-extra.js";
import { PAIR_PATH } from "./core/portable-worker.js";

// A portable worker's gateway: its boot credential comes only from private
// tmpfs, its pairing endpoint is narrow, and it refuses credential copies for
// every caller, including a workspace grant that never passes its controller.

const TOKEN = "orkworker_" + "t".repeat(43);
const GRANT = "okg_" + "g".repeat(40);
const CODE = "orkpair_" + "c".repeat(43);
const secret = "fixture-provider-key";

const directories: string[] = [];
const gateways: OrkestratorGateway[] = [];
afterEach(async () => {
  for (const gateway of gateways.splice(0)) await gateway.stop();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

function seedPairCode(runtime: string, code = CODE): void {
  writeFileSync(
    path.join(runtime, "pair"),
    JSON.stringify({
      digest: createHash("sha256").update(code).digest("hex"),
      expires: Date.now() + 60_000,
    }),
  );
}

describe("the portable worker's boot credential", () => {
  test("loads only a worker session from the runtime directory and fails closed otherwise", async () => {
    const runtime = tempDir("ork-worker-runtime-");
    await expect(loadPortableGatewayToken(runtime)).rejects.toThrow("Missing portable worker");
    writeFileSync(path.join(runtime, "gateway-auth.json"), "{not json");
    await expect(loadPortableGatewayToken(runtime)).rejects.toThrow("Missing portable worker");
    writeFileSync(path.join(runtime, "gateway-auth.json"), JSON.stringify({ token: "plain" }));
    await expect(loadPortableGatewayToken(runtime)).rejects.toThrow("Missing portable worker");
    writeFileSync(path.join(runtime, "gateway-auth.json"), JSON.stringify({ token: TOKEN }));
    expect(await loadPortableGatewayToken(runtime)).toMatchObject({
      token: TOKEN,
      editable: false,
      authFile: path.join(runtime, "gateway-auth.json"),
    });
  });
});

async function startWorkerGateway() {
  const runtime = tempDir("ork-worker-runtime-");
  const dataDir = tempDir("ork-worker-data-");
  writeFileSync(path.join(runtime, "gateway-auth.json"), JSON.stringify({ token: TOKEN }));
  await mkdir(path.join(dataDir, "dist"));
  await writeFile(path.join(dataDir, "dist", "index.html"), "<div></div>");
  const invoked: string[] = [];
  const links: Array<{ controllerId: string; digest: string } | undefined> = [];
  const workspace = new Set(["get_projects", "get_config", "set_opencode_provider_api_key"]);
  const gateway = new OrkestratorGateway({
    backend: {
      invoke: async (command, _args, invocation) => {
        invoked.push(command);
        const link = (invocation as { diagnosticsLink?: { controllerId: string; digest: string } })
          ?.diagnosticsLink;
        links.push(link && { controllerId: link.controllerId, digest: link.digest });
        return { ok: true };
      },
      hasCommand: (command) => workspace.has(command),
      commandAccess: (command) => (workspace.has(command) ? "workspace" : "admin"),
      commandBatchable: (command) => command !== "set_terminal_stream_events",
    },
    dataDir,
    portableRuntimeDir: runtime,
    rendererRoot: path.join(dataDir, "dist"),
    bindAddress: "127.0.0.1",
    port: 0,
    controlBindAddress: "127.0.0.1",
    controlPort: 0,
    env: { ORKESTRATOR_PORTABLE_WORKER: "1" },
    allowNonTailscaleBind: true,
    nodeHooks: {
      authenticateGrant: (candidate: string) => (candidate === GRANT ? Date.now() + 60_000 : null),
      noteControllerContact: () => {},
      isPortalOriginAllowed: () => false,
    } as never,
    allowedOrigins: ["https://portal.example"],
  });
  gateways.push(gateway);
  const info = await gateway.start();
  if (!info?.browserUrl || !info.controlUrl) throw new Error("gateway did not start");
  const invoke = (body: unknown, bearer = TOKEN) =>
    fetch(`${info.browserUrl}__orkestrator/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
  return { gateway, info, runtime, invoked, links, invoke };
}

describe("a portable worker's gateway", () => {
  test("its session credential is the durable bearer a diagnostics link needs; a grant is not", async () => {
    const { info, links } = await startWorkerGateway();
    const proof = "orklink_" + "p".repeat(43);
    const read = (bearer: string) =>
      fetch(`${info.browserUrl}__orkestrator/invoke`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bearer}`,
          "x-orkestrator-controller": "bk_desk",
          "x-orkestrator-node-link": proof,
        },
        body: JSON.stringify({ command: "get_node_diagnostics", args: {} }),
      });
    await read(TOKEN);
    await read(GRANT);
    expect(links[0]).toEqual({
      controllerId: "bk_desk",
      digest: createHash("sha256").update(proof).digest("hex"),
    });
    // The grant cannot reach an internal command at all, and never carries a link.
    expect(links.slice(1).every((link) => link === undefined)).toBe(true);
  });

  test("serves with the tmpfs credential and refuses to rotate it", async () => {
    const { gateway, info } = await startWorkerGateway();
    expect(info.token).toBe(TOKEN);
    await expect(gateway.setToken("orkworker_" + "x".repeat(43))).rejects.toThrow(
      "Restart the worker",
    );
    expect((await gateway.getTokenSettings()).editable).toBe(false);
  });

  test("the pairing endpoint refuses other methods, browser origins and the control listener", async () => {
    const { info, runtime } = await startWorkerGateway();
    seedPairCode(runtime);
    const pair = (base: string, init: RequestInit = {}) =>
      fetch(new URL(PAIR_PATH, base), {
        method: "POST",
        ...init,
        headers: { authorization: `Bearer ${CODE}`, ...(init.headers as object) },
      });
    expect((await pair(info.browserUrl!, { method: "GET" })).status).toBe(403);
    // Even an origin the gateway's CORS admits: pairing is never a browser call.
    expect(
      (await pair(info.browserUrl!, { headers: { origin: "https://portal.example" } })).status,
    ).toBe(403);
    expect((await pair(info.controlUrl!)).status).toBe(403);
    // None of those consumed the code.
    expect(existsSync(path.join(runtime, "pair"))).toBe(true);
    const response = await pair(info.browserUrl!);
    expect(response.status).toBe(204);
    expect(response.headers.get("x-orkestrator-worker")).toBe(TOKEN);
    expect((await pair(info.browserUrl!)).status).toBe(403);
  });

  test("refuses credential setters from its controller and from a workspace grant", async () => {
    const { invoke, invoked } = await startWorkerGateway();
    const setter = {
      command: "set_opencode_provider_api_key",
      args: { providerId: "fixture", key: secret },
    };
    for (const bearer of [TOKEN, GRANT]) {
      const response = await invoke(setter, bearer);
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain(secret);
    }
    const saved = await invoke(
      {
        command: "approve_credential_request",
        args: { source: { kind: "value", value: "dev", saveAs: { name: "kept" } } },
      },
      TOKEN,
    );
    expect(saved.status).toBe(403);
    expect(invoked).toEqual([]);
    // Ordinary workspace commands still run, for both callers.
    expect((await invoke({ command: "get_projects", args: {} }, TOKEN)).status).toBe(200);
    expect((await invoke({ command: "get_projects", args: {} }, GRANT)).status).toBe(200);
    expect(invoked).toEqual(["get_projects", "get_projects"]);
  });

  test("refuses a setter hidden in a batch and still answers the batch's reads", async () => {
    const { invoke, invoked } = await startWorkerGateway();
    const response = await invoke(
      {
        batch: [
          { command: "get_config", args: {} },
          { command: "set_opencode_provider_api_key", args: { providerId: "p", key: secret } },
        ],
      },
      GRANT,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(secret);
    expect(invoked).toEqual(["get_config"]);
  });
});
