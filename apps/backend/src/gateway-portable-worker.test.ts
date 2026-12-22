import { afterEach, describe, expect, test } from "bun:test";
import { isBridgeAuthorityKey } from "@orkestrator/protocol/node/bridge-authority";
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
import { workerGitHubApplyOptions } from "./core/nodes/worker-github.js";
import type { NodeLink } from "./core/nodes/node-link.js";
import { startEnvironments } from "./portable-worker/environments.js";
import { pairingSaved, prepareIdentity } from "./portable-worker/identity.js";

// A portable worker's gateway: its boot credential comes only from private
// tmpfs, its pairing endpoint is narrow, and it enforces GitHub trust for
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

type ApplyWorkerGitHub = (
  token: string | null,
  containers: boolean,
  controllerId?: string,
) => Promise<boolean>;

/** The worker backend's hooks (index.ts), over a real store. */
function storageHooks(storage: StorageService) {
  return {
    applyWorkerGitHub: ((token, containers, controllerId) =>
      storage.setWorkerGitHub(
        token,
        containers,
        workerGitHubApplyOptions(token, controllerId),
      )) as ApplyWorkerGitHub,
    workerGitHubPresent: async () => (await storage.workerGitHubState()).present,
  };
}

async function startWorkerGateway(
  applyWorkerGitHub?: ApplyWorkerGitHub,
  options: {
    workerGitHubPresent?: () => Promise<boolean>;
    state?: string;
    attached?: (id: string) => boolean;
    pairShellController?: (key: unknown) => void;
  } = {},
) {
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
    portableStateDir: options.state ?? path.join(dataDir, "no-volume-state"),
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
      pairShellController: options.pairShellController,
      controllerAttached: options.attached ?? ((id: string) => id === "bk_attached"),
      applyWorkerGitHub,
      workerGitHubPresent: options.workerGitHubPresent,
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
  test("notes on the volume that its saved token was redeemed, once and without the token", async () => {
    const root = tempDir("ork-worker-state-");
    const state = path.join(root, "state");
    const saved = path.join(root, "boot");
    await mkdir(saved, { mode: 0o700 });
    await mkdir(state, { mode: 0o700 });
    writeFileSync(path.join(state, "gateway-auth.json"), JSON.stringify({ token: TOKEN }), {
      mode: 0o600,
    });
    prepareIdentity({ state, runtime: saved });
    const { info, runtime } = await startWorkerGateway(undefined, { state });
    const redeem = (code: string) =>
      fetch(new URL(PAIR_PATH, info.browserUrl!), {
        method: "POST",
        headers: { authorization: `Bearer ${code}` },
      });
    seedPairCode(runtime);
    expect((await redeem(`${CODE.slice(0, -1)}x`)).status).toBe(403);
    expect(pairingSaved({ state, runtime: saved })).toBe(false);
    expect((await redeem(CODE)).status).toBe(204);
    expect(pairingSaved({ state, runtime: saved })).toBe(true);
    expect(await Bun.file(path.join(state, "paired")).text()).not.toContain(TOKEN);
  });

  test("an update's restart step reaches the backend with this boot's token only", async () => {
    const { info, invoked } = await startWorkerGateway();
    const gateway = `${info.browserUrl}__orkestrator/`;
    expect(await startEnvironments(["env-a"], { gateway, token: `${TOKEN}x` })).toEqual(["env-a"]);
    expect(invoked).toEqual([]);
    expect(await startEnvironments(["env-a"], { gateway, token: TOKEN })).toEqual([]);
    expect(invoked).toEqual(["sync_environment_status", "start_environment"]);
  });

  test("only a trusted link provisions the worker's pipeline shell and optional container login", async () => {
    const dir = tempDir("ork-worker-store-");
    const storage = new StorageService(dir);
    await storage.init();
    try {
      const hooks = storageHooks(storage);
      let shellVerifierReceived = false;
      const { info, runtime } = await startWorkerGateway(hooks.applyWorkerGitHub, {
        ...hooks,
        pairShellController: (key) => {
          shellVerifierReceived = isBridgeAuthorityKey(key);
        },
      });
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
      expect(shellVerifierReceived).toBe(true);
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
      // The worker loses its copy without a new link or generation (as a
      // fresh pairing does). The next heartbeat notices and sends it again.
      const link = (service as unknown as { links: Map<string, NodeLink> }).links.get(nodeId)!;
      await storage.setWorkerGitHub(null, false);
      await expect(shell.gh(local, ["pr", "view"])).rejects.toThrow();
      await link.github.sync();
      expect(link.github.state).toBe("synced");
      expect((await shell.gh(local, ["pr", "view"])).trim()).toBe("verified");
      expect(await containerToken()).toBe("gho_link_fixture");
      // An unchanged, still-present credential is only checked, not resent.
      const intent = await storage.githubIntent();
      await link.github.sync();
      expect(await storage.githubIntent()).toEqual(intent);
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
      return true;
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
      "set_worker_github_access",
      "start_github_cli_login",
      "set_github_token",
    ])
      expect((await invoke({ command, args: transfer })).status).toBe(403);
    const stale = (await post(begin)).headers.get("x-orkestrator-github");
    expect((await post({ trusted: false })).status).toBe(204);
    expect((await post({ ...transfer, grant: stale })).status).toBe(403);
    expect(values).toEqual(["ghp_fake", null]);
  });

  test("a command node removes only the login it transferred, and a fresh pairing clears any", async () => {
    const dir = tempDir("ork-worker-store-");
    const storage = new StorageService(dir);
    await storage.init();
    try {
      const hooks = storageHooks(storage);
      const { info, runtime } = await startWorkerGateway(hooks.applyWorkerGitHub, {
        ...hooks,
        attached: (id) => id === "bk_first" || id === "bk_second",
      });
      const post = (body: object, id: string) =>
        fetch(new URL(WORKER_GITHUB_PATH, info.browserUrl!), {
          method: "POST",
          headers: {
            authorization: "Bearer " + TOKEN,
            "x-orkestrator-controller": id,
            "content-type": "application/json",
          },
          body: JSON.stringify({ installationId: "bk_worker", generation: "gen", ...body }),
        });
      const begin = async (id: string) => {
        const response = await post({ trusted: true }, id);
        expect(response.status).toBe(204);
        return {
          grant: response.headers.get("x-orkestrator-github"),
          state: response.headers.get("x-orkestrator-github-state"),
        };
      };
      expect((await begin("bk_first")).state).toBe("absent");
      const { grant } = await begin("bk_first");
      expect((await post({ grant, token: "ghp_first", containers: true }, "bk_first")).status).toBe(
        204,
      );
      expect(await storage.workerGitHubState()).toEqual({ present: true, owner: "bk_first" });
      // Another attached command node never provisioned it: its removal (an
      // untrusting policy or a missing credential) leaves the login in place.
      expect((await post({ trusted: false }, "bk_second")).status).toBe(204);
      expect(await storage.workerGitHubState()).toEqual({ present: true, owner: "bk_first" });
      expect((await storage.loadConfig()).global.containerGitHubCredential).toBe("host-cli");
      expect((await begin("bk_second")).state).toBe("present");
      // The owner's removal clears it and stops container sharing.
      expect((await post({ trusted: false }, "bk_first")).status).toBe(204);
      expect(await storage.workerGitHubState()).toEqual({ present: false });
      expect((await storage.loadConfig()).global.containerGitHubCredential).toBe("none");
      expect(await Bun.file(path.join(dir, "worker-github", "gitconfig")).text()).toBe("");

      // A fresh pairing starts with no GitHub access, whoever provisioned it.
      const again = (await begin("bk_second")).grant;
      await post({ grant: again, token: "ghp_second", containers: false }, "bk_second");
      expect(await storage.workerGitHubState()).toEqual({ present: true, owner: "bk_second" });
      seedPairCode(runtime);
      const paired = await fetch(new URL(PAIR_PATH, info.browserUrl!), {
        method: "POST",
        headers: { authorization: `Bearer ${CODE}` },
      });
      expect(paired.status).toBe(204);
      expect(await storage.workerGitHubState()).toEqual({ present: false });
    } finally {
      storage.close();
    }
  });

  test("pairing fails closed when the worker cannot clear its GitHub login", async () => {
    // The code is checked and consumed first, so a wrong code can never
    // clear the login. A failed clear then refuses the pairing: the command
    // node must not believe a fresh pairing started without access.
    const { info, runtime } = await startWorkerGateway(async () => {
      throw new Error("Disk failure");
    });
    seedPairCode(runtime);
    const pair = () =>
      fetch(new URL(PAIR_PATH, info.browserUrl!), {
        method: "POST",
        headers: { authorization: `Bearer ${CODE}` },
      });
    const refused = await pair();
    expect(refused.status).toBe(403);
    expect(refused.headers.get("x-orkestrator-worker")).toBeNull();
    expect(existsSync(path.join(runtime, "pair"))).toBe(false);
    expect((await pair()).status).toBe(403);
  });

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

  test("admits provider credentials while retaining the ordinary admin boundary", async () => {
    const { invoke, invoked } = await startWorkerGateway();
    const setter = {
      command: "set_opencode_provider_api_key",
      args: { providerId: "fixture", key: secret },
    };
    for (const bearer of [TOKEN, GRANT]) {
      const response = await invoke(setter, bearer);
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain(secret);
    }
    const saved = await invoke(
      {
        command: "approve_credential_request",
        args: { source: { kind: "value", value: "dev", saveAs: { name: "kept" } } },
      },
      TOKEN,
    );
    expect(saved.status).toBe(200);
    expect(
      (await invoke({ command: "create_credential_connection", args: {} }, GRANT)).status,
    ).toBe(403);
    expect(invoked).toEqual([setter.command, setter.command, "approve_credential_request"]);
  });

  test("admits a provider setter and reads in one workspace batch", async () => {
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
    expect(invoked).toEqual(["get_config", "set_opencode_provider_api_key"]);
  });
});
