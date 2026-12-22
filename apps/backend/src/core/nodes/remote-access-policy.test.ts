import { afterEach, expect, spyOn, test } from "bun:test";
import { mintBridgeAuthorityKeyPair } from "@orkestrator/protocol/node/bridge-authority";
import { NativeAgentService, nativeAgentSessionStorageKey } from "../native-agent/service.js";
import {
  createProviderStub,
  refusingInvoke,
} from "../native-agent/service-projection-test-support.js";
import {
  auditOf,
  caller,
  clean,
  outcomes,
  pair,
  policy,
  request,
  shells,
  stopPairs,
  trust,
} from "./remote-access-test-support.js";
import { waitUntil } from "./node-network-test-support.js";

afterEach(stopPairs);

type World = Awaited<ReturnType<typeof pair>>;
/** A settings change signed by the attached command node's own key. */
async function asController(
  { link, target }: Pick<World, "link" | "target">,
  mode: string,
  disabled: string[],
) {
  const { revision } = await target.view();
  return link.invoke("manage_remote_access", {
    nodeId: "bk_leaf",
    action: "policy",
    mode,
    revision,
    disabled,
  });
}

test("a blocked controller cannot change the policy or unblock itself, only stop its own shell", async () => {
  const world = await shells();
  const { target, link, open } = world;
  const { shell } = await open();
  shell.stopResult = async () => false;
  await policy(target, "always", ["bk_desk"]);
  const blocked = await target.view();
  for (const [mode, disabled] of [
    ["always", []],
    ["ask", ["bk_desk"]],
    ["off", ["bk_desk"]],
  ] as const)
    await expect(asController(world, mode, [...disabled])).rejects.toThrow("blocks remote access");
  expect(await target.view()).toEqual(blocked);
  expect(await link.invoke("get_remote_access", {})).toMatchObject({
    changes: "blocked",
    unblock: false,
  });
  const [row] = blocked.sessions;
  const terminate = (id: string) =>
    link.invoke("manage_remote_access", { nodeId: "bk_leaf", action: "terminate", id });
  await expect(terminate("another")).rejects.toThrow("blocks remote access");
  shell.stopResult = async () => true;
  expect(await terminate(row!.id)).toEqual({ ok: true });
});

test("a controller may tighten, but only the machine itself unblocks another one", async () => {
  const world = await pair();
  await policy(world.target, "ask", ["bk_other"]);
  await expect(asController(world, "ask", [])).rejects.toThrow("own desktop");
  expect(await asController(world, "ask", ["bk_other", "bk_third"])).toEqual({ ok: true });
  // The audit names who asked.
  expect(auditOf(world.remote).at(-1)).toMatchObject({
    sourceId: "bk_desk",
    targetId: "bk_leaf",
    outcome: "policy ask, 2 blocked",
  });
  // Keys are confirmed on the machine that will trust them.
  const { revision } = await world.target.view();
  const { fingerprint } = world.leaf.shellController("bk_desk")!;
  await expect(
    world.link.invoke("manage_remote_access", {
      nodeId: "bk_leaf",
      action: "policy",
      mode: "ask",
      revision,
      disabled: ["bk_other", "bk_third"],
      controllers: [{ id: "bk_desk", fingerprint }],
    }),
  ).rejects.toThrow("Invalid");
});

test("a portable worker has no desktop: another controller unblocks, or a fresh pairing code", async () => {
  const world = await pair(undefined, true, { portable: true });
  const { target, leaf, link, signer, remote } = world;
  await policy(target, "ask", ["bk_other"]);
  expect(await asController(world, "ask", [])).toEqual({ ok: true });
  await policy(target, "ask", ["bk_desk"]);
  await expect(asController(world, "ask", [])).rejects.toThrow("blocks remote access");
  const attach = () =>
    link.invoke("attach_controller", { controllerId: "bk_desk", displayName: "desk" });
  await attach();
  expect((await target.view()).disabled).toEqual(["bk_desk"]);
  leaf.pairShellController(signer.publicKey);
  await attach();
  await waitUntil(async () => !(await target.view()).disabled.length, "pairing to lift the block");
  expect(auditOf(remote).at(-1)).toMatchObject({ sourceId: "bk_desk", agent: "pairing" });
  expect(await asController(world, "always", [])).toEqual({ ok: true });
});

test("a policy that loses a race saves nothing and records nothing", async () => {
  const { target, remote } = await pair();
  await policy(target, "ask");
  const read = remote.nodes.shellPolicy.bind(remote.nodes);
  // A second backend on this data directory saves between the read and the write.
  const raced = spyOn(remote.nodes, "shellPolicy").mockImplementation(async () => {
    const current = await read();
    raced.mockRestore();
    remote.nodes.saveShellPolicy({ ...current, disabled: ["bk_rival"] });
    return current;
  });
  const before = outcomes(remote);
  await expect(
    target.manage(
      { nodeId: "bk_leaf", action: "policy", mode: "always", revision: 1, disabled: [] },
      { desktop: true },
    ),
  ).rejects.toThrow("Refresh and try again");
  expect(outcomes(remote)).toEqual(before);
  expect(await target.view()).toMatchObject({ mode: "ask", disabled: ["bk_rival"] });
});

test("a command backend restart keeps shells and settings working with the saved key only", async () => {
  const world = await shells();
  const { target, leaf, restartSource, open, source } = world;
  await open();
  await policy(source, "always");
  const saved = await restartSource();
  expect((await target.view()).machines[0]!.key!.state).toBe("trusted");
  expect((await saved.source.tool(caller, request)).state).toBe("open");
  const change = async (portal: typeof saved.portal, mode: string) =>
    portal.invokeOnNode(
      {
        nodeId: "bk_leaf",
        command: "manage_remote_access",
        args: {
          nodeId: "bk_leaf",
          action: "policy",
          mode,
          revision: (await target.view()).revision,
          disabled: [],
        },
      },
      { desktopRemoteAccess: true },
    );
  expect(await change(saved.portal, "always")).toMatchObject({ outcome: "ok" });
  // Without a saved key the new process is a stranger, and is shown as one.
  const { fingerprint } = await saved.source.view();
  await saved.source.dispose();
  const fresh = await restartSource(mintBridgeAuthorityKeyPair());
  expect((await fresh.source.view()).fingerprint).not.toBe(fingerprint);
  expect((await target.view()).machines[0]!.key!.state).toBe("changed");
  expect((await fresh.source.tool(caller, request)).error).toContain("refused");
  await expect(change(fresh.portal, "always")).rejects.toThrow("local desktop");
  await trust(leaf);
  expect((await fresh.source.tool(caller, request)).state).toBe("open");
});
test("the mode a turn really runs in decides, over the tab's Build controls", async () => {
  const { source, target, local, open } = await shells();
  const key = nativeAgentSessionStorageKey("env-1", "codex", "env-env-1:tab-1");
  let during: () => Promise<void> = async () => {};
  const { provider } = createProviderStub("codex", { send: () => during() });
  const service = new NativeAgentService(local, refusingInvoke, { provider: async () => provider });
  clean.push(() => service.shutdown());
  let sent = 0;
  const send = (limits: { mode?: "plan" | "build"; executionAgent?: string }) =>
    service.dispatchPrompt({
      environmentId: "env-1",
      agent: "codex",
      logicalSessionKey: "env-env-1:tab-1",
      requestId: `turn-${++sent}`,
      prompt: "Inspect the runtime",
      ...limits,
    } as never);
  expect((await local.getNativeAgentSession(key))!.controls!.mode).toBe("build");
  await send({ mode: "build" });
  const { id } = await open();
  // While the provider already runs the turn, before its acceptance is stored.
  let seen: unknown[] = [];
  during = async () => {
    seen = [
      (await source.tool(caller, request)).error,
      (await source.tool(caller, { action: "write", id, input: "id\n" })).error,
    ];
  };
  await send({ mode: "plan" });
  expect(seen).toEqual([
    expect.stringContaining("unrestricted interactive agent"),
    expect.stringContaining("unrestricted interactive agent"),
  ]);
  // The shell an earlier Build turn opened ends with the next check.
  during = async () => {};
  await source.sweep();
  await waitUntil(
    async () => !(await target.view()).sessions.length,
    "the open shell to be revoked",
  );
  expect((await source.tool(caller, request)).error).toBeDefined();
  await send({ mode: "build" });
  expect((await source.tool(caller, request)).state).toBe("open");
  // An agent profile can hold back tools the backend knows nothing about.
  await send({ mode: "build", executionAgent: "reviewer" });
  expect((await source.tool(caller, request)).error).toBeDefined();
  await send({ mode: "build", executionAgent: "build" });
  expect((await source.tool(caller, request)).state).toBe("open");
});
