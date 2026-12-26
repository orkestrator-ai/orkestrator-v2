import {
  bridgeAuthorityFromPublicKey,
  mintBridgeAuthorityKeyPair,
  type BridgeAuthorityKeyPair,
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
import { leavePortableWorker } from "../portable-worker-test-support.js";
import { readStoredValue } from "../storage/test-support.js";
import type { ShellAudit, StorageService } from "../storage/index.js";
import { RemoteAccess } from "./remote-access.js";
import type { NodeService } from "./node-service.js";
import type { PtyExitEvent } from "../pty.js";
import type { destination, ShellProcess } from "./remote-shell-process.js";
import { stopTestNodeNetworks, TestNodeNetwork, waitUntil } from "./node-network-test-support.js";
import { registryCommandAccess, registryCommandBatchable } from "./workspace-grant-test-support.js";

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
  await service.manage({ nodeId, action: "policy", revision, mode, disabled }, { desktop: true });
}
/** Trusts the key a leaf is being offered, as its user would after comparing it. */
export async function trust(leaf: NodeService, id = "bk_desk") {
  const { fingerprint } = leaf.shellController(id)!;
  await leaf.confirmShellControllers(leaf.reviewShellControllers([{ id, fingerprint }])!);
}
export function auditOf(store: StorageService): ShellAudit[] {
  return (
    (readStoredValue(store.getDataDir(), "remote-shell-audit.json") as { events: ShellAudit[] })
      ?.events ?? []
  );
}
/** A command node and a leaf over a real gateway, with a shared fake clock. */
export async function pair(
  launcher?: typeof destination,
  confirm = true,
  { portable = false }: { portable?: boolean } = {},
) {
  // The gateways read this process's environment. Only `portable` decides what the leaf is.
  clean.push(leavePortableWorker());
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
  const leaf = await network.add("leaf", { extra: { portable } });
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
        commandAccess: registryCommandAccess,
        commandBatchable: registryCommandBatchable,
      },
      nodeHooks: {
        isPortalOriginAllowed: () => false,
        noteControllerContact: () => {},
        relayTarget: (id) => context.nodePortal?.relayTarget(id) ?? null,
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
  const signer = mintBridgeAuthorityKeyPair();
  const sourceOptions = {
    forceRegistration: true,
    extra: {
      shellSigner: signer,
      selfAccess: async () => ({ token: "fixture-source-credential", origins: [] }),
      fetchImpl: (async (input, init) => {
        if (String(input).endsWith("/invoke"))
          return fetch(info.browserUrl + "__orkestrator/invoke", init);
        return network.fetch(input, init);
      }) as typeof fetch,
    },
  };
  const desk = await network.add("desk", sourceOptions);
  const node = await desk.service.addNode({
    routes: [{ id: "route", kind: "https", enabled: true, origin: leaf.origin }],
    token: info.token,
  });
  // Model a trusted attachment on the target. The API tests also exercise
  // the enrollment path through signed desktop commands.
  if (confirm) await trust(leaf.service);
  const link = desk.service.link(node.nodeId)!;
  const source = new RemoteAccess(desk.service, local, () => clock);
  clean.push(() => source.dispose());
  const decide = (id: string, action: "approve" | "deny" | "terminate" = "approve") =>
    source.manage({ nodeId: "bk_desk", action, id }, { desktop: true });
  /** A new source process over the same data: the desktop's saved key, or a new one. */
  const restartSource = async (shellSigner: BridgeAuthorityKeyPair | undefined = signer) => {
    await source.dispose();
    await desk.service.stop();
    const next = await network.add("desk", {
      ...sourceOptions,
      storage: desk.storage,
      extra: { ...sourceOptions.extra, shellSigner },
    });
    await waitUntil(() => !!next.service.link(node.nodeId)?.connected, "the source to reconnect");
    const service = new RemoteAccess(next.service, local, () => clock);
    clean.push(() => service.dispose());
    return { source: service, portal: next.portal };
  };
  return {
    source,
    signer,
    restartSource,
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

/** A shell under the test's control: what it prints, when it exits, whether it stops. */
function fakeShell() {
  const ready = Promise.withResolvers<void>();
  let data = (_text: string) => {};
  let exit = (_event: PtyExitEvent) => {};
  const written: string[] = [];
  const shell = {
    stops: 0,
    stopResult: async (): Promise<boolean> => true,
    written,
    ready,
    print: (text: string) => data(text),
    exit: (exitCode: number) => exit({ exitCode }),
  };
  const process: ShellProcess = {
    ready: ready.promise,
    onData: (callback) => void (data = callback),
    onExit: (callback) => void (exit = callback),
    write: (text) => void written.push(text),
    stop() {
      shell.stops++;
      return shell.stopResult();
    },
  };
  return { shell, process };
}
export async function shells(
  modes: [RemoteShellMode, RemoteShellMode] = ["always", "always"],
  hold = false,
) {
  const launched: ReturnType<typeof fakeShell>["shell"][] = [];
  const launcher: typeof destination = async (_storage, environmentId) => ({
    scope: "tester (uid 1) · host",
    ...(environmentId ? { containerId: "c" } : {}),
    launch() {
      const { shell, process } = fakeShell();
      if (!hold) shell.ready.resolve();
      launched.push(shell);
      return process;
    },
  });
  const world = await pair(launcher);
  await policy(world.source, modes[0]);
  await policy(world.target, modes[1]);
  const read = (id: unknown) => world.source.tool(caller, { action: "read", id: String(id) });
  const open = async () => {
    const reply = await world.source.tool(caller, request);
    if (reply.state !== "open") throw new Error(`Expected an open shell: ${reply.error}`);
    return { id: String(reply.id), shell: launched.at(-1)! };
  };
  return { ...world, launched, read, open };
}
export const outcomes = (store: Parameters<typeof auditOf>[0]) =>
  auditOf(store).map((e) => e.outcome);
