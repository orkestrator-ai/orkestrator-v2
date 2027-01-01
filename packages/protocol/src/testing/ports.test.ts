import { afterEach, describe, expect, test } from "bun:test";
import { createServer, Socket, type Server } from "node:net";
import path from "node:path";
import {
  claimLoopbackPort,
  FORBIDDEN_PORTS,
  freeLoopbackPort,
  freeLoopbackPorts,
  isAddressInUseError,
  listenEphemeral,
  LOOPBACK_PORT_RANGE,
  loopbackPortProbe,
  releaseLoopbackPorts,
  retryOnAddressInUse,
  type EphemeralListener,
  type LoopbackPortProbe,
} from "./ports.js";

const held: Array<EphemeralListener<Server>> = [];
const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await Promise.all(held.splice(0).map((listener) => listener.close()));
  await releaseLoopbackPorts();
});

async function hold(): Promise<number> {
  const listener = await listenEphemeral();
  held.push(listener);
  return listener.port;
}

/** Binds a fresh node `net` server on `port`, rejecting with the real listen error. */
async function bindNet(port: number): Promise<number> {
  const listener = await new Promise<EphemeralListener<Server>>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve({
        server,
        port: address.port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
  held.push(listener);
  return listener.port;
}

describe("listenEphemeral", () => {
  test("keeps the chosen port bound until closed", async () => {
    const listener = await listenEphemeral();
    held.push(listener);
    expect(listener.port).toBeGreaterThan(0);
    expect(listener.server.listening).toBe(true);
    await expect(bindNet(listener.port)).rejects.toMatchObject({ code: "EADDRINUSE" });
  });
});

describe("retryOnAddressInUse", () => {
  test("a held port fails the first attempt and a fresh port succeeds on the retry", async () => {
    const taken = await hold();
    const tried: number[] = [];
    const port = await retryOnAddressInUse(async (attempt) => {
      const candidate = attempt === 1 ? taken : 0;
      tried.push(candidate);
      return bindNet(candidate);
    });
    expect(tried).toEqual([taken, 0]);
    expect(port).not.toBe(taken);
  });

  test("retries Bun.serve's EADDRINUSE as well", async () => {
    const taken = await hold();
    let calls = 0;
    const server = await retryOnAddressInUse(async (attempt) => {
      calls += 1;
      return Bun.serve({
        hostname: "127.0.0.1",
        port: attempt === 1 ? taken : 0,
        fetch: () => new Response("ok"),
      });
    });
    closers.push(() => server.stop(true));
    expect(calls).toBe(2);
    expect(server.port).not.toBe(taken);
  });

  test("does not retry any other error", async () => {
    let calls = 0;
    const failure = Object.assign(new Error("permission denied"), { code: "EACCES" });
    await expect(
      retryOnAddressInUse(async () => {
        calls += 1;
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(calls).toBe(1);
  });

  test("rethrows the last EADDRINUSE once the attempts are spent", async () => {
    const taken = await hold();
    let calls = 0;
    await expect(
      retryOnAddressInUse(
        async () => {
          calls += 1;
          return bindNet(taken);
        },
        { attempts: 3 },
      ),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(calls).toBe(3);
  });

  test("refuses fewer than one attempt", async () => {
    await expect(retryOnAddressInUse(async () => 1, { attempts: 0 })).rejects.toThrow(RangeError);
  });
});

describe("isAddressInUseError", () => {
  test.each([
    [{ code: "EADDRINUSE" }, true],
    [new Error("listen EADDRINUSE: address already in use 127.0.0.1:4000"), true],
    [new Error("Failed to start server. Is port 4000 in use?"), true],
    [Object.assign(new Error("denied"), { code: "EACCES" }), false],
    [new Error("port 4000 is fine"), false],
    ["EADDRINUSE", false],
    [null, false],
  ])("%p -> %p", (error, expected) => {
    expect(isAddressInUseError(error)).toBe(expected);
  });
});

/** A probe that offers `candidates` in order and records every claim. */
function scriptedProbe(candidates: number[], taken: ReadonlySet<number> = new Set()) {
  const claimed: number[] = [];
  const released: number[] = [];
  let next = 0;
  const probe: LoopbackPortProbe = {
    candidate: () => candidates[next++ % candidates.length]!,
    claim: async (port) => {
      claimed.push(port);
      if (taken.has(port)) return null;
      return async () => {
        released.push(port);
      };
    },
  };
  return { probe, claimed, released };
}

describe("freeLoopbackPorts", () => {
  test("never touches a production port, and skips taken and repeated ones", async () => {
    const { probe, claimed, released } = scriptedProbe(
      [34121, 34122, 45507, 21000, 21000, 21001, 21002],
      new Set([21001]),
    );
    expect(await freeLoopbackPorts(2, probe)).toEqual([21000, 21002]);
    expect(claimed).toEqual([21000, 21001, 21002]);
    // Chosen ports stay claimed until the caller is done with them.
    expect(released).toEqual([]);
    await releaseLoopbackPorts([21002, 21002]);
    expect(released).toEqual([21002]);
    // Only the released one can be handed out again.
    const again = scriptedProbe([21000, 21002]);
    expect(await freeLoopbackPorts(1, again.probe)).toEqual([21002]);
    expect(again.claimed).toEqual([21002]);
    await releaseLoopbackPorts([21002]);
    expect(again.released).toEqual([21002]);
    expect(released).toEqual([21002]);
    await releaseLoopbackPorts();
    expect(released).toEqual([21002, 21000]);
  });

  test("gives up, claiming nothing, when only production ports are offered", async () => {
    const { probe, claimed } = scriptedProbe([...FORBIDDEN_PORTS]);
    await expect(freeLoopbackPorts(1, probe, 30)).rejects.toThrow(
      "No free loopback ports outside the production ports",
    );
    expect(claimed).toEqual([]);
  });

  test("releases what it claimed when it cannot find enough ports", async () => {
    const { probe, released } = scriptedProbe([22000, 34121]);
    await expect(freeLoopbackPorts(2, probe, 10)).rejects.toThrow();
    expect(released).toEqual([22000]);
  });

  test("draws candidates outside the system's, the environments' and the production ports", () => {
    expect(LOOPBACK_PORT_RANGE.first).toBeGreaterThanOrEqual(32_000);
    expect(LOOPBACK_PORT_RANGE.last).toBeLessThan(32_768);
    for (let index = 0; index < 1_000; index++) {
      const port = loopbackPortProbe.candidate();
      expect(port).toBeGreaterThanOrEqual(LOOPBACK_PORT_RANGE.first);
      expect(port).toBeLessThanOrEqual(LOOPBACK_PORT_RANGE.last);
    }
  });

  test("a claimed port can be bound by its server, but not claimed again", async () => {
    const port = await freeLoopbackPort();
    expect(await loopbackPortProbe.claim(port)).toBeNull();
    expect(await bindNet(port)).toBe(port);
  });

  // Another run may claim a released port before this test does, so it asks for
  // any one of 16: all of them taken at once means the sockets were not closed.
  test("releasing closes the sockets that held the claims", async () => {
    const ports = await freeLoopbackPorts(16);
    await releaseLoopbackPorts(ports);
    const claimedAgain = await Promise.all(ports.map((port) => loopbackPortProbe.claim(port)));
    const releases = claimedAgain.filter((release) => release !== null);
    await Promise.all(releases.map((release) => release()));
    expect(releases.length).toBeGreaterThan(0);
  });

  test.each(["127.0.0.1", "0.0.0.0"])("refuses a port a server on %s holds", async (host) => {
    const port = await freeLoopbackPort();
    const server = createServer();
    closers.push(() => new Promise<void>((done) => server.close(() => done())));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    await releaseLoopbackPorts([port]);
    expect(await loopbackPortProbe.claim(port)).toBeNull();
  });

  describe("when 127.0.0.1 can be bound beside another listener, as on macOS", () => {
    /** Claims `port` with a bind check that always passes and a recorded stand-in for the UDP claim. */
    async function claimBesideListener(port: number, open?: (port: number) => Socket) {
      const released: number[] = [];
      const outcome = await claimLoopbackPort(port, {
        claimUdp: async () => async () => {
          released.push(port);
        },
        canBind: async () => true,
        ...(open ? { connect: open } : {}),
      }).then(
        (release) => (release ? "claimed" : "taken"),
        (error: unknown) => error,
      );
      return { outcome, released };
    }

    /** A connection attempt that ends in `event` and never reaches the network. */
    const endsIn =
      (event: "error" | "timeout", ...args: unknown[]) =>
      () => {
        const socket = new Socket();
        queueMicrotask(() => socket.emit(event, ...args));
        return socket;
      };

    test("refuses a port that a server on every address answers on", async () => {
      const listener = await listenEphemeral(createServer(), "0.0.0.0");
      held.push(listener);
      expect(await claimBesideListener(listener.port)).toEqual({
        outcome: "taken",
        released: [listener.port],
      });
    });

    test("claims a port that refuses the connection", async () => {
      // Claimed for real, so that nothing else starts listening on it.
      const port = await freeLoopbackPort();
      expect(await claimBesideListener(port)).toEqual({ outcome: "claimed", released: [] });
    });

    test("refuses a port that neither accepts nor refuses in time", async () => {
      expect(await claimBesideListener(21_000, endsIn("timeout"))).toEqual({
        outcome: "taken",
        released: [21_000],
      });
    });

    test.each(["EADDRNOTAVAIL", "EACCES"])(
      "passes on %s, which does not show the port is free",
      async (code) => {
        const failure = Object.assign(new Error(`connect ${code}`), { code });
        const { outcome, released } = await claimBesideListener(21_000, endsIn("error", failure));
        expect(outcome).toBe(failure);
        expect(released).toEqual([21_000]);
      },
    );
  });

  // 96 unclaimed random picks out of 768 would repeat about six times. Each
  // process holds its ports until all have answered.
  test("processes that pick at the same time get different ports", async () => {
    const script = `
      const { freeLoopbackPorts } = await import(${JSON.stringify(path.join(import.meta.dir, "ports.ts"))});
      console.log(JSON.stringify(await freeLoopbackPorts(16)));
      await Bun.stdin.text();
    `;
    const runs = Array.from({ length: 6 }, () =>
      Bun.spawn([process.execPath, "-e", script], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      }),
    );
    closers.push(async () => {
      for (const run of runs) run.kill();
      await Promise.all(runs.map((run) => run.exited));
    });
    const picks = await Promise.all(
      runs.map(async (run) => {
        let output = "";
        for await (const chunk of run.stdout.pipeThrough(new TextDecoderStream())) {
          output += chunk;
          if (output.includes("\n")) break;
        }
        return JSON.parse(output) as number[];
      }),
    );
    expect(picks.flat()).toHaveLength(6 * 16);
    expect(new Set(picks.flat()).size).toBe(6 * 16);
  });
});
