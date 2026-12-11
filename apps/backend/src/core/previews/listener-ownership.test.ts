import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createConnection, createServer, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";

import {
  LoopbackListenerOwnership,
  parseLsofPids,
  parseLsofListeners,
  parsePsAncestry,
  parseSsListeners,
  type ManagedProcessRoot,
} from "./listener-ownership.js";
import { CommandFailedError } from "../shell.js";

const PS = [
  "  100     1 Sun Oct 25 09:00:00 2026",
  "  200   100 Sun Oct 25 09:01:00 2026",
  "  300   200 Sun Oct 25 09:02:00 2026",
  "  400     1 Sun Oct 25 09:03:00 2026",
  "  500   400 Sun Oct 25 09:04:00 2026",
  "  600     1 Sun Oct 25 09:05:00 2026",
].join("\n");

function fakeHost(options: {
  listeners?: Record<number, number[]>;
  ps?: string;
  lsofError?: Error;
  psError?: Error;
  ss?: string;
  lsof?: string;
}) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const runCommand = async (command: string, args: string[]) => {
    calls.push({ command, args });
    if (command === "lsof") {
      if (options.lsofError) throw options.lsofError;
      if (options.lsof !== undefined) return { stdout: options.lsof };
      const port = Number(/TCP:(\d+)/.exec(args.join(" "))?.[1]);
      const pids = options.listeners?.[port] ?? [];
      if (pids.length === 0) throw new CommandFailedError("", { exitCode: 1 });
      return { stdout: pids.map((pid) => `p${pid}\nf12\ntIPv6\nn*:${port}\n`).join("") };
    }
    if (command === "ss") {
      if (options.ss === undefined) throw new CommandFailedError("", { executableMissing: true });
      return { stdout: options.ss };
    }
    if (options.psError) throw options.psError;
    return { stdout: options.ps ?? PS };
  };
  return { calls, runCommand };
}

function ownership(
  host: ReturnType<typeof fakeHost>,
  roots: ManagedProcessRoot[],
  platform: NodeJS.Platform = "darwin",
) {
  return new LoopbackListenerOwnership({
    roots: () => roots,
    runCommand: host.runCommand,
    platform,
    processCacheMs: 0,
  });
}

describe("listener ownership parsing", () => {
  test("reads ss listeners, including ones whose process is hidden", () => {
    expect(
      parseSsListeners(
        'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=300,fd=18),("node",pid=301,fd=18))\n',
      ),
    ).toEqual({ pids: [300, 301], anonymous: false });
    expect(parseSsListeners("LISTEN 0 511 127.0.0.1:3000 0.0.0.0:*\n")).toEqual({
      pids: [],
      anonymous: true,
    });
    expect(parseSsListeners("")).toEqual({ pids: [], anonymous: false });
  });

  test("filters local addresses and keeps dual-stack wildcard sockets", () => {
    const lsof =
      "p300\nf1\ntIPv4\nn127.0.0.1:3000\nf2\ntIPv6\nn[::1]:3000\np500\nf3\ntIPv4\nn192.168.1.2:3000\np600\nf4\ntIPv6\nn*:3000\n";
    expect(parseLsofListeners(lsof, "ipv4").pids).toEqual([300, 600]);
    expect(parseLsofListeners(lsof, "ipv6").pids).toEqual([300, 600]);
    const ss =
      'LISTEN 0 511 192.168.1.2:3000 0.0.0.0:* users:(("node",pid=500,fd=1))\nLISTEN 0 511 [::]:3000 [::]:* users:(("node",pid=600,fd=1))\n';
    expect(parseSsListeners(ss, "ipv4").pids).toEqual([600]);
    expect(parseSsListeners("LISTEN 0 511 192.168.1.2:3000 0.0.0.0:*\n")).toEqual({
      pids: [],
      anonymous: false,
    });
  });

  test("reads lsof process fields and ps ancestry", () => {
    expect(parseLsofPids("p12\nf4\np12\nf5\np40\n")).toEqual([12, 40]);
    const listed = parsePsAncestry(PS);
    expect(listed.get(300)).toEqual({ ppid: 200, started: "Sun Oct 25 09:02:00 2026" });
    expect(listed.size).toBe(6);
  });
});

describe("LoopbackListenerOwnership", () => {
  test("a listener under this environment's terminal is attributed to it", async () => {
    const host = fakeHost({ listeners: { 3000: [300] } });
    const result = await ownership(host, [{ environmentId: "a", pid: 100 }]).attribute(
      "a",
      3000,
      "ipv4",
    );
    expect(result.attribution).toBe("this-environment");
    // Only the registered port is looked up; never a range.
    expect(host.calls[0]).toEqual({
      command: "lsof",
      args: ["-nP", "-a", "-iTCP:3000", "-sTCP:LISTEN", "-Fpftn"],
    });
  });

  test("another environment's listener is reported as such, never as this one", async () => {
    const host = fakeHost({ listeners: { 3000: [500] } });
    const result = await ownership(host, [
      { environmentId: "a", pid: 100 },
      { environmentId: "b", pid: 400 },
    ]).attribute("a", 3000, "ipv4");
    expect(result.attribution).toBe("other-environment");
  });

  test("a listener with no backend-started ancestor is unattributed", async () => {
    const host = fakeHost({ listeners: { 3000: [600] } });
    const result = await ownership(host, [{ environmentId: "a", pid: 100 }]).attribute(
      "a",
      3000,
      "ipv6",
    );
    expect(result.attribution).toBe("unattributed");
    expect(host.calls[0]!.args).toContain("-iTCP:3000");
  });

  test("this environment sharing the port with a stranger has no single owner", async () => {
    const host = fakeHost({ listeners: { 3000: [300, 600] } });
    const result = await ownership(host, [{ environmentId: "a", pid: 100 }]).attribute(
      "a",
      3000,
      "ipv4",
    );
    expect(result.attribution).toBe("unattributed");
  });

  test("no listener is none; a missing lsof, a timeout or another platform is unchecked", async () => {
    expect((await ownership(fakeHost({}), []).attribute("a", 3000, "ipv4")).attribution).toBe(
      "none",
    );
    const missing = fakeHost({
      lsofError: new CommandFailedError("not found", { executableMissing: true }),
    });
    expect((await ownership(missing, []).attribute("a", 3000, "ipv4")).attribution).toBe(
      "unchecked",
    );
    const slow = fakeHost({ lsofError: new CommandFailedError("slow", { timedOut: true }) });
    expect((await ownership(slow, []).attribute("a", 3000, "ipv4")).attribution).toBe("unchecked");
    const psFails = fakeHost({ listeners: { 3000: [300] }, psError: new Error("ps") });
    expect((await ownership(psFails, []).attribute("a", 3000, "ipv4")).attribution).toBe(
      "unchecked",
    );
    const windows = fakeHost({ listeners: { 3000: [300] } });
    expect((await ownership(windows, [], "win32").attribute("a", 3000, "ipv4")).attribution).toBe(
      "unchecked",
    );
    expect(windows.calls).toEqual([]);
  });

  test("transient command failures can recover and counters count coalesced checks", async () => {
    for (const failure of ["lsofError", "psError"] as const) {
      const options: Parameters<typeof fakeHost>[0] = {
        listeners: { 3000: [300] },
        [failure]: new CommandFailedError("slow", { timedOut: true }),
      };
      const checker = ownership(fakeHost(options), [{ environmentId: "a", pid: 100 }]);
      const results = await Promise.all([
        checker.attribute("a", 3000, "ipv4"),
        checker.attribute("a", 3000, "ipv4"),
      ]);
      expect(results[0]).toEqual({ attribution: "unchecked", retryable: true });
      expect(checker.stats()).toEqual({ listenerChecks: 1, listenerUnchecked: 1 });
      delete options[failure];
      expect((await checker.attribute("a", 3000, "ipv4")).attribution).toBe("this-environment");
      expect(checker.stats()).toEqual({ listenerChecks: 2, listenerUnchecked: 1 });
    }
  });

  test("lsof nonzero exit with usable output still attributes its listeners", async () => {
    const host = fakeHost({
      lsofError: new CommandFailedError("partial listing", {
        exitCode: 1,
        stdout: "p300\nf1\ntIPv4\nn127.0.0.1:3000\n",
      }),
    });
    expect(
      (await ownership(host, [{ environmentId: "a", pid: 100 }]).attribute("a", 3000, "ipv4"))
        .attribution,
    ).toBe("this-environment");
  });

  test("another environment's unrelated interface listener is ignored", async () => {
    const host = fakeHost({
      lsof: "p300\nf1\ntIPv4\nn127.0.0.1:3000\np500\nf2\ntIPv4\nn192.168.1.2:3000\n",
    });
    expect(
      (
        await ownership(host, [
          { environmentId: "a", pid: 100 },
          { environmentId: "b", pid: 400 },
        ]).attribute("a", 3000, "ipv4")
      ).attribution,
    ).toBe("this-environment");
  });

  test("unsupported tools do not retry, while ss command failures do", async () => {
    const missing = new CommandFailedError("not found", { executableMissing: true });
    const checker = ownership(fakeHost({ lsofError: missing }), [], "linux");
    expect(await checker.attribute("a", 3000, "ipv4")).toEqual({
      attribution: "unchecked",
      retryable: false,
    });
    expect(checker.stats()).toEqual({ listenerChecks: 1, listenerUnchecked: 1 });
    const psMissing = ownership(fakeHost({ listeners: { 3000: [300] }, psError: missing }), []);
    expect(await psMissing.attribute("a", 3000, "ipv4")).toEqual({
      attribution: "unchecked",
      retryable: false,
    });
    const ssFails = new LoopbackListenerOwnership({
      roots: () => [],
      platform: "linux",
      runCommand: async (command) => {
        if (command === "lsof") throw missing;
        throw new CommandFailedError("timeout", { timedOut: true });
      },
    });
    expect(await ssFails.attribute("a", 3000, "ipv4")).toEqual({
      attribution: "unchecked",
      retryable: true,
    });
  });

  test("a Linux host without lsof falls back to ss for the one port", async () => {
    const missing = new CommandFailedError("not found", { executableMissing: true });
    const host = fakeHost({
      lsofError: missing,
      ss: 'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=300,fd=18))\n',
    });
    const checker = ownership(host, [{ environmentId: "a", pid: 100 }], "linux");
    expect((await checker.attribute("a", 3000, "ipv4")).attribution).toBe("this-environment");
    expect(host.calls.find((call) => call.command === "ss")?.args).toEqual([
      "-H",
      "-ltnp",
      "sport = :3000",
    ]);
    const hidden = fakeHost({ lsofError: missing, ss: "LISTEN 0 511 127.0.0.1:3000 0.0.0.0:*\n" });
    expect((await ownership(hidden, [], "linux").attribute("a", 3000, "ipv4")).attribution).toBe(
      "unattributed",
    );
    const nothing = fakeHost({ lsofError: missing, ss: "" });
    expect((await ownership(nothing, [], "linux").attribute("a", 3000, "ipv4")).attribution).toBe(
      "none",
    );
    const neither = fakeHost({ lsofError: missing });
    expect((await ownership(neither, [], "linux").attribute("a", 3000, "ipv4")).attribution).toBe(
      "unchecked",
    );
  });

  test("after one missing lsof, later checks go straight to ss and still check ownership", async () => {
    const missing = new CommandFailedError("not found", { executableMissing: true });
    const host = fakeHost({
      lsofError: missing,
      ss: 'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=300,fd=18))\n',
    });
    const checker = ownership(host, [{ environmentId: "a", pid: 100 }], "linux");
    for (let connection = 0; connection < 3; connection += 1) {
      expect((await checker.attribute("a", 3000, "ipv4")).attribution).toBe("this-environment");
    }
    expect(await checker.listenerPids(3000, "ipv4")).toEqual([300]);
    const spawned = (command: string) => host.calls.filter((call) => call.command === command);
    expect(spawned("lsof")).toHaveLength(1);
    expect(spawned("ss")).toHaveLength(4);
    // The ownership walk itself still runs for every connection.
    expect(spawned("ps").length).toBeGreaterThanOrEqual(3);
  });

  test("an lsof that failed for another reason is still tried next time", async () => {
    const host = fakeHost({ lsofError: new CommandFailedError("busy", { exitCode: 2 }) });
    const checker = ownership(host, [], "linux");
    await checker.attribute("a", 3000, "ipv4");
    await checker.attribute("a", 3000, "ipv4");
    expect(host.calls.filter((call) => call.command === "lsof")).toHaveLength(2);
  });

  test("a port lookup reports the sorted pids without listing processes", async () => {
    const host = fakeHost({ listeners: { 3000: [500, 300] } });
    const checker = ownership(host, []);
    expect(await checker.listenerPids(3000, "ipv4")).toEqual([300, 500]);
    expect(host.calls.map((call) => call.command)).toEqual(["lsof"]);
    expect(await checker.listenerPids(3001, "ipv4")).toEqual([]);
  });

  test("concurrent port lookups of one port and family share a command", async () => {
    const host = fakeHost({ listeners: { 3000: [300] } });
    const checker = ownership(host, []);
    const results = await Promise.all([
      checker.listenerPids(3000, "ipv4"),
      checker.listenerPids(3000, "ipv4"),
    ]);
    expect(results).toEqual([[300], [300]]);
    expect(host.calls).toHaveLength(1);
    await checker.listenerPids(3000, "ipv4");
    await checker.listenerPids(3000, "ipv6");
    expect(host.calls).toHaveLength(3);
  });

  test("a port lookup that cannot tell says so instead of reporting nobody", async () => {
    const missing = new CommandFailedError("not found", { executableMissing: true });
    const lookup = (host: ReturnType<typeof fakeHost>, platform: NodeJS.Platform = "darwin") =>
      ownership(host, [], platform).listenerPids(3000, "ipv4");
    expect(await lookup(fakeHost({ lsofError: missing }))).toBeNull();
    expect(
      await lookup(fakeHost({ lsofError: new CommandFailedError("slow", { timedOut: true }) })),
    ).toBeNull();
    expect(await lookup(fakeHost({ listeners: { 3000: [300] } }), "win32")).toBeNull();
    // A listener ss cannot name a process for could be anyone's.
    expect(
      await lookup(
        fakeHost({ lsofError: missing, ss: "LISTEN 0 511 127.0.0.1:3000 0.0.0.0:*\n" }),
        "linux",
      ),
    ).toBeNull();
    expect(
      await lookup(
        fakeHost({
          lsofError: missing,
          ss: 'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=300,fd=18))\n',
        }),
        "linux",
      ),
    ).toEqual([300]);
  });

  test("an attributed listener reports the pids a later lookup compares with", async () => {
    const host = fakeHost({ listeners: { 3000: [300, 200] } });
    const checker = ownership(host, [{ environmentId: "a", pid: 100 }]);
    expect(await checker.attribute("a", 3000, "ipv4")).toMatchObject({
      attribution: "this-environment",
      listenerPids: [200, 300],
    });
  });

  test("the process key changes when the listener restarts", async () => {
    const roots = [{ environmentId: "a", pid: 100 }];
    const first = await ownership(fakeHost({ listeners: { 3000: [300] } }), roots).attribute(
      "a",
      3000,
      "ipv4",
    );
    const restarted = await ownership(
      fakeHost({
        listeners: { 3000: [300] },
        ps: PS.replace("Sun Oct 25 09:02:00 2026", "Sun Oct 25 10:30:00 2026"),
      }),
      roots,
    ).attribute("a", 3000, "ipv4");
    const again = await ownership(fakeHost({ listeners: { 3000: [300] } }), roots).attribute(
      "a",
      3000,
      "ipv4",
    );
    if (
      first.attribution !== "this-environment" ||
      restarted.attribution !== "this-environment" ||
      again.attribution !== "this-environment"
    )
      throw new Error("expected attribution");
    expect(restarted.processKey).not.toBe(first.processKey);
    expect(again.processKey).toBe(first.processKey);
  });

  test("a listener newer than the shared process listing is looked up afresh", async () => {
    const options: Parameters<typeof fakeHost>[0] = { listeners: { 3000: [300] } };
    const host = fakeHost(options);
    const checker = new LoopbackListenerOwnership({
      roots: () => [{ environmentId: "a", pid: 100 }],
      runCommand: host.runCommand,
      platform: "darwin",
      processCacheMs: 60_000,
    });
    expect((await checker.attribute("a", 3000, "ipv4")).attribution).toBe("this-environment");
    // A dev server started a moment later, after the cached listing.
    options.listeners = { 3000: [300], 3001: [700] };
    options.ps = `${PS}\n  700   100 Sun Oct 25 09:06:00 2026`;
    expect((await checker.attribute("a", 3001, "ipv4")).attribution).toBe("this-environment");
    expect(host.calls.filter((call) => call.command === "ps")).toHaveLength(2);
    // A listener already in the listing reuses it.
    await checker.attribute("a", 3000, "ipv4");
    expect(host.calls.filter((call) => call.command === "ps")).toHaveLength(2);
  });

  test("concurrent checks of one port share a lookup", async () => {
    const host = fakeHost({ listeners: { 3000: [300] } });
    const checker = ownership(host, [{ environmentId: "a", pid: 100 }]);
    await Promise.all([checker.attribute("a", 3000, "ipv4"), checker.attribute("a", 3000, "ipv4")]);
    expect(host.calls.filter((call) => call.command === "lsof")).toHaveLength(1);
  });

  test("an attribution requested during an older check observes the new listener", async () => {
    const listeners = { 3000: [300] };
    const host = fakeHost({ listeners });
    const gate = Promise.withResolvers<void>();
    const checker = ownership(
      {
        calls: host.calls,
        runCommand: async (command, args) => {
          const result = await host.runCommand(command, args);
          if (command === "lsof") await gate.promise;
          return result;
        },
      },
      [
        { environmentId: "a", pid: 100 },
        { environmentId: "b", pid: 400 },
      ],
    );

    const earlier = checker.attribute("a", 3000, "ipv4");
    // The first lsof call has captured pid 300. Let its joining window close.
    await Promise.resolve();
    listeners[3000] = [500];
    const later = checker.attribute("a", 3000, "ipv4");
    gate.resolve();

    const [before, after] = await Promise.all([earlier, later]);
    expect(before.attribution).toBe("this-environment");
    expect(after.attribution).toBe("other-environment");
    expect(host.calls.filter((call) => call.command === "lsof")).toHaveLength(2);
  });
});

// Real lsof and ps on this host: a child process listening on a free port is
// attributed through its real parent chain.
const realHost = process.platform === "darwin" || process.platform === "linux";
describe.skipIf(!realHost)("LoopbackListenerOwnership on this host", () => {
  let child: ChildProcess | null = null;
  let otherChild: ChildProcess | null = null;
  afterEach(() => {
    // The whole group: dash does not exec the last command, so the server can
    // be the shell's child rather than the shell itself.
    for (const listener of [child, otherChild]) {
      if (!listener?.pid) continue;
      try {
        process.kill(-listener.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    child = null;
    otherChild = null;
  });

  async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  test.each(["127.0.0.1", "::"])(
    "attributes a real %s listener and refuses another environment",
    async (host) => {
      // A shell (the "terminal") starting a server, as a dev server runs in one.
      // The server takes its own port and reports it: probing a port on
      // 127.0.0.1 and binding it here afterwards left a gap another worker could
      // fill, and the probe never checked `::` (flake 1410).
      child = spawn(
        "/bin/sh",
        [
          "-c",
          `"${process.execPath}" -e 'require("node:net").createServer().listen({port:0,host:"${host}",ipv6Only:false}, function () { console.log(this.address().port) })'`,
        ],
        { detached: true, stdio: ["ignore", "pipe", "inherit"] },
      );
      const port = await new Promise<number>((resolve, reject) => {
        child!.stdout!.once("data", (data) => resolve(Number(String(data).trim())));
        child!.once("exit", (code) => reject(new Error(`listener exited ${code}`)));
      });
      expect(port).toBeGreaterThan(0);
      // Prove the IPv6 wildcard really accepts the chosen IPv4 preview address.
      const connection = createConnection({ host: "127.0.0.1", port });
      await new Promise<void>((resolve, reject) => {
        connection.once("connect", resolve);
        connection.once("error", reject);
      });
      connection.destroy();
      const roots: ManagedProcessRoot[] = [{ environmentId: "a", pid: child.pid! }];
      const checker = new LoopbackListenerOwnership({ roots: () => roots, processCacheMs: 0 });
      const mine = await checker.attribute("a", port, "ipv4");
      // A host with neither lsof nor ss cannot run the check, and says so.
      if (!Bun.which("lsof") && !Bun.which("ss")) {
        expect(mine.attribution).toBe("unchecked");
        return;
      }
      expect(mine.attribution).toBe("this-environment");
      expect((await checker.attribute("b", port, "ipv4")).attribution).toBe("other-environment");
      roots.length = 0;
      expect((await checker.attribute("a", port, "ipv4")).attribution).toBe("unattributed");
      expect((await checker.attribute("a", await freePort(), "ipv4")).attribution).toBe("none");
    },
    20_000,
  );
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === "IPv4" && !address.internal)?.address;
  test.skipIf(!lan)(
    "same-port listeners on loopback and a different interface keep distinct owners",
    async () => {
      async function listen(host: string, port: number) {
        const child = spawn(
          process.execPath,
          [
            "-e",
            `require("node:net").createServer().listen({host:${JSON.stringify(host)},port:${port}},function(){console.log(this.address().port)})`,
          ],
          { detached: true, stdio: ["ignore", "pipe", "inherit"] },
        );
        const bound = await new Promise<number>((resolve, reject) => {
          child.stdout!.once("data", (data) => resolve(Number(String(data).trim())));
          child.once("exit", (code) => reject(new Error(`listener exited ${code}`)));
        });
        return { child, port: bound };
      }
      const local = await listen("127.0.0.1", 0);
      child = local.child;
      const remote = await listen(lan!, local.port);
      otherChild = remote.child;
      const checker = new LoopbackListenerOwnership({
        roots: () => [
          { environmentId: "a", pid: child!.pid! },
          { environmentId: "b", pid: otherChild!.pid! },
        ],
      });
      if (!Bun.which("lsof") && !Bun.which("ss")) return;
      expect((await checker.attribute("a", local.port, "ipv4")).attribution).toBe(
        "this-environment",
      );
      expect((await checker.attribute("b", local.port, "ipv4")).attribution).toBe(
        "other-environment",
      );
    },
    20_000,
  );
});
