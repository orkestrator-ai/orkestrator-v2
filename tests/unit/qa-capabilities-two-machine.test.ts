import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { CapabilityLibrary } from "@orkestrator/protocol/capability-resources-api";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";

import {
  openTunnel,
  RemoteCapabilityRun,
  runOwned,
  skillCopiesScript,
  waitForTunnel,
  type ssh,
} from "../../scripts/two-node/capability-remote";
import {
  copiesMatchRevision,
  hasHandedOverPackage,
  runCapabilityQualification,
} from "../../scripts/two-node/capability-qualification";
import { SetupError } from "../../scripts/two-node/harness";
import { watchChild } from "../../scripts/two-node/owned-process";

const id = () => randomBytes(16).toString("hex");
const deadline = () => AbortSignal.timeout(5_000);

/** Execute the received script, with a lock stub since these fixture calls are serialized. */
const fakeSsh: typeof ssh = async (_host, command, input) => {
  if (command !== "bash -s") throw new Error("Unexpected command");
  const shell = "flock() { return 0; }\n";
  return (await runOwned("bash", ["-s"], { input: shell + input, timeoutMs: 5_000 })).toString();
};

test.each(["lost", "malformed"])(
  "%s allocation replies clean only the locally named run",
  async (reply) => {
    const sentinel = `/tmp/ork-capabilities-2m-${id()}`;
    const unexpected = path.join(sentinel, "different-run");
    const pidFile = path.join(unexpected, "backend.pid");
    await mkdir(unexpected, { recursive: true });
    await writeFile(pidFile, "leave this file alone");
    const run = new RemoteCapabilityRun("fixture", id(), async (...args) => {
      const result = await fakeSsh(...args);
      if (!result.trim().startsWith("/tmp/")) return result;
      if (reply === "lost") throw new SetupError("Connection closed after the allocation");
      return unexpected;
    });
    try {
      const errors: string[] = [];
      const status = await runCapabilityQualification(
        async (signal) => {
          await run.allocate(signal);
          return true;
        },
        async () => {
          expect(await run.cleanup(false)).toBe("removed");
        },
        (label) => errors.push(label),
      );
      expect(status).toBe(2);
      expect(errors).toEqual(["SETUP"]);
      expect(await run.cleanup(false)).toBe("absent");
      expect(await readFile(pidFile, "utf8")).toBe("leave this file alone");
    } finally {
      await run.cleanup(false);
      await rm(sentinel, { recursive: true });
    }
  },
);

test("cleanup refuses a run with a different owner before reading its PID file", async () => {
  const runId = id();
  const owner = new RemoteCapabilityRun("fixture", runId, fakeSsh);
  const other = new RemoteCapabilityRun("fixture", runId, fakeSsh);
  await owner.allocate();
  const pidFile = path.join(owner.root, "backend.pid");
  try {
    // A malformed PID would fail for the owner too. The foreign attempt must stop
    // at the earlier ownership check and leave the directory available to its owner.
    await writeFile(pidFile, "leave this file alone");
    await expect(other.cleanup(false)).rejects.toThrow("ownership could not be verified");
    expect(await readFile(pidFile, "utf8")).toBe("leave this file alone");
  } finally {
    await rm(pidFile, { force: true });
    await owner.cleanup(false);
  }
});

test("--keep removes the token, preserves the directory, and a missing capability home has no copies", async () => {
  const run = new RemoteCapabilityRun("fixture", id(), fakeSsh);
  await run.allocate();
  const token = path.join(run.root, "token");
  try {
    await writeFile(token, "fixture-token");
    expect(await run.run(skillCopiesScript("review"))).toBe("");
    expect(await run.cleanup(true)).toBe("kept");
    await expect(readFile(token)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await run.cleanup(false)).toBe("removed");
  } finally {
    await run.cleanup(false);
  }
});

test.each(["SSH lost", "worker still alive"])(
  "cleanup retries a transient failure and reports a persistent %s failure",
  async (message) => {
    let attempts = 0;
    const remote = new RemoteCapabilityRun("fixture", id(), async () => {
      attempts++;
      if (attempts === 3) return "removed";
      throw new SetupError(message);
    });
    expect(await remote.cleanup(false)).toBe("removed");
    expect(attempts).toBe(3);
    const broken = new RemoteCapabilityRun("fixture", id(), async () => {
      throw new SetupError(message);
    });
    const errors: string[] = [];
    expect(
      await runCapabilityQualification(
        async () => true,
        async () => {
          await broken.cleanup(false);
        },
        (label, error) => errors.push(`${label}: ${String(error)}`),
      ),
    ).toBe(1);
    expect(errors[0]).toContain(`fixture:${broken.root}`);
    expect(errors[0]).toContain(message);
  },
);

test("the cleanup script leaves recovery evidence if an owned session will not stop", async () => {
  const pid = fakePid(15);
  let refuseTermination = true;
  const remote = new RemoteCapabilityRun(
    "fixture",
    id(),
    async (host, command, input, ms, signal) => {
      let script = String(input);
      if (refuseTermination) {
        // Stub the whole liveness probe. Faking ps alone still launches awk
        // 43 times per attempt, risking the fake SSH deadline before KILL.
        script = script.replace(
          /^session_live\(\) \{[\s\S]*?^\}/m,
          `
worker_is_ours() { return 0; }
session_live() { [[ "$1" == "${pid}" ]]; }
kill() { printf '%s\\n' "$*" >>"$R/signal-attempts"; return 1; }
sleep() { :; }`,
        );
      }
      return fakeSsh(host, command, script, ms, signal);
    },
  );
  await remote.allocate();
  const pidFile = path.join(remote.root, "backend.pid");
  const token = path.join(remote.root, "token");
  try {
    await writeFile(pidFile, `${pid} 42\n`);
    await writeFile(token, "fixture-token");
    const cleanup = remote.cleanup(false);
    await expect(cleanup).rejects.toThrow(remote.root);
    await expect(cleanup).rejects.toThrow("remote backend session still exists");
    // Each attempt escalates TERM to KILL; the no-op sleep skips the waits
    // between them rather than letting the SSH deadline end the attempt.
    expect(
      (await readFile(path.join(remote.root, "signal-attempts"), "utf8")).trim().split("\n"),
    ).toEqual(
      Array(3)
        .fill([`-TERM -- -${pid}`, `-KILL -- -${pid}`])
        .flat(),
    );
    expect(await readFile(token, "utf8")).toBe("fixture-token");
  } finally {
    refuseTermination = false;
    await rm(pidFile, { force: true });
    await remote.cleanup(false);
  }
});

test.each([
  ["a live session is recognised and keeps its recovery evidence", "S", true],
  ["a zombie-only session is not live, so cleanup removes the run", "Z", false],
] as const)("the unmodified session probe: %s", async (_name, state, live) => {
  // The escalation test above stubs session_live whole. This one runs the real
  // ps/awk predicate once per attempt against a fake process table, with no
  // worker to signal, so it covers live-session recognition without escalation.
  const pid = fakePid(16);
  const other = fakePid(17);
  let fakeTable = true;
  const remote = new RemoteCapabilityRun(
    "fixture",
    id(),
    async (host, command, input, ms, signal) => {
      let script = String(input);
      if (fakeTable) {
        script = script.replace(
          "session_live() {",
          `
worker_is_ours() { return 1; }
ps() {
  [[ "$*" == "-eo sid=,stat=" ]] || return 1
  printf '%7s %s\\n' "${other}" S "${pid}" "${state}" "${pid}" Z
}
kill() { printf '%s\\n' "$*" >>"$R/signal-attempts"; return 1; }
session_live() {`,
        );
      }
      return fakeSsh(host, command, script, ms, signal);
    },
  );
  await remote.allocate();
  const pidFile = path.join(remote.root, "backend.pid");
  const token = path.join(remote.root, "token");
  try {
    await writeFile(pidFile, `${pid} 42\n`);
    await writeFile(token, "fixture-token");
    if (live) {
      await expect(remote.cleanup(false)).rejects.toThrow("remote backend session still exists");
      expect(await readFile(token, "utf8")).toBe("fixture-token");
      expect(await readFile(pidFile, "utf8")).toBe(`${pid} 42\n`);
    } else {
      expect(await remote.cleanup(false)).toBe("removed");
      await expect(readFile(token)).rejects.toMatchObject({ code: "ENOENT" });
    }
    // worker_is_ours is false, so nothing escalates.
    await expect(readFile(path.join(remote.root, "signal-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    fakeTable = false;
    await rm(pidFile, { force: true });
    await remote.cleanup(false);
  }
});

test("forward spawn errors reach cleanup with a nonzero exit, with multiplexing and backgrounding disabled", async () => {
  let args: string[] = [];
  const failures: string[] = [];
  const cleanup: string[] = [];
  expect(
    await runCapabilityQualification(
      async (signal) => {
        const tunnel = openTunnel(10001, 10002, "fixture", (argv) => {
          args = argv;
          return spawn("/nonexistent-orkestrator-ssh", [], { stdio: "ignore" });
        });
        try {
          await waitForTunnel(
            tunnel,
            (abort) =>
              new Promise((_, reject) => {
                abort.addEventListener("abort", () => reject(abort.reason), { once: true });
              }),
            signal,
          );
        } finally {
          await tunnel.stop();
          cleanup.push("forward");
        }
        return true;
      },
      async () => {
        cleanup.push("backends");
      },
      (label) => failures.push(label),
    ),
  ).toBe(2);
  expect(args).toEqual(
    expect.arrayContaining([
      "ControlPath=none",
      "ControlMaster=no",
      "ControlPersist=no",
      "ForkAfterAuthentication=no",
    ]),
  );
  expect(failures).toEqual(["SETUP"]);
  expect(cleanup).toEqual(["forward", "backends"]);
});

test.each([
  ["SIGINT", 130, "install"],
  ["SIGTERM", 143, "offline"],
  ["SIGHUP", 129, "offline"],
] as const)(
  "%s during %s exits at its signal status after one cleanup",
  async (signal, status, phase) => {
    const module = path.resolve(
      import.meta.dir,
      "../../scripts/two-node/capability-qualification.ts",
    );
    const script = `
    import { runCapabilityQualification } from ${JSON.stringify(module)};
    process.exitCode = await runCapabilityQualification(async (signal) => {
      // A real phase waits on SSH children and sockets, which keep the event
      // loop alive. An abort listener alone does not: with nothing referenced
      // Bun 1.5 ends the process (exit 13, unsettled top-level await) before
      // the signal arrives. Hold a referenced timer until the abort, the
      // stand-in for the phase's own work, and announce the phase only once
      // the listener is in place.
      const keepAlive = setInterval(() => {}, 60_000);
      try {
        const aborted = new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
        console.log(${JSON.stringify(phase)});
        await aborted;
      } finally {
        clearInterval(keepAlive);
      }
      return true;
    }, async () => console.log("cleaned"), () => {});
  `;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    const owned = watchChild(child);
    let sent = false;
    let output = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (!sent && output.includes(phase)) {
        sent = true;
        child.kill(signal);
      }
    });
    try {
      await expect(
        Promise.race([
          owned.done,
          new Promise<never>((_, reject) => {
            const timeout = deadline();
            timeout.addEventListener("abort", () => reject(timeout.reason), { once: true });
          }),
        ]),
      ).resolves.toMatchObject({ code: status });
      expect(output.trim().split("\n")).toEqual([phase, "cleaned"]);
    } finally {
      await owned.stop();
    }
  },
);

test("catch-up requires convergence of all copies; a middle-only or mixed snapshot is still pending", () => {
  for (const copies of [[], ["Version two."], ["Version two.", "Version three."]]) {
    expect(copiesMatchRevision(copies, "Version three.")).toBe(false);
  }
  expect(copiesMatchRevision(["Version three.", "Version three."], "Version three.")).toBe(true);
});

test("handover rejects stale digests or assignments even at epoch 2", () => {
  const expected = { id: "review", artifactDigest: "third", assignedSetupIds: ["my-setup", "qa"] };
  const library = (epoch: number, pkg: typeof expected) =>
    ({ epoch, packages: [pkg] }) as CapabilityLibrary;
  expect(hasHandedOverPackage(library(1, expected), expected)).toBe(false);
  expect(hasHandedOverPackage(library(2, { ...expected, artifactDigest: "first" }), expected)).toBe(
    false,
  );
  expect(
    hasHandedOverPackage(library(2, { ...expected, assignedSetupIds: ["my-setup"] }), expected),
  ).toBe(false);
  expect(
    hasHandedOverPackage(
      library(2, { ...expected, assignedSetupIds: ["qa", "my-setup"] }),
      expected,
    ),
  ).toBe(true);
});
