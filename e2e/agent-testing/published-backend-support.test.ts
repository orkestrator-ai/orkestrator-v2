import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { freeLoopbackPorts, releaseLoopbackPorts } from "@orkestrator/protocol/testing/ports";
import { publishedBackendEnvironment, startPublishedBackend } from "./published-backend-support";

describe("published backend environment", () => {
  const home = "/run/root/backend/home";
  const env = publishedBackendEnvironment(
    {
      LANG: "en_GB.UTF-8",
      USER: "tester",
      PATH: "/host/bin",
      ORKESTRATOR_DATA_DIR: "/production",
      ORKESTRATOR_AGENT_MCP_TOKEN: "host-token",
      ANTHROPIC_API_KEY: "secret",
      GH_TOKEN: "secret",
      DISPLAY: ":0",
      HOME: "/Users/someone",
    },
    { home, tmp: "/run/root/backend/tmp", token: "backend-token" },
    ["/tools/bun/bin"],
  );

  test("keeps only the allowlisted host variables", () => {
    expect(env.LANG).toBe("en_GB.UTF-8");
    expect(env.USER).toBe("tester");
    for (const name of [
      "ORKESTRATOR_DATA_DIR",
      "ORKESTRATOR_AGENT_MCP_TOKEN",
      "ANTHROPIC_API_KEY",
      "GH_TOKEN",
      "DISPLAY",
    ]) {
      expect(env[name]).toBeUndefined();
    }
    const orkestrator = Object.keys(env).filter((name) => name.startsWith("ORKESTRATOR_"));
    expect(orkestrator.sort()).toEqual([
      "ORKESTRATOR_CONTROL_MCP_PORT",
      "ORKESTRATOR_GATEWAY_TOKEN",
      "ORKESTRATOR_HOST_REACHABILITY_CHECK",
      "ORKESTRATOR_SESSION_TITLE_GENERATION",
    ]);
    expect(env.ORKESTRATOR_GATEWAY_TOKEN).toBe("backend-token");
    expect(env.ORKESTRATOR_CONTROL_MCP_PORT).toBe("0");
    expect(env.ORKESTRATOR_HOST_REACHABILITY_CHECK).toBe("off");
    expect(env.ORKESTRATOR_SESSION_TITLE_GENERATION).toBe("0");
  });

  test("puts HOME, the XDG roots and TMPDIR under the run root, and builds PATH", () => {
    expect(env.HOME).toBe(home);
    for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
      expect(env[name]!.startsWith(`${home}${path.sep}`)).toBe(true);
    }
    expect(env.TMPDIR).toBe("/run/root/backend/tmp");
    expect(env.PATH!.split(path.delimiter)).toEqual([
      "/tools/bun/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]);
  });

  test("forces Git's fsmonitor off through Git's environment config", () => {
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    const count = Number(env.GIT_CONFIG_COUNT);
    const settings = Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        env[`GIT_CONFIG_KEY_${index}`],
        env[`GIT_CONFIG_VALUE_${index}`],
      ]),
    );
    expect(settings).toEqual({ "core.fsmonitor": "false" });
  });
});

describe("published backend ports", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await releaseLoopbackPorts();
  });

  /** A package whose backend writes down its two ports, then answers or exits. */
  async function fakePackage(behaviour: "answers" | "exits") {
    const root = await mkdtemp(path.join(tmpdir(), "ork-published-backend-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const portsFile = path.join(root, "ports.json");
    await mkdir(path.join(root, "bin"));
    await writeFile(
      path.join(root, "bin", "orkestrator.js"),
      `
        const { writeFileSync } = require("node:fs");
        const flag = (name) => Number(process.argv[process.argv.indexOf(name) + 1]);
        const port = flag("--port");
        writeFileSync(${JSON.stringify(portsFile)}, JSON.stringify([port, flag("--control-port")]));
        if (${JSON.stringify(behaviour)} === "exits") process.exit(1);
        require("node:http")
          .createServer((_request, response) => response.end('{"result":"0.0.0"}'))
          .listen(port, "127.0.0.1");
      `,
    );
    return {
      root,
      ports: async () => JSON.parse(await readFile(portsFile, "utf8")) as [number, number],
    };
  }

  /** Whether this process still claims `port`: the helper skips such a port before it probes it. */
  async function isClaimed(port: number): Promise<boolean> {
    let probed = false;
    const probe = {
      candidate: () => port,
      claim: async () => {
        probed = true;
        return null;
      },
    };
    await freeLoopbackPorts(1, probe, 1).catch(() => undefined);
    return !probed;
  }

  test("keeps both ports claimed while the backend runs and releases them on stop", async () => {
    const { root, ports } = await fakePackage("answers");
    const backend = await startPublishedBackend(root, path.join(root, "run"));
    cleanups.push(() => backend.stop());
    const [port, controlPort] = await ports();
    expect(backend.origin).toBe(`http://127.0.0.1:${port}`);
    expect(await isClaimed(port)).toBe(true);
    expect(await isClaimed(controlPort)).toBe(true);
    await backend.stop();
    expect(await isClaimed(port)).toBe(false);
    expect(await isClaimed(controlPort)).toBe(false);
  });

  test("releases both ports when the backend exits before it answers", async () => {
    const { root, ports } = await fakePackage("exits");
    await expect(startPublishedBackend(root, path.join(root, "run"))).rejects.toThrow(
      "the published backend exited early",
    );
    for (const port of await ports()) expect(await isClaimed(port)).toBe(false);
  });
});
