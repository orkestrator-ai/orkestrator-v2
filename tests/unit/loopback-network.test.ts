import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { LOOPBACK_PORT_RANGE } from "@orkestrator/protocol/testing/ports";
import {
  HOST_NETWORK_ENV,
  REVIEW_VALIDATION_ENV,
  canIsolateNetwork,
  classifyIsolationProbe,
  loopbackNamespacePlan,
  parseLoopbackArgs,
  portsToAssign,
  probeNetworkIsolation,
} from "../../scripts/loopback-network";

const root = path.resolve(import.meta.dir, "../..");
const script = path.join(root, "scripts/loopback-network.ts");
const PRIVATE_NETWORK_NOTICE =
  "[loopback-network] running in a private loopback-only network namespace";
const command = ["bunx", "playwright", "test", "--config", "e2e/playwright.config.ts"];

describe("loopbackNamespacePlan", () => {
  test("wraps the command in an unprivileged user and network namespace on Linux", () => {
    const plan = loopbackNamespacePlan(command, {
      platform: "linux",
      env: {},
      probe: () => ({ ok: true }),
    });
    expect(plan.isolated).toBe(true);
    expect(plan.command).toBe("unshare");
    expect(plan.args).toEqual([
      "--user",
      "--map-root-user",
      "--net",
      "sh",
      "-c",
      'ip link set lo up && exec "$@"',
      "sh",
      ...command,
    ]);
  });

  test("gives the command the caller's own ids back when asked", () => {
    const plan = loopbackNamespacePlan(command, {
      platform: "linux",
      env: {},
      probe: () => ({ ok: true }),
      user: { uid: 1234, gid: 5678 },
    });
    expect(plan.args.slice(6)).toEqual([
      "sh",
      "unshare",
      "--user",
      "--map-user=1234",
      "--map-group=5678",
      ...command,
    ]);
  });

  test("runs the command as it is where the host cannot isolate it, and says why", () => {
    const plan = loopbackNamespacePlan(command, {
      platform: "linux",
      env: {},
      probe: () => ({ ok: false, reason: "`ip` (iproute2) is not installed" }),
    });
    expect(plan).toMatchObject({ command: "bunx", args: command.slice(1), isolated: false });
    expect(plan.reason).toBe("`ip` (iproute2) is not installed");
  });

  test("leaves other platforms on the host network without a notice or a probe", () => {
    const plan = loopbackNamespacePlan(command, {
      platform: "darwin",
      env: {},
      probe: () => {
        throw new Error("probed");
      },
    });
    expect(plan).toEqual({ command: "bunx", args: command.slice(1), isolated: false });
  });

  test("the opt-out keeps the host network without probing", () => {
    const plan = loopbackNamespacePlan(command, {
      platform: "linux",
      env: { [HOST_NETWORK_ENV]: "1" },
      probe: () => {
        throw new Error("probed");
      },
    });
    expect(plan.isolated).toBe(false);
    expect(plan.reason).toBe(`${HOST_NETWORK_ENV}=1`);
  });

  test("refuses an empty command", () => {
    expect(() =>
      loopbackNamespacePlan([], { platform: "linux", env: {}, probe: () => ({ ok: true }) }),
    ).toThrow("Usage");
  });
});

describe("classifyIsolationProbe", () => {
  test("a clean exit isolates", () => {
    expect(classifyIsolationProbe({ status: 0, stderr: "" })).toEqual({ ok: true });
  });

  test("names the missing prerequisite", () => {
    const missingUnshare = Object.assign(new Error("spawnSync unshare ENOENT"), { code: "ENOENT" });
    expect(classifyIsolationProbe({ status: null, error: missingUnshare })).toEqual({
      ok: false,
      reason: "`unshare` is not installed",
    });
    // util-linux's own message when `ip` is missing.
    expect(
      classifyIsolationProbe({
        status: 127,
        stderr: "unshare: failed to execute ip: No such file or directory\n",
      }),
    ).toEqual({ ok: false, reason: "`ip` (iproute2) is not installed" });
  });

  test("passes the kernel's refusal through, bounded to one line", () => {
    const refused = classifyIsolationProbe({
      status: 1,
      stderr: `unshare: unshare failed: Operation not permitted\n${"x".repeat(500)}`,
    });
    expect(refused).toEqual({
      ok: false,
      reason:
        "this host refused an unprivileged user and network namespace (unshare: unshare failed: Operation not permitted)",
    });
    const long = classifyIsolationProbe({ status: 2, stderr: "y".repeat(500) });
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.reason.length).toBeLessThan(260);
    expect(classifyIsolationProbe({ status: 1, stderr: "" })).toEqual({
      ok: false,
      reason: "this host refused an unprivileged user and network namespace (exit 1)",
    });
  });

  test("a probe that times out does not isolate", () => {
    const timedOut = Object.assign(new Error("spawnSync unshare ETIMEDOUT"), { code: "ETIMEDOUT" });
    expect(classifyIsolationProbe({ status: null, error: timedOut })).toEqual({
      ok: false,
      reason: "the namespace probe did not finish within 5 s",
    });
    expect(classifyIsolationProbe({ status: null, error: timedOut, signal: "SIGTERM" })).toEqual({
      ok: false,
      reason: "the namespace probe did not finish within 5 s",
    });
  });

  test("names non-timeout spawn failures", () => {
    const denied = Object.assign(new Error("spawnSync unshare EACCES"), { code: "EACCES" });
    expect(classifyIsolationProbe({ status: null, error: denied })).toEqual({
      ok: false,
      reason: "the namespace probe failed (EACCES)",
    });
  });

  test("names terminating signals without assuming a timeout", () => {
    for (const signal of ["SIGSYS", "SIGKILL"] as const) {
      expect(classifyIsolationProbe({ status: null, signal })).toEqual({
        ok: false,
        reason: `the namespace probe was terminated by ${signal}`,
      });
    }
  });
});

// Review validation on the host network failed before any test ran when port
// 1422 was already taken (another checkout's fixture server, a dev server).
describe("a review validation run's own port", () => {
  test("reads repeatable --free-port options ahead of the command", () => {
    expect(
      parseLoopbackArgs(["--free-port", "A_PORT", "--free-port", "B_PORT", "--", ...command]),
    ).toEqual({ freePorts: ["A_PORT", "B_PORT"], callerUser: false, command });
    expect(parseLoopbackArgs(["--caller-user", "--free-port", "A_PORT", "--", ...command])).toEqual(
      { freePorts: ["A_PORT"], callerUser: true, command },
    );
    const plain = { freePorts: [], callerUser: false, command };
    expect(parseLoopbackArgs(["--", ...command])).toEqual(plain);
    expect(parseLoopbackArgs(command)).toEqual(plain);
    expect(() => parseLoopbackArgs(["--free-port", "--", ...command])).toThrow(
      "--free-port needs an environment variable name",
    );
  });

  test("assigns ports only to review validation on the host network, never over a chosen one", () => {
    const review = { [REVIEW_VALIDATION_ENV]: "1" };
    expect(portsToAssign(["A_PORT", "A_PORT"], { isolated: false, env: review })).toEqual([
      "A_PORT",
    ]);
    // A private namespace has every port free.
    expect(portsToAssign(["A_PORT"], { isolated: true, env: review })).toEqual([]);
    // A person's run keeps the default so it can reuse a server left running.
    expect(portsToAssign(["A_PORT"], { isolated: false, env: {} })).toEqual([]);
    expect(
      portsToAssign(["A_PORT"], { isolated: false, env: { ...review, A_PORT: "5000" } }),
    ).toEqual([]);
  });

  test("the script sets the variable for the command it runs", () => {
    const result = spawnSync(
      "bun",
      [script, "--free-port", "ORK_TEST_FREE_PORT", "--", "sh", "-c", 'echo "$ORK_TEST_FREE_PORT"'],
      {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          [HOST_NETWORK_ENV]: "1",
          [REVIEW_VALIDATION_ENV]: "1",
          ORK_TEST_FREE_PORT: "",
        },
      },
    );
    expect(result.status).toBe(0);
    const port = Number(result.stdout.trim());
    // Outside the range the system hands to every other program (flake 11155).
    expect(port).toBeGreaterThanOrEqual(LOOPBACK_PORT_RANGE.first);
    expect(port).toBeLessThanOrEqual(LOOPBACK_PORT_RANGE.last);
    expect(result.stderr).toContain(
      `[loopback-network] review validation: ORK_TEST_FREE_PORT=${port} for this run`,
    );
  });
});

describe("the loopback-network script", () => {
  test.skipIf(process.platform !== "linux")(
    "prints the fallback cause and runs the command",
    () => {
      const bin = mkdtempSync(path.join(tmpdir(), "ork-loopback-fallback-"));
      try {
        const unshare = path.join(bin, "unshare");
        writeFileSync(
          unshare,
          "#!/bin/sh\nprintf 'unshare: unshare failed: Operation not permitted\\n' >&2\nexit 1\n",
        );
        chmodSync(unshare, 0o700);
        const result = spawnSync(
          process.execPath,
          [script, "--", process.execPath, "-e", "process.exit(7)"],
          {
            encoding: "utf8",
            timeout: 10_000,
            env: { ...process.env, PATH: bin, [HOST_NETWORK_ENV]: "" },
          },
        );
        expect(result.status).toBe(7);
        expect(result.stderr).toContain(
          "[loopback-network] running on the host network (this host refused an unprivileged user and network namespace (unshare: unshare failed: Operation not permitted))",
        );
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    },
    15_000,
  );

  test("passes the command's exit status through", () => {
    const result = spawnSync("bun", [script, "--", "sh", "-c", "exit 7"], { encoding: "utf8" });
    expect(result.status).toBe(7);
  });

  test.skipIf(process.platform !== "linux" || !canIsolateNetwork())(
    "gives the command a raised loopback and no other interface",
    () => {
      const result = spawnSync(
        "bun",
        [script, "--", "sh", "-c", "ip -o link | cut -d: -f2 | tr -d ' '; ip -o addr show lo"],
        { encoding: "utf8", env: { ...process.env, [HOST_NETWORK_ENV]: "" } },
      );
      expect(result.status).toBe(0);
      const [interfaces, ...addresses] = result.stdout.trim().split("\n");
      expect(interfaces).toBe("lo");
      expect(addresses.join("\n")).toContain("127.0.0.1");
    },
  );

  // A host can allow the first namespace and refuse the nested one, and the
  // wrapper then uses the host network, so this asks for both.
  test.skipIf(
    process.platform !== "linux" ||
      !probeNetworkIsolation({ uid: process.getuid!(), gid: process.getgid!() }).ok,
  )("--caller-user keeps the caller's uid and gid on the private network", () => {
    // Some kernels put their own fallback tunnels (tunl0, sit0), all down, in
    // every new namespace, so the count to expect is a fresh namespace's own.
    const fresh = spawnSync(
      "unshare",
      ["--user", "--map-root-user", "--net", "sh", "-c", "ip -o link | wc -l"],
      { encoding: "utf8" },
    );
    expect(fresh.status).toBe(0);
    const result = spawnSync(
      "bun",
      [
        script,
        "--caller-user",
        "--",
        "sh",
        "-c",
        "id -u; id -g; ip -o link | wc -l; ip -o link show up | cut -d: -f2",
      ],
      { encoding: "utf8", env: { ...process.env, [HOST_NETWORK_ENV]: "" } },
    );
    expect(result.status).toBe(0);
    // These interfaces alone would also describe a loopback-only host.
    expect(result.stderr).toContain(PRIVATE_NETWORK_NOTICE);
    // Nothing of the host's is there, and loopback is the only one up.
    expect(result.stdout.split("\n").map((line) => line.trim())).toEqual([
      String(process.getuid!()),
      String(process.getgid!()),
      fresh.stdout.trim(),
      "lo",
      "",
    ]);
  });

  test.skipIf(process.platform !== "linux")(
    "--caller-user runs on the host network when only the nested namespace is refused",
    () => {
      const bin = mkdtempSync(path.join(tmpdir(), "ork-loopback-nested-"));
      try {
        // Allows the outer namespace and refuses the one that restores the ids.
        writeFileSync(
          path.join(bin, "unshare"),
          `#!/bin/sh
case "$*" in
  *--map-user=*) printf 'unshare: unshare failed: Operation not permitted\\n' >&2; exit 1 ;;
esac
exit 0
`,
          { mode: 0o700 },
        );
        const run = (...options: string[]) =>
          spawnSync(
            process.execPath,
            [script, ...options, "--", process.execPath, "-e", "process.exit(7)"],
            {
              encoding: "utf8",
              timeout: 10_000,
              env: { ...process.env, PATH: bin, [HOST_NETWORK_ENV]: "" },
            },
          );
        expect(run().stderr).toContain(PRIVATE_NETWORK_NOTICE);
        const refused = run("--caller-user");
        expect(refused.status).toBe(7);
        expect(refused.stderr).not.toContain(PRIVATE_NETWORK_NOTICE);
        expect(refused.stderr).toContain(
          "[loopback-network] running on the host network (this host refused an unprivileged user and network namespace (unshare: unshare failed: Operation not permitted))",
        );
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    },
    15_000,
  );
});

describe("loopback wrapper failure and signal paths", () => {
  test("reports spawn failure as exit 127", () => {
    const result = spawnSync("bun", [script, "--", "/nonexistent-orkestrator-test-command"], {
      encoding: "utf8",
      env: { ...process.env, [HOST_NETWORK_ENV]: "1" },
    });
    expect(result.status).toBe(127);
    expect(result.stderr).toContain("[loopback-network]");
  });

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    test.skipIf(process.platform === "win32")(`forwards and re-raises ${signal}`, async () => {
      // This child is created by this test; readiness proves the forwarding handlers are installed.
      const wrapper = spawn(
        "bun",
        [
          script,
          "--",
          process.execPath,
          "-e",
          // The handler writes synchronously: it re-raises the signal at once,
          // so a buffered write could die with the process.
          `process.on("${signal}", () => { require("node:fs").writeSync(1, "forwarded\\n"); process.removeAllListeners("${signal}"); process.kill(process.pid, "${signal}"); }); console.log("ready"); setInterval(() => {}, 1000);`,
        ],
        {
          env: { ...process.env, [HOST_NETWORK_ENV]: "1" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      // "close", not "exit": the child's `forwarded` line travels on the stdout
      // pipe, which is read independently of the process exit. Only "close"
      // follows the end of both, so the output is complete once it fires.
      const exited = new Promise<{ code: number | null; signal: string | null }>(
        (resolve, reject) => {
          wrapper.on("error", reject);
          wrapper.on("close", (code, signal) => resolve({ code, signal }));
        },
      );
      try {
        // Wait for the readiness line itself. An early wrapper exit fails the
        // wait at once; otherwise the test's budget is only the hang watchdog.
        await new Promise<void>((resolve, reject) => {
          wrapper.stdout!.on("data", (chunk) => {
            output += chunk.toString();
            if (output.includes("ready")) resolve();
          });
          void exited.then(() => reject(new Error("wrapper exited before the child was ready")));
        });
        wrapper.kill(signal);
        const result = await exited;
        expect(output).toContain("forwarded");
        expect(result).toEqual({ code: null, signal });
      } finally {
        if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill("SIGTERM");
      }
    });
  }
});

test("retries a chosen port taken before the suite binds", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ork-port-race-"));
  try {
    const fixture = path.join(dir, "race.cjs");
    writeFileSync(
      fixture,
      `
const net = require('node:net');
const fs = require('node:fs');
const marker = ${JSON.stringify(path.join(dir, "attempt"))};
const port = Number(process.env.ORK_TEST_FREE_PORT);
if (!fs.existsSync(marker)) {
 fs.writeFileSync(marker, String(port));
 const competitor = net.createServer().listen(port, '127.0.0.1', () => {
  const suite = net.createServer();
  suite.on('error', error => {
   console.error(error.code + ' 127.0.0.1:' + port);
   competitor.close(() => { process.exitCode = 1; });
  });
  suite.listen(port, '127.0.0.1');
 });
} else {
 const suite = net.createServer().listen(port, '127.0.0.1', () => suite.close());
}
`,
    );
    const result = spawnSync(
      process.execPath,
      [script, "--free-port", "ORK_TEST_FREE_PORT", "--", process.execPath, fixture],
      {
        encoding: "utf8",
        timeout: 10000,
        env: {
          ...process.env,
          [HOST_NETWORK_ENV]: "1",
          [REVIEW_VALIDATION_ENV]: "1",
          ORK_TEST_FREE_PORT: "",
        },
      },
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("EADDRINUSE");
    expect(result.stderr).toContain("retrying with fresh ports");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retries when Playwright refuses a chosen port it may not reuse", () => {
  // The component suite never reuses a server for its fixture build, so a
  // port taken first fails in Playwright's words rather than Vite's.
  const dir = mkdtempSync(path.join(tmpdir(), "ork-port-reuse-"));
  try {
    const fixture = path.join(dir, "refused.cjs");
    writeFileSync(
      fixture,
      `
const fs = require('node:fs');
const marker = ${JSON.stringify(path.join(dir, "attempt"))};
const port = process.env.ORK_TEST_FREE_PORT;
if (!fs.existsSync(marker)) {
 fs.writeFileSync(marker, port);
 console.error('Error: http://127.0.0.1:' + port + ' is already used, make sure that nothing is running on the port/url or set reuseExistingServer:true in config.webServer.');
 process.exitCode = 1;
}
`,
    );
    const result = spawnSync(
      process.execPath,
      [script, "--free-port", "ORK_TEST_FREE_PORT", "--", process.execPath, fixture],
      {
        encoding: "utf8",
        timeout: 10000,
        env: {
          ...process.env,
          [HOST_NETWORK_ENV]: "1",
          [REVIEW_VALIDATION_ENV]: "1",
          ORK_TEST_FREE_PORT: "",
        },
      },
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("is already used");
    expect(result.stderr).toContain("retrying with fresh ports");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
