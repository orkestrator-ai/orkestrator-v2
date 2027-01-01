import { afterEach, expect, spyOn, test } from "bun:test";
import { AgentToolsServer } from "../agent-tools.js";
import { waitForCondition } from "../native-agent/service-projection-test-support.js";
import {
  auditOf,
  caller,
  clean,
  outcomes,
  policy,
  request,
  shells,
  stopPairs,
} from "./remote-access-test-support.js";

afterEach(stopPairs);

test("a shell that exits keeps its last output readable, then reports its exit code once", async () => {
  const { open, read, source, target, local, remote } = await shells();
  const { id, shell } = await open();
  shell.print("x".repeat(16_384) + "the end");
  shell.exit(3);
  expect((await target.view()).sessions).toHaveLength(0);
  expect(await source.tool(caller, { action: "write", id, input: "late\n" })).toMatchObject({
    state: "exited",
    error: expect.stringContaining("Nothing was sent"),
  });
  expect(shell.written).toEqual([]);
  await source.sweep();
  const first = await read(id);
  expect(first).toMatchObject({ state: "exited", reason: "exited", exitCode: 3 });
  expect(String(first.output)).toHaveLength(16_384);
  expect(await read(id)).toEqual({
    state: "closed",
    output: "the end",
    reason: "exited",
    exitCode: 3,
  });
  expect((await read(id)).error).toBe("Unknown or closed shell.");
  expect(shell.stops).toBe(1);
  expect(outcomes(local)).toEqual([
    expect.stringContaining("policy always"),
    "requested",
    "opened",
    "exited",
    "process stopped",
  ]);
  expect(outcomes(remote).slice(-3)).toEqual(["opened", "exited", "process stopped"]);
});

test("unread output of an exited shell expires, and a tightened policy drops it at once", async () => {
  const { open, read, target, source, advance } = await shells();
  const first = await open();
  first.shell.print("left behind");
  first.shell.exit(0);
  advance(61_000);
  await target.sweep();
  expect((await read(first.id)).error).toBeDefined();
  const second = await open();
  second.shell.print("left behind");
  second.shell.exit(0);
  await policy(target, "ask");
  expect((await read(second.id)).error).toBeDefined();
  await source.sweep();
  expect((await source.view()).sessions).toHaveLength(0);
});

test("the output limit stops the shell, names the cause and keeps what was read up to it", async () => {
  const { open, read, remote } = await shells();
  const { id, shell } = await open();
  shell.print("a".repeat(100_000));
  shell.print("b".repeat(100_000));
  shell.print("ignored");
  expect(shell.stops).toBe(1);
  let output = "";
  let reply = await read(id);
  for (; reply.state === "exited"; reply = await read(id)) output += reply.output;
  expect(reply).toMatchObject({ state: "closed", reason: "output limit" });
  output += reply.output;
  expect(output).toBe("a".repeat(100_000) + "b".repeat(131_072 - 100_000));
  expect(outcomes(remote)).toContain("output limit");
});

test("a read never splits a character, whether at the slice, across chunks or at the end", async () => {
  const { open, read } = await shells();
  const { id, shell } = await open();
  shell.print("a".repeat(16_383) + "😀" + "b");
  expect((await read(id)).output).toBe("a".repeat(16_383));
  expect((await read(id)).output).toBe("😀b");
  const [high, low] = ["😀"[0]!, "😀"[1]!];
  shell.print(high);
  expect((await read(id)).output).toBe("");
  shell.print(low);
  expect((await read(id)).output).toBe("😀");
  // Nothing else is coming, so a lone half must not keep the session open.
  shell.print("z" + high);
  shell.exit(0);
  expect(await read(id)).toMatchObject({ state: "closed", exitCode: 0 });
});

test("an unconfirmed stop is reported, retried and shown until it is proven", async () => {
  const { open, source, target, local, remote } = await shells();
  const { id, shell } = await open();
  shell.stopResult = async () => false;
  expect(await source.tool(caller, { action: "close", id })).toMatchObject({
    state: "closing",
    error: expect.stringContaining("not confirmed stopped"),
  });
  expect(outcomes(local).slice(-2)).toEqual(["closed", "stop unconfirmed"]);
  expect(outcomes(remote).slice(-2)).toEqual(["closed", "stop unconfirmed"]);
  const [row] = (await target.view()).sessions;
  expect(row).toMatchObject({ state: "closing" });
  await target.sweep();
  await waitForCondition(() => shell.stops === 2);
  // Retries are bounded, and do not repeat the audit entry.
  for (let i = 0; i < 4; i++) await target.sweep();
  await waitForCondition(() => shell.stops === 3);
  expect(outcomes(remote).filter((outcome) => outcome === "stop unconfirmed")).toHaveLength(1);
  const terminate = () =>
    target.manage({ nodeId: "bk_leaf", action: "terminate", id: row!.id }, { desktop: true });
  await expect(terminate()).rejects.toThrow("not confirmed stopped");
  shell.stopResult = async () => {
    throw new Error("docker is away");
  };
  await expect(terminate()).rejects.toThrow("not confirmed stopped");
  shell.stopResult = async () => true;
  expect(await terminate()).toEqual({ ok: true });
  expect((await target.view()).sessions).toHaveLength(0);
  expect(outcomes(remote).at(-1)).toBe("process stopped");
});

test("terminating from the source fails visibly when the target cannot confirm the stop", async () => {
  const { open, decide, source, local } = await shells();
  const { id, shell } = await open();
  shell.stopResult = async () => false;
  await expect(decide(id, "terminate")).rejects.toThrow("not confirmed stopped");
  expect((await source.view()).sessions).toHaveLength(0);
  expect(outcomes(local).slice(-2)).toEqual(["terminated", "stop unconfirmed"]);
});

test("a shell that never starts is refused, stopped and never audited as opened", async () => {
  const { source, target, launched, local, remote, decide } = await shells(["ask", "always"], true);
  const pending = await source.tool(caller, request);
  const approval = decide(String(pending.id));
  await waitForCondition(() => launched.length === 1);
  launched[0]!.ready.reject(new Error("exec failed"));
  await expect(approval).rejects.toThrow("expired or refused");
  expect(launched[0]!.stops).toBeGreaterThan(0);
  for (const store of [local, remote]) expect(outcomes(store)).not.toContain("opened");
  expect((await target.view()).sessions).toHaveLength(0);
});

test("a policy change while the shell starts stops it before anyone can use it", async () => {
  const { source, target, launched, remote } = await shells(["always", "always"], true);
  const opening = source.tool(caller, request);
  await waitForCondition(() => launched.length === 1);
  await policy(target, "off");
  await waitForCondition(() => launched[0]!.stops === 1);
  launched[0]!.ready.resolve();
  expect((await opening).error).toBeDefined();
  expect(outcomes(remote)).not.toContain("opened");
});

test("revoking the credential while the target is still answering ends the late session", async () => {
  const { source, target, launched, local } = await shells(["always", "always"], true);
  const opening = source.tool(caller, request);
  await waitForCondition(() => launched.length === 1);
  source.revoke("env-1", "another-tab");
  source.revoke("env-1", "tab-1");
  launched[0]!.ready.resolve();
  expect((await opening).error).toBeDefined();
  await waitForCondition(() => launched[0]!.stops === 1);
  expect((await target.view()).sessions).toHaveLength(0);
  expect((await source.view()).sessions).toHaveLength(0);
  expect(outcomes(local)).toContain("revoked");
  expect(outcomes(local)).not.toContain("opened");
});

test("detaching the controller ends its shells on the target", async () => {
  const { open, target, leaf, remote } = await shells();
  const { shell } = await open();
  await leaf.detachController("bk_desk" as never, { byUser: true });
  await waitForCondition(() => shell.stops === 1);
  expect((await target.view()).sessions).toHaveLength(0);
  expect(outcomes(remote)).toContain("detached");
});

test("a new conversation in the same tab cannot use the old one's credential or shell", async () => {
  const { source, local, launched } = await shells();
  const server = new AgentToolsServer(local, "127.0.0.1");
  server.setRemoteAccess(source);
  await server.start(0);
  clean.push(() => server.stop());
  const connect = (conversation?: string | null) =>
    server.connection("env-1", "project-1", "host", "tab-1", undefined, conversation).token;
  // Minted while the session is created, then claimed by its first dispatch.
  const created = connect(null);
  expect(connect(null)).toBe(created);
  const first = connect("test-tab-1");
  expect(first).toBe(created);
  expect(connect("test-tab-1")).toBe(first);
  const opened = await source.tool(caller, request);
  expect(opened.state).toBe("open");
  const replaced = connect("next-session");
  expect(replaced).not.toBe(first);
  await waitForCondition(() => launched[0]!.stops === 1);
  expect((await source.view()).sessions).toHaveLength(0);
  // A terminal agent in the tab is never handed a conversation's credential.
  expect(connect()).not.toBe(replaced);
  // The tab now runs another session: the old binding, no binding and the new
  // binding of a session storage does not know are all refused.
  for (const conversation of ["next-session", null, undefined])
    for (const action of ["list", "request"] as const)
      expect(
        (await source.tool({ ...caller, conversation }, { ...request, action })).error,
      ).toContain("current conversation");
});

test("every refused request is audited on the machine that refused it, without its text", async () => {
  const { source, target, local, remote, advance } = await shells();
  const count = (store: typeof local) =>
    auditOf(store)
      .filter((event) => event.outcome === "refused")
      .reduce((total, event) => total + (event.count ?? 1), 0);
  const attempts = [
    source.tool({ ...caller, conversation: "old" }, request),
    source.tool(caller, { ...request, targetId: "not valid" }),
    source.tool(caller, { ...request, targetId: "bk_absent" }),
    source.tool(caller, { ...request, purpose: "two\nlines" }),
    source.tool(caller, { ...request, containerEnvironmentId: "../x" }),
  ];
  for (const reply of await Promise.all(attempts)) expect(reply.error).toBeDefined();
  expect(count(local)).toBe(attempts.length);
  const who = { sourceId: "bk_desk", targetId: "bk_leaf", agent: "agent" };
  expect(await target.exchange({ ...who, action: "request", ask: true })).toEqual({
    state: "refused",
  });
  expect(
    await target.exchange(
      { ...who, action: "request", ask: true },
      { controllerId: "bk_stranger", digest: "x", redactGateway: (text) => text },
    ),
  ).toEqual({ state: "refused" });
  expect(count(remote)).toBe(2);
  expect(auditOf(remote).map((event) => event.sourceId)).toEqual(
    expect.arrayContaining(["unverified", "bk_stranger"]),
  );
  expect(JSON.stringify(auditOf(local)) + JSON.stringify(auditOf(remote))).not.toMatch(
    /two|not valid|\.\.\/x/,
  );
  // One tab cannot flood the user or the audit with requests.
  advance(61_000);
  for (let i = 0; i < 20; i++)
    expect((await source.tool(caller, { ...request, targetId: "bk_absent" })).error).toContain(
      "attached",
    );
  expect((await source.tool(caller, request)).error).toBe("Too many requests.");
  advance(61_000);
  expect((await source.tool(caller, request)).state).toBe("open");
});

test("both audits name the scope and share one reference that is not the session id", async () => {
  const { open, source, local, remote } = await shells();
  const { id } = await open();
  await source.tool(caller, { action: "close", id });
  const refs = [local, remote].map((store) => {
    const events = auditOf(store).filter((event) => event.ref);
    expect(events.map((event) => event.outcome)).toEqual(["opened", "closed", "process stopped"]);
    for (const event of events) expect(event.scope).toBe("machine");
    return new Set(events.map((event) => event.ref));
  });
  expect(refs[0]!.size).toBe(1);
  expect(refs[0]).toEqual(refs[1]!);
  expect(refs[0]!.has(id)).toBe(false);
  await source.tool(caller, { ...request, containerEnvironmentId: "env-9" });
  expect(auditOf(local).at(-1)).toMatchObject({ outcome: "opened", scope: "container:env-9" });
});

test("without a working audit store nothing opens, and what was open ends", async () => {
  const { open, source, target, remote, launched } = await shells();
  const { id, shell } = await open();
  const second = await open();
  const audit = spyOn(remote.nodes, "auditShell").mockImplementation(() => {
    throw new Error("disk full");
  });
  // Recording the first end fails, so every other session ends too.
  await source.tool(caller, { action: "close", id });
  await waitForCondition(() => shell.stops === 1 && second.shell.stops === 1);
  expect((await target.view()).sessions).toHaveLength(0);
  expect((await source.tool(caller, request)).error).toBeDefined();
  expect(launched).toHaveLength(2);
  expect(await target.view()).toMatchObject({ auditFailed: true });
  audit.mockRestore();
  // The store works again, so nobody has to restart the machine.
  expect((await source.tool(caller, request)).state).toBe("open");
  expect(await target.view()).toMatchObject({ auditFailed: false });
});

test("an audit fault leaves the emergency controls working", async () => {
  const { open, target, remote } = await shells();
  const { shell } = await open();
  shell.stopResult = async () => false;
  const audit = spyOn(remote.nodes, "auditShell").mockImplementation(() => {
    throw new Error("disk full");
  });
  const terminate = (id: string) =>
    target.manage({ nodeId: "bk_leaf", action: "terminate", id }, { desktop: true });
  const { id } = (await target.view()).sessions[0]!;
  await expect(terminate(id)).rejects.toThrow("not confirmed stopped");
  expect(await target.view()).toMatchObject({
    auditFailed: true,
    sessions: [{ id, state: "closing" }],
  });
  await policy(target, "off");
  expect((await target.view()).mode).toBe("off");
  shell.stopResult = async () => true;
  expect(await terminate(id)).toEqual({ ok: true });
  expect((await target.view()).sessions).toHaveLength(0);
  await expect(policy(target, "ask")).rejects.toThrow("nothing changed");
  audit.mockRestore();
  await policy(target, "ask");
  expect(await target.view()).toMatchObject({ mode: "ask", auditFailed: false });
});

test("a refused close is not proof that the process stopped", async () => {
  const { open, source, local, commands } = await shells();
  const { id } = await open();
  const exchange = commands.get("remote_shell_exchange")!;
  // What a target that restarted, or lost the session, answers.
  commands.set("remote_shell_exchange", async () => ({ state: "refused" }));
  expect(await source.tool(caller, { action: "close", id })).toMatchObject({
    state: "closing",
    error: expect.stringContaining("not confirmed stopped"),
  });
  expect(outcomes(local).slice(-2)).toEqual(["closed", "stop unconfirmed"]);
  commands.set("remote_shell_exchange", exchange);
});

test("closing a session the target already ended reports what happened there", async () => {
  const { open, source, target, local } = await shells();
  const { id, shell } = await open();
  await policy(target, "off");
  await waitForCondition(() => shell.stops === 1);
  await waitForCondition(async () => (await target.view()).sessions.length === 0);
  expect(await source.tool(caller, { action: "close", id })).toEqual({ state: "closed" });
  expect(outcomes(local).slice(-2)).toEqual(["closed", "process stopped"]);
});

test("an exit whose cleanup is unconfirmed is never reported as closed", async () => {
  const { open, read, source, target, local } = await shells();
  const first = await open();
  first.shell.stopResult = async () => false;
  first.shell.print("last words");
  first.shell.exit(0);
  expect(await read(first.id)).toEqual({
    state: "closing",
    output: "last words",
    reason: "exited",
    exitCode: 0,
    error: expect.stringContaining("not confirmed stopped"),
  });
  expect(outcomes(local).slice(-2)).toEqual(["exited", "stop unconfirmed"]);
  expect((await target.view()).sessions).toMatchObject([{ state: "closing" }]);
  // Closing instead of reading it out learns the same.
  const second = await open();
  second.shell.stopResult = async () => false;
  second.shell.exit(1);
  await source.sweep();
  expect((await source.tool(caller, { action: "close", id: second.id })).state).toBe("closing");
  expect(outcomes(local).slice(-2)).toEqual(["exited", "stop unconfirmed"]);
});

test("a peer's exit text is replaced by a fixed reason, by a read or a heartbeat", async () => {
  const { open, read, source, local, commands } = await shells();
  const free = "typed-secret from the peer";
  for (const learn of ["read", "heartbeat"]) {
    const { id } = await open();
    const exchange = commands.get("remote_shell_exchange")!;
    commands.set("remote_shell_exchange", async (args) => ({
      state: (args as { action: string }).action === "read" ? "closed" : "exited",
      reason: free,
      output: "",
    }));
    if (learn === "heartbeat") await source.sweep();
    const reply = await read(id);
    expect(reply).toMatchObject({ state: "closed", reason: "ended by the target" });
    expect(JSON.stringify(reply).includes("secret")).toBe(false);
    commands.set("remote_shell_exchange", exchange);
  }
  expect(outcomes(local)).toContain("ended by the target");
  expect(JSON.stringify(auditOf(local)).includes("secret")).toBe(false);
});

test("revoking a credential stops a request whose body is still arriving", async () => {
  const { source, local, launched } = await shells();
  const server = new AgentToolsServer(local, "127.0.0.1");
  server.setRemoteAccess(source);
  await server.start(0);
  clean.push(() => server.stop());
  const connect = (conversation: string) =>
    server.connection("env-1", "project-1", "host", "tab-1", undefined, conversation);
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "remote_shell", arguments: request },
  });
  for (const revoke of [
    () => server.revokeTab("env-1", "tab-1"),
    () => server.revokeEnvironment("env-1"),
    () => void connect("next-session"),
  ]) {
    const { url, token } = connect("test-tab-1");
    let finish = () => {};
    const authenticated = Promise.withResolvers<void>();
    const inner = server as unknown as {
      authenticate(request: unknown): Promise<unknown>;
    };
    const authenticate = inner.authenticate.bind(server);
    const watched = spyOn(inner, "authenticate").mockImplementation(async (incoming) => {
      const scope = await authenticate(incoming);
      setTimeout(() => authenticated.resolve(), 0);
      return scope;
    });
    const reply = fetch(url, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body.slice(0, 20)));
          finish = () => {
            controller.enqueue(new TextEncoder().encode(body.slice(20)));
            controller.close();
          };
        },
      }),
    });
    await authenticated.promise;
    watched.mockRestore();
    revoke();
    finish();
    const response = await reply;
    expect(response.status).toBe(401);
    await response.body?.cancel();
  }
  // Revoked later still, inside the tool call itself.
  const gone = { ...caller, live: () => false };
  expect((await source.tool(gone, request)).error).toContain("current conversation");
  expect(launched).toHaveLength(0);
});

test("a shell whose opening cannot be recorded is stopped and refused", async () => {
  const { source, target, remote, launched } = await shells();
  const record = remote.nodes.auditShell.bind(remote.nodes);
  const audit = spyOn(remote.nodes, "auditShell").mockImplementation((entry) => {
    if (entry.outcome === "opened") throw new Error("disk full");
    record(entry);
  });
  expect((await source.tool(caller, request)).error).toBeDefined();
  await waitForCondition(() => launched[0]!.stops === 1);
  expect((await target.view()).sessions).toHaveLength(0);
  audit.mockRestore();
});

test("policy changes are audited; without an audit only a tighter one is saved", async () => {
  const { target, remote } = await shells();
  expect(outcomes(remote)).toEqual(["policy always, 0 blocked"]);
  const audit = spyOn(remote.nodes, "auditShell").mockImplementation(() => {
    throw new Error("disk full");
  });
  await policy(target, "ask", ["bk_desk"]);
  expect(await target.view()).toMatchObject({ mode: "ask", disabled: ["bk_desk"] });
  await expect(policy(target, "always", ["bk_desk"])).rejects.toThrow("nothing changed");
  await expect(policy(target, "ask", [])).rejects.toThrow("nothing changed");
  expect(await target.view()).toMatchObject({ mode: "ask", disabled: ["bk_desk"] });
  audit.mockRestore();
});

test("shutdown stops every shell and tries an unconfirmed one again", async () => {
  const { open, target } = await shells();
  const { shell } = await open();
  shell.stopResult = async () => shell.stops > 1;
  await target.dispose();
  expect(shell.stops).toBe(2);
});

test("releasing a controller's link ends its shells there and keeps it attached", async () => {
  const { open, leaf, remote } = await shells();
  const { shell } = await open();
  const release = (endTrustedKey: boolean) =>
    leaf.releaseControllerLink({ controllerId: "bk_desk", endTrustedKey });
  expect(await release(false)).toEqual({ detached: false, keyTrusted: true });
  expect(shell.stops).toBe(0);
  expect(await release(true)).toEqual({ detached: false });
  expect(shell.stops).toBe(1);
  expect(outcomes(remote)).toContain("detached");
  expect(leaf.listControllers().map((entry) => String(entry.controllerId))).toEqual(["bk_desk"]);
  expect(leaf.shellController("bk_desk")).toBeUndefined();
});
