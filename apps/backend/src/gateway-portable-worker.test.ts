import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { OrkestratorGateway } from "./gateway.js";
import { TestNodeNetwork, stopTestNodeNetworks } from "./core/nodes/node-network-test-support.js";
import { StorageService } from "./core/storage/service.js";
import { GitHubCliSelection } from "./core/git/github-cli-binary.js";
import { resolveContainerGitHubToken } from "./core/git/github-credentials.js";
import { createGraphEnvironmentShell } from "./core/graph/system-environment.js";
import type { Environment } from "./core/models.js";
import { loadPortableGatewayToken } from "./gateway-support-extra.js";
import { WORKER_GITHUB_PATH, PAIR_PATH } from "./core/portable-worker.js";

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
  await stopTestNodeNetworks();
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

async function startWorkerGateway(
  applyWorkerGitHub?: (token: string | null, containers: boolean) => Promise<void>,
) {
  const runtime = tempDir("ork-worker-runtime-");
  const dataDir = tempDir("ork-worker-data-");
  writeFileSync(path.join(runtime, "gateway-auth.json"), JSON.stringify({ token: TOKEN }));
  await mkdir(path.join(dataDir, "dist"));
  await writeFile(path.join(dataDir, "dist", "index.html"), "<div></div>");
  const invoked: string[] = [];
  const workspace = new Set(["get_projects", "get_config", "set_opencode_provider_api_key"]);
  const gateway = new OrkestratorGateway({
    backend: {
      invoke: async (command) => {
        invoked.push(command);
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
    backendHello: async () => ({
      installationId: "bk_worker",
      generation: "gen",
      appVersion: "1",
      profile: {} as never,
    }),
    nodeHooks: {
      controllerAttached: (id: string) => id === "bk_attached",
      applyWorkerGitHub,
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
  return { gateway, info, runtime, invoked, invoke };
}

describe("a portable worker's gateway", () => {
  test("only a trusted link provisions the worker's pipeline shell and optional container login", async () => {
    const dir = tempDir("ork-worker-store-");
    const storage = new StorageService(dir);
    await storage.init();
    try {
      const { info, runtime } = await startWorkerGateway((token, containers) =>
        storage.setWorkerGitHub(token, containers),
      );
      seedPairCode(runtime);
      const net = new TestNodeNetwork();
      const leaf = await net.add("worker", { extra: { portable: true } });
      leaf.origin = "https://paired-worker.example.ts.net";
      leaf.token = TOKEN;
      leaf.helloOverrides = { generation: "gen" };
      // The network fakes hello and attachment. Exercise both private POSTs
      // over the real gateway, preserving the link's headers and bodies.
      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (url.pathname === PAIR_PATH || url.pathname === WORKER_GITHUB_PATH)
          return fetch(new URL(url.pathname, info.browserUrl!), init);
        return net.fetch(input, init);
      }) as typeof fetch;
      const { service } = await net.add("attached", {
        forceRegistration: true,
        extra: { fetchImpl, resolveGitHub: async () => "gho_link_fixture" },
      });
      const { nodeId } = await service.addNode({
        token: CODE,
        routes: [{ id: "primary", kind: "https", enabled: true, origin: leaf.origin }],
      });
      const gh = path.join(dir, "gh");
      await writeFile(
        gh,
        `#!/bin/sh
set -eu
test -z "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}"
grep -q gho_link_fixture "$(dirname "$0")/worker-github/hosts.yml" || exit 1
case "$1 $2" in
  "auth token") echo gho_link_fixture ;;
  "pr create"|"pr view"|"pr checks") echo verified ;;
  *) exit 2 ;;
esac
`,
        { mode: 0o700 },
      );
      const selection = new GitHubCliSelection();
      selection.pin(gh);
      const shell = createGraphEnvironmentShell(
        { beginMutation: () => () => {} },
        storage,
        selection,
      );
      const local = { id: "local", worktreePath: dir, environmentType: "local" } as Environment;
      const containerToken = async () =>
        resolveContainerGitHubToken((await storage.loadConfig()).global, selection);
      await expect(shell.gh(local, ["pr", "view"])).rejects.toThrow();
      const set = (containers: boolean) =>
        service.setWorkerGitHubAccess({ nodeId, trusted: true, source: "command", containers });
      expect((await set(false)).workerGitHubSync).toBe("synced");
      for (const step of ["create", "view", "checks"])
        expect((await shell.gh(local, ["pr", step])).trim()).toBe("verified");
      expect(await containerToken()).toBeUndefined();
      expect((await set(true)).workerGitHubSync).toBe("synced");
      expect(await containerToken()).toBe("gho_link_fixture");
      await service.setWorkerGitHubAccess({ nodeId, trusted: false });
      await expect(shell.gh(local, ["pr", "view"])).rejects.toThrow();
      expect(await containerToken()).toBeUndefined();
      expect(JSON.stringify(await storage.loadConfig())).not.toContain("gho_link_fixture");
    } finally {
      storage.close();
    }
  });

  test("GitHub delivery needs a paired controller, matching installation and one-use grant", async () => {
    const values: (string | null)[] = [];
    const { info, invoke } = await startWorkerGateway(async (value) => {
      values.push(value);
    });
    const post = (body: object, bearer = TOKEN, id = "bk_attached") =>
      fetch(new URL(WORKER_GITHUB_PATH, info.browserUrl!), {
        method: "POST",
        headers: {
          authorization: "Bearer " + bearer,
          "x-orkestrator-controller": id,
          "content-type": "application/json",
        },
        body: JSON.stringify({ installationId: "bk_worker", generation: "gen", ...body }),
      });
    const begin = { trusted: true };
    const transfer = { token: "ghp_fake", containers: true };
    expect((await post(begin, GRANT)).status).toBe(403);
    expect((await post(begin, TOKEN, "bk_other")).status).toBe(403);
    expect((await post({ ...begin, installationId: "bk_other" })).status).toBe(403);
    expect((await post(transfer)).status).toBe(403);
    const grant = (await post(begin)).headers.get("x-orkestrator-github");
    expect(grant).toBeTruthy();
    expect((await post({ ...transfer, grant, token: "lin_api_fixture" })).status).toBe(403);
    const applied = await post({ ...transfer, grant });
    expect(applied.status).toBe(204);
    expect(await applied.text()).toBe("");
    expect((await post({ ...transfer, grant })).status).toBe(403);
    for (const command of [
      "connect_linear",
      "set_worker_github_access",
      "configure_worker_github",
      "set_github_token",
      "set_cursor_api_key",
      "create_credential_connection",
    ])
      expect((await invoke({ command, args: transfer })).status).toBe(403);
    const stale = (await post(begin)).headers.get("x-orkestrator-github");
    expect((await post({ trusted: false })).status).toBe(204);
    expect((await post({ ...transfer, grant: stale })).status).toBe(403);
    expect(values).toEqual(["ghp_fake", null]);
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
