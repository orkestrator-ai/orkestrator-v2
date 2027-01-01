import { createHmac } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import {
  CONTROLLER_HEADER,
  SHELL_KEY_HEADER,
  REMOTE_ACCESS_DESKTOP_TARGET,
} from "@orkestrator/protocol/command-nodes";
import {
  BRIDGE_AUTHORITY_HEADER,
  mintBridgeAuthorityKeyPair,
  signBridgeRequest,
} from "@orkestrator/protocol/node/bridge-authority";
import { isPublicActionName } from "@orkestrator/protocol/public-api";
import type { InvokeBatchAnswer } from "@orkestrator/protocol/invoke-batch";
import { caller, pair, policy, request, shells, stopPairs } from "./remote-access-test-support.js";
import { readStoredNodeAttachments } from "./node-store-format.js";
import { LINK_HEADER, LINK_STABLE_HEADER, linkProofDigest } from "./diagnostics-link.js";
import { RemoteAccessAuthority, SHELL_TARGET } from "./remote-access-authority.js";

afterEach(stopPairs);
type Gateway = Awaited<ReturnType<typeof pair>>["destinationGateway"];
type Key = { id: string; fingerprint: string };
const change = (nodeId: string, mode = "ask", revision = 0, controllers?: Key[]) => ({
  command: "manage_remote_access",
  args: {
    nodeId,
    action: "policy",
    mode,
    revision,
    disabled: [],
    ...(controllers ? { controllers } : {}),
  },
});
const read = (nodeId: string) => ({
  command: "invoke_on_node",
  args: { nodeId, command: "get_remote_access", args: {} },
});
function sign(gateway: Gateway, body: object) {
  return {
    [BRIDGE_AUTHORITY_HEADER]: signBridgeRequest(gateway.desktop.privateKey, {
      method: "POST",
      url: REMOTE_ACCESS_DESKTOP_TARGET,
      body: JSON.stringify(body),
    }),
  };
}
async function invoke(
  gateway: Gateway,
  body: object,
  headers: Record<string, string> = {},
  route: "control" | "browser" | "relay" = "control",
) {
  const prefix = route === "relay" ? "/__orkestrator/nodes/bk_leaf" : "";
  const url = new URL(
    prefix + "/__orkestrator/invoke",
    route === "control" ? gateway.controlUrl : gateway.browserUrl,
  );
  const res = await fetch(url, {
    method: "POST",
    headers: {
      authorization: "Bearer " + gateway.token,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return (await res.json()) as { result?: unknown; error?: string } & Partial<InvokeBatchAnswer>;
}

function controllerCaller(
  leaf: Gateway,
  id: string,
  signer: ReturnType<typeof mintBridgeAuthorityKeyPair>,
  proof = "orklink_" + "C".repeat(43),
) {
  return (body: object) =>
    invoke(
      leaf,
      body,
      {
        [CONTROLLER_HEADER]: id,
        [LINK_HEADER]: proof,
        [LINK_STABLE_HEADER]: "1",
        [SHELL_KEY_HEADER]: signer.publicKey,
        [BRIDGE_AUTHORITY_HEADER]: signBridgeRequest(signer.privateKey, {
          method: "POST",
          url: SHELL_TARGET,
          body: JSON.stringify(body),
        }),
      },
      "browser",
    );
}

test("a bearer alone cannot approve, change mode, unblock a peer or trust an offered key while a shell waits", async () => {
  const {
    source,
    target,
    startSourceGateway,
    destinationGateway: leaf,
    launched,
  } = await shells(["ask", "ask"]);
  const desk = await startSourceGateway();
  await policy(target, "ask", ["bk_blocked"]);
  // A second controller can offer its own key while the first has a real pending request.
  const pending = await source.tool(caller, request);
  expect(pending.state).toBe("pending");
  const id = "bk_other";
  const offer = controllerCaller(leaf, id, mintBridgeAuthorityKeyPair());
  expect(
    (
      await offer({
        command: "attach_controller",
        args: { controllerId: id, displayName: "Other" },
      })
    ).result,
  ).toBeDefined();
  const before = await target.view();
  const offered = before.machines.find((machine) => machine.id === id)!.key!;
  expect(offered.state).toBe("new");
  expect(before.disabled).toEqual(["bk_blocked"]);
  const local = await source.view();
  const waiting = await source.view(true);
  expect(waiting.sessions).toHaveLength(1);
  expect(waiting.sessions[0]!.id).toBe(String(pending.id));
  const unchanged = async () => {
    expect(await source.view(true)).toEqual(waiting);
    expect(await source.view()).toEqual(local);
    expect(await target.view()).toEqual(before);
    expect(launched).toHaveLength(0);
  };
  const approve = {
    command: "manage_remote_access",
    args: { nodeId: "bk_desk", action: "approve", id: pending.id },
  };
  const unblock = change("bk_leaf", "ask", before.revision);
  const trust = {
    command: unblock.command,
    args: {
      ...unblock.args,
      disabled: before.disabled,
      controllers: [{ id, fingerprint: offered.fingerprint }],
    },
  };
  const route = (body: object) => ({
    command: "invoke_on_node",
    args: { nodeId: "bk_leaf", ...body },
  });
  const exchange = {
    command: "remote_shell_exchange",
    args: {
      sourceId: "bk_desk",
      targetId: "bk_leaf",
      agent: "agent-1",
      action: "request",
      ask: false,
    },
  };
  for (const [gateway, body] of [
    [desk, approve],
    [desk, change("bk_desk", "always", local.revision)],
    [leaf, unblock],
    [leaf, trust],
    [desk, route(approve)],
    [desk, route(unblock)],
    [desk, route(trust)],
  ] as const) {
    for (const listener of ["control", "browser"] as const) {
      expect((await invoke(gateway, body, {}, listener)).error).toContain("local desktop");
      await unchanged();
    }
    expect(await invoke(gateway, { batch: [body] })).toEqual({ results: [{ single: true }] });
    await unchanged();
  }
  expect((await invoke(desk, route(exchange))).error).toContain("cannot be run on another node");
  await unchanged();
  for (const body of [approve, unblock, trust, route(trust), exchange]) {
    expect(isPublicActionName(body.command)).toBe(false);
    for (const payload of [body, { batch: [body] }]) {
      expect((await invoke(desk, payload, {}, "relay")).error).toContain("cannot be relayed");
      await unchanged();
    }
  }
  // The exact trust request was valid, and the original approval is still usable.
  expect((await invoke(leaf, trust, sign(leaf, trust))).result).toEqual({ ok: true });
  expect((await invoke(desk, approve, sign(desk, approve))).result).toEqual({ ok: true });
  expect(launched).toHaveLength(1);
}, 15000);

test("even the durable gateway bearer cannot change either policy or consume a pending approval", async () => {
  const {
    source,
    target,
    destinationGateway: leaf,
    startSourceGateway,
    link,
  } = await pair(undefined, false);
  const desk = await startSourceGateway();
  const local = change("bk_desk");
  const remote = change("bk_leaf");
  const routed = { command: "invoke_on_node", args: { nodeId: "bk_leaf", ...remote } };
  for (const [gateway, body] of [
    [desk, local],
    [desk, routed],
    [leaf, remote],
  ] as const) {
    for (const listener of ["control", "browser"] as const) {
      const reply = await invoke(
        gateway,
        { ...body, desktopRemoteAccess: true, shellProof: {} },
        {},
        listener,
      );
      expect(reply.error).toContain("local desktop");
    }
    expect((await invoke(gateway, body, sign(gateway, body), "browser")).error).toContain(
      "local desktop",
    );
  }
  expect((await source.view()).mode).toBe("off");
  expect((await target.view()).mode).toBe("off");
  const signature = sign(desk, local);
  expect((await invoke(desk, change("bk_desk", "always"), signature)).error).toContain(
    "local desktop",
  );
  expect((await invoke(desk, local, signature)).result).toEqual({ ok: true });
  expect((await invoke(desk, local, signature)).error).toContain("local desktop");
  expect((await source.tool(caller, request)).error).toContain("No Orkestrator shell");
  // A newly attached controller cannot grant itself access on the leaf.
  expect((await invoke(desk, routed, sign(desk, routed))).error).toBeDefined();
  expect((await invoke(leaf, remote, sign(leaf, remote))).result).toEqual({ ok: true });
  // Turning access on trusts nobody by itself: the user names the key they compared.
  const [machine] = (await target.view()).machines;
  expect(machine).toMatchObject({ id: "bk_desk", key: { state: "new" } });
  expect(machine!.key!.fingerprint).toBe((await source.view()).fingerprint!);
  expect((await invoke(desk, routed, sign(desk, routed))).error).toBeDefined();
  expect((await invoke(desk, read("bk_leaf"), sign(desk, read("bk_leaf")))).result).toMatchObject({
    result: { changes: "unconfirmed", unblock: false },
  });
  const reviewed = [{ id: "bk_desk", fingerprint: machine!.key!.fingerprint }];
  const confirm = change("bk_leaf", "ask", 1, reviewed);
  expect((await invoke(leaf, confirm, sign(leaf, confirm))).result).toEqual({ ok: true });
  // The same read says what each window may do, and never more than it may.
  for (const [headers, changes] of [
    [sign(desk, read("bk_leaf")), "allowed"],
    [{}, "desktop"],
  ] as const)
    expect((await invoke(desk, read("bk_leaf"), headers)).result).toMatchObject({
      result: { changes, unblock: false },
    });
  const own = { command: "get_remote_access", args: { pendingOnly: true } };
  expect((await invoke(desk, own, sign(desk, own))).result).toMatchObject({ changes: "allowed" });
  expect((await invoke(desk, own)).result).toMatchObject({ changes: "desktop" });
  const enabled = { ...routed, args: { nodeId: "bk_leaf", ...change("bk_leaf", "always", 2) } };
  expect((await invoke(desk, enabled, sign(desk, enabled))).result).toMatchObject({
    outcome: "ok",
  });
  // A controller with the correct link key may administer its destination,
  // but must not answer another command node's popup.
  const pending = await source.tool(caller, request);
  expect(pending.state).toBe("pending");
  const approval = {
    command: "manage_remote_access",
    args: { nodeId: "bk_desk", action: "approve", id: pending.id },
  };
  await expect(
    link.invoke("manage_remote_access", { ...approval.args, nodeId: "bk_leaf" }),
  ).rejects.toThrow("local desktop");
  for (const headers of [{}, sign(leaf, approval), sign(desk, local)])
    expect((await invoke(desk, approval, headers)).error).toContain("local desktop");
  await invoke(desk, { batch: [approval, routed] }, sign(desk, approval));
  expect((await source.view(true)).sessions).toHaveLength(1);
  const answer = sign(desk, approval);
  expect((await invoke(desk, approval, answer)).result).toEqual({ ok: true });
  expect((await invoke(desk, approval, answer)).error).toContain("local desktop");
  expect((await target.view()).sessions).toHaveLength(1);
}, 15000);

test("a token holder cannot enroll a new controller, replace a pinned signer or self-approve on the leaf", async () => {
  const { destinationGateway: leaf, link, source, target } = await pair();
  const policy = change("bk_leaf");
  expect((await invoke(leaf, policy, sign(leaf, policy))).result).toEqual({ ok: true });
  const who = { sourceId: "bk_desk", targetId: "bk_leaf", agent: "agent-1" };
  const pending = await link.invoke<{ id: string; state: string }>("remote_shell_exchange", {
    ...who,
    action: "request",
    ask: true,
  });
  expect(pending.state).toBe("pending");
  const approval = {
    command: "remote_shell_exchange",
    args: { ...who, action: "approve", id: pending.id },
  };
  expect((await invoke(leaf, approval)).result).toEqual({ state: "refused" });
  // Even possession of both bearer tokens (hence the true diagnostics
  // proof) must not let the caller replace the already pinned signer.
  const boundProof =
    "orklink_" +
    createHmac("sha256", "fixture-source-credential")
      .update("orkestrator-node-link\0bk_desk\0bk_leaf")
      .digest("base64url");
  const impostor = mintBridgeAuthorityKeyPair();
  for (const id of ["bk_other", "bk_desk"]) {
    const forged = controllerCaller(leaf, id, impostor, id === "bk_desk" ? boundProof : undefined);
    expect(
      (
        await forged({
          command: "attach_controller",
          args: { controllerId: id, displayName: "Other" },
        })
      ).result,
    ).toBeDefined();
    expect((await forged(change("bk_leaf", "always", 1))).error).toContain("local desktop");
    expect((await forged(approval)).result).toEqual({ state: "refused" });
    expect(
      (
        await forged({
          command: "remote_shell_exchange",
          args: { ...who, sourceId: id, action: "request", ask: false },
        })
      ).result,
    ).toEqual({ state: "refused" });
  }
  expect((await target.view()).sessions).toHaveLength(0);
  // The impostor's offer is shown as a changed key and replaces nothing.
  const before = await target.view();
  const offered = before.machines.find((entry) => entry.id === "bk_desk")!.key!;
  expect(offered.state).toBe("changed");
  // Between looking at a key and saving, another one is offered: nothing is
  // saved, for that controller or any other in the change.
  const stale = change("bk_leaf", "always", before.revision, [
    { id: "bk_desk", fingerprint: (await source.view()).fingerprint! },
  ]);
  expect((await invoke(leaf, stale, sign(leaf, stale))).error).toContain("key changed");
  expect((await target.view()).revision).toBe(before.revision);
  expect(await link.invoke(approval.command, approval.args)).toMatchObject({ state: "open" });
});

test("a bearer that calls its proof stable cannot take an unmarked binding; the trusted key can", async () => {
  const { destinationGateway: leaf, network, restartSource, signer } = await pair();
  const id = "bk_desk";
  const old = "orklink_" + "W".repeat(43);
  const stolen = "orklink_" + "S".repeat(43);
  // As a command node from before the mark left it.
  const { storage } = network.nodes.get("leaf")!;
  const attached = {
    ...storage.attachments.controllers[0]!,
    linkDigest: linkProofDigest(old),
  };
  delete attached.linkStable;
  storage.attachments.controllers = [attached];
  const attach = (linkDigest: string) => ({
    command: "attach_controller",
    args: { controllerId: id, displayName: "Desk", linkDigest },
  });
  const reads = async (proof: string) =>
    (await controllerCaller(leaf, id, signer, proof)({ command: "get_node_diagnostics", args: {} }))
      .result !== undefined;
  const digest = linkProofDigest(stolen);
  for (const attempt of [
    // Unsigned, signed by another key, and the trusted key's signature for another proof.
    () =>
      invoke(
        leaf,
        attach(digest),
        { [CONTROLLER_HEADER]: id, [LINK_HEADER]: stolen, [LINK_STABLE_HEADER]: "1" },
        "browser",
      ),
    () => controllerCaller(leaf, id, mintBridgeAuthorityKeyPair(), stolen)(attach(digest)),
    () => controllerCaller(leaf, id, signer, stolen)(attach(linkProofDigest(old))),
  ]) {
    expect((await attempt()).result).toMatchObject({ linkAccepted: false });
    expect(await reads(stolen)).toBe(false);
    expect(await reads(old)).toBe(true);
  }
  // The command node itself, updated and restarted with its saved key.
  const { portal } = await restartSource();
  expect(
    await portal.invokeOnNode({ nodeId: "bk_leaf", command: "get_node_diagnostics" }),
  ).toMatchObject({ outcome: "ok" });
  expect(await reads(old)).toBe(false);
  expect(storage.attachments.controllers[0]).toMatchObject({ linkStable: true });
}, 15000);

test("portable pairing pins only the paired signer, a restart restores only the fingerprint, and reconnect cannot reset replay protection", () => {
  const authority = new RemoteAccessAuthority();
  const signer = mintBridgeAuthorityKeyPair();
  const actor = {
    controllerId: "bk_desk",
    digest: "a".repeat(64),
    redactGateway: (value: string) => value,
  };
  const proof = (key = signer) => {
    const request = { method: "POST", url: SHELL_TARGET, body: Buffer.from("{}") };
    return {
      ...request,
      publicKey: key.publicKey,
      header: signBridgeRequest(key.privateKey, request),
    };
  };
  const valid = proof();
  const other = proof(mintBridgeAuthorityKeyPair());
  authority.pair(signer.publicKey);
  const offer = authority.offer(actor, valid)!;
  expect(authority.pairedFingerprint(authority.offer(actor, other), other)).toBeUndefined();
  const fingerprint = authority.pairedFingerprint(offer, valid);
  expect(fingerprint).toHaveLength(64);
  expect(authority.pairedFingerprint(offer, valid)).toBeUndefined();
  const stored = readStoredNodeAttachments({
    version: 1,
    controllers: [
      {
        controllerId: actor.controllerId,
        displayName: "desk",
        portalOrigins: [],
        attachedAt: new Date().toISOString(),
        linkDigest: actor.digest,
        shellSignerDigest: fingerprint,
      },
    ],
  });
  const attachment = stored.controllers[0]!;
  expect(attachment.shellSignerDigest).toBe(fingerprint);
  const restored = new RemoteAccessAuthority();
  restored.attach(attachment, restored.offer(actor, other)!);
  expect(restored.admits(actor, other)).toBe(false);
  restored.attach(attachment, restored.offer(actor, proof())!);
  const first = proof();
  expect(restored.admits(actor, first)).toBe(true);
  restored.attach(attachment, restored.offer(actor, proof())!);
  expect(restored.admits(actor, first)).toBe(false);
  // The trusted key under a replaced link proof: admitted there only, and a
  // request it already used stays used.
  const moved = { ...actor, digest: "b".repeat(64) };
  const used = proof();
  expect(restored.admits(actor, used)).toBe(true);
  restored.attach({ ...attachment, linkDigest: moved.digest }, restored.offer(moved, proof())!);
  expect(restored.admits(moved, used)).toBe(false);
  expect(restored.admits(actor, proof())).toBe(false);
  expect(restored.admits(moved, proof())).toBe(true);
  restored.detach(actor.controllerId);
  expect(restored.admits(moved, proof())).toBe(false);
});
