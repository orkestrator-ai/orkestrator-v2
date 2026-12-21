import {
  bridgeAuthorityFromPublicKey,
  mintBridgeAuthorityKeyPair,
} from "@orkestrator/protocol/node/bridge-authority";
import { unknownCommand } from "@orkestrator/protocol/contract/errors";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteShellMode } from "@orkestrator/protocol/contract/domains/nodes";
import { OrkestratorGateway } from "../../gateway.js";
import { registrarFrom } from "../commands/registry-contracts.js";
import { registerNodeCommands } from "../commands/registry-nodes.js";
import type { CommandHandler, CommandContext } from "../commands/context.js";
import { createStorage, addEnvironment } from "../native-agent/service-projection-test-support.js";
import { nativeAgentSessionStorageKey } from "../native-agent/session-key.js";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/execution-policy.js";
import { readStoredValue } from "../storage/test-support.js";
import type { ShellAudit, StorageService } from "../storage/index.js";
import { RemoteAccess } from "./remote-access.js";
import type { destination } from "./remote-shell-process.js";
import { stopTestNodeNetworks, TestNodeNetwork } from "./node-network-test-support.js";

/** Undone newest first by {@link stopPairs}, which every file calls in afterEach. */
export const clean: Array<() => Promise<unknown> | void> = [];
export async function stopPairs() {
  for (const stop of clean.splice(0).reverse()) await stop();
  await stopTestNodeNetworks();
}
export const caller = {
  environmentId: "env-1",
  projectId: "project-1",
  tabId: "tab-1",
  conversation: "test-tab-1",
};
export const request = {
  action: "request",
  targetId: "bk_leaf",
  purpose: "Inspect test runtime",
} as const;
export async function policy(
  service: RemoteAccess,
  mode: RemoteShellMode,
  disabled: string[] = [],
) {
  const { nodeId, revision } = await service.view();
  await service.manage({ nodeId, action: "policy", revision, mode, disabled });
}
export function auditOf(store: StorageService): ShellAudit[] {
  return (
    (readStoredValue(store.getDataDir(), "remote-shell-audit.json") as { events: ShellAudit[] })
      ?.events ?? []
  );
}
/** A command node and a leaf over a real gateway, with a shared fake clock. */
export async function pair(launcher?: typeof destination, confirm = true) {
  let clock = Date.now();
  const dir = await mkdtemp(join(tmpdir(), "ork-shell-test-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const local = await createStorage(join(dir, "source"));
  const remote = await createStorage(join(dir, "target"));
  clean.push(
    () => local.close(),
    () => remote.close(),
  );
  await addEnvironment(local, { networkAccessMode: "full", worktreePath: dir });
  for (const tab of ["tab-1", "tab-2", "plan"]) {
    const logicalSessionKey = "env-env-1:" + tab;
    await local.getOrCreateNativeAgentSession(
      {
        key: nativeAgentSessionStorageKey("env-1", "codex", logicalSessionKey),
        logicalSessionKey,
        environmentId: "env-1",
        agent: "codex",
        origin: "interactive-native",
        owner: { kind: "environment", environmentId: "env-1", projectId: "project-1" },
        policy: resolveNativeAgentExecutionPolicy(
          { environmentType: "local", networkAccessMode: "full" },
          "interactive-native",
        ),
        controls: { mode: tab === "plan" ? "plan" : "build" },
      },
      async () => "test-" + tab,
    );
  }
  const network = new TestNodeNetwork();
  const leaf = await network.add("leaf");
  const target = new RemoteAccess(leaf.service, remote, () => clock, launcher);
  const context = { nodes: leaf.service, remoteAccess: target, storage: remote } as CommandContext;
  const commands = new Map<string, CommandHandler>();
  registerNodeCommands(registrarFrom((key, handler) => commands.set(key, handler)));
  async function startGateway(context: CommandContext) {
    const desktop = mintBridgeAuthorityKeyPair();
    const gateway = new OrkestratorGateway({
      desktopAuthority: bridgeAuthorityFromPublicKey(desktop.publicKey),
      backend: {
        invoke: async <T>(key: string, args = {}, invocation?: Parameters<CommandHandler>[2]) => {
          const handler = commands.get(key);
          if (!handler) throw unknownCommand(key, invocation?.domain);
          return (await handler(args, context, invocation)) as T;
        },
        hasCommand: (key) => commands.has(key),
        commandAccess: () => "internal",
      },
      dataDir: context.storage.getDataDir(),
      rendererRoot: dir,
      bindAddress: "127.0.0.1",
      port: 0,
      controlBindAddress: "127.0.0.1",
      controlPort: 0,
      allowNonTailscaleBind: true,
    });
    clean.push(() => gateway.stop());
    const info = (await gateway.start())!;
    return { ...info, desktop };
  }
  const info = await startGateway(context);
  clean.push(() => target.dispose());
  leaf.token = info.token;
  // Real gateway authentication and single invokes on loopback, fixture hello
  // and event stream. The route has no SSH adapter or fallback.
  const desk = await network.add("desk", {
    forceRegistration: true,
    extra: {
      selfAccess: async () => ({ token: "fixture-source-credential", origins: [] }),
      fetchImpl: (async (input, init) => {
        if (String(input).endsWith("/invoke"))
          return fetch(info.browserUrl + "__orkestrator/invoke", init);
        return network.fetch(input, init);
      }) as typeof fetch,
    },
  });
  const node = await desk.service.addNode({
    routes: [{ id: "route", kind: "https", enabled: true, origin: leaf.origin }],
    token: info.token,
  });
  // Model a trusted attachment on the target. The API tests also exercise
  // the enrollment path through signed desktop commands.
  if (confirm) await leaf.service.confirmShellControllers([]);
  const link = desk.service.link(node.nodeId)!;
  const source = new RemoteAccess(desk.service, local, () => clock);
  clean.push(() => source.dispose());
  const decide = (id: string, action: "approve" | "deny" | "terminate" = "approve") =>
    source.manage({ nodeId: "bk_desk", action, id });
  return {
    source,
    destinationGateway: info,
    startSourceGateway: () =>
      startGateway({
        nodes: desk.service,
        nodePortal: desk.portal,
        remoteAccess: source,
        storage: local,
      } as CommandContext),
    gatewayUrl: info.browserUrl + "__orkestrator/invoke",
    target,
    link,
    leaf: leaf.service,
    network,
    local,
    remote,
    commands,
    decide,
    advance: (ms: number) => (clock += ms),
  };
}
