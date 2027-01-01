import { registrarFrom } from "./registry-contracts.js";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import type { LogFields } from "@orkestrator/protocol/logger";
import { describe, expect, mock, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  initialContainerHostReachability,
  type ContainerHostReachability,
} from "@orkestrator/protocol/container-host-reachability";
import { CommandFailedError } from "../shell.js";
import type { CommandContext, CommandHandler } from "./context.js";
import type { RegistryDependencies } from "./registry-types.js";
import {
  checkDockerAvailability,
  dockerUnavailableReason,
  registerDockerCommands,
} from "./registry-docker.js";

describe("Docker availability classification", () => {
  test("reports a missing Docker command", async () => {
    const logWarning = mock((_diagnostic: LogFields) => undefined);
    await expect(
      checkDockerAvailability({ lookUpCommand: async () => "missing" as const, logWarning }),
    ).resolves.toEqual({ available: false, reason: "not-installed" });
    expect(logWarning).toHaveBeenCalledWith({ reason: "not-installed", commandExists: false });
  });

  test("looks again after refreshing PATH before reporting Docker missing", async () => {
    let onPath = false;
    const logWarning = mock((_diagnostic: LogFields) => undefined);
    const refreshPath = mock(async () => {
      onPath = true;
    });
    const dependencies = {
      lookUpCommand: async () => (onPath ? ("found" as const) : ("missing" as const)),
      refreshPath,
      runCommand: async () => ({ stdout: "", stderr: "" }),
      logWarning,
    };
    await expect(checkDockerAvailability(dependencies)).resolves.toEqual({
      available: true,
      reason: null,
    });
    expect(logWarning).not.toHaveBeenCalled();
    // A Docker that is found costs no login shell.
    await checkDockerAvailability(dependencies);
    expect(refreshPath).toHaveBeenCalledTimes(1);
  });

  test("asks the login shell at once only when the user asked", async () => {
    const refreshPath = mock(async (_options?: { force?: boolean }) => undefined);
    const dependencies = {
      lookUpCommand: async () => "missing" as const,
      refreshPath,
      logWarning: () => undefined,
    };
    await checkDockerAvailability(dependencies);
    await checkDockerAvailability(dependencies, { recheckPath: true });
    expect(refreshPath.mock.calls).toEqual([[{ force: false }], [{ force: true }]]);
  });

  test("does not call Docker missing when a directory on PATH does not answer", async () => {
    let lookup: "stalled" | "found" = "stalled";
    const logWarning = mock((_diagnostic: LogFields) => undefined);
    const dependencies = {
      lookUpCommand: async () => lookup,
      runCommand: async () => ({ stdout: "", stderr: "" }),
      logWarning,
    };
    await expect(checkDockerAvailability(dependencies)).resolves.toEqual({
      available: false,
      reason: "timed-out",
    });
    expect(logWarning.mock.calls).toEqual([[{ reason: "timed-out", commandExists: null }]]);

    lookup = "found";
    await expect(checkDockerAvailability(dependencies)).resolves.toEqual({
      available: true,
      reason: null,
    });
  });

  test.skipIf(process.platform === "win32")(
    "does not call an installed Docker missing when no command can be started",
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-docker-probe-"));
      const previous = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
      const logWarning = mock((_diagnostic: LogFields) => undefined);
      try {
        await fs.writeFile(path.join(root, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        process.env.PATH = [root, previous.PATH].join(path.delimiter);
        // A restarted backend whose launcher's private temporary directory was
        // removed: command output has nowhere to go, so every command fails.
        process.env.TMPDIR = path.join(root, "removed");
        await expect(checkDockerAvailability({ logWarning })).resolves.toEqual({
          available: false,
          reason: "unknown",
        });
        expect(logWarning.mock.calls[0]?.[0]).toMatchObject({ commandExists: true });

        await fs.mkdir(process.env.TMPDIR);
        await expect(checkDockerAvailability({ logWarning })).resolves.toEqual({
          available: true,
          reason: null,
        });
      } finally {
        for (const [name, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  test("uses structured timeout metadata instead of error text", async () => {
    const logWarning = mock((_diagnostic: LogFields) => undefined);
    await expect(
      checkDockerAvailability({
        lookUpCommand: async () => "found" as const,
        runCommand: async () => {
          throw new CommandFailedError("Command failed: docker info", { timedOut: true });
        },
        logWarning,
      }),
    ).resolves.toEqual({ available: false, reason: "timed-out" });
    expect(logWarning).toHaveBeenCalledTimes(1);
    expect(logWarning.mock.calls[0]?.[0]).toMatchObject({
      reason: "timed-out",
      commandExists: true,
      errorType: "CommandFailedError",
      timedOut: true,
    });
  });

  test("logs bounded metadata without copying Docker stderr", async () => {
    const logWarning = mock((_diagnostic: LogFields) => undefined);
    await checkDockerAvailability({
      lookUpCommand: async () => "found" as const,
      runCommand: async () => {
        throw new CommandFailedError(
          "Cannot connect to the Docker daemon at tcp://person:super-secret@example.invalid:2376",
          { exitCode: 1 },
        );
      },
      logWarning,
    });

    expect(logWarning).toHaveBeenCalledTimes(1);
    expect(logWarning.mock.calls[0]?.[0]).toMatchObject({
      reason: "daemon-unavailable",
      exitCode: 1,
    });
    const diagnostic = JSON.stringify(logWarning.mock.calls[0]?.[0]);
    expect(diagnostic).not.toContain("super-secret");
    expect(diagnostic).not.toContain("example.invalid");
  });

  test("deduplicates an unchanged failure until Docker recovers", async () => {
    const logWarning = mock((_diagnostic: LogFields) => undefined);
    let available = false;
    const dependencies = {
      lookUpCommand: async () => "found" as const,
      runCommand: async () => {
        if (!available) {
          throw new CommandFailedError("Cannot connect to the Docker daemon", { exitCode: 1 });
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
      logWarning,
    };

    await checkDockerAvailability(dependencies);
    await checkDockerAvailability(dependencies);
    await checkDockerAvailability(dependencies);
    expect(logWarning).toHaveBeenCalledTimes(1);

    available = true;
    await expect(checkDockerAvailability(dependencies)).resolves.toEqual({
      available: true,
      reason: null,
    });
    available = false;
    await checkDockerAvailability(dependencies);
    expect(logWarning).toHaveBeenCalledTimes(2);
  });

  test("logs through the logger when no warning dependency is supplied", async () => {
    const logs = captureLogs();
    try {
      await checkDockerAvailability({ lookUpCommand: async () => "missing" as const });
      expect(logs.records()).toMatchObject([
        {
          level: "warn",
          area: "docker",
          event: "availability.probe-failed",
          fields: { reason: "not-installed", commandExists: false },
        },
      ]);
    } finally {
      logs.restore();
    }
  });

  test("distinguishes an unavailable daemon from unrelated permission failures", () => {
    expect(dockerUnavailableReason(new Error("Cannot connect to the Docker daemon"))).toBe(
      "daemon-unavailable",
    );
    expect(
      dockerUnavailableReason(new Error("open /private/docker/ca.pem: permission denied")),
    ).toBe("unknown");
    expect(dockerUnavailableReason(new Error("remote Docker API returned access denied"))).toBe(
      "unknown",
    );
    expect(
      dockerUnavailableReason(
        new Error(
          "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock",
        ),
      ),
    ).toBe("permission-denied");
  });
});

describe("container host reachability commands", () => {
  function dockerCommands(): Map<string, CommandHandler> {
    const commands = new Map<string, CommandHandler>();
    registerDockerCommands(
      registrarFrom((name, handler) => commands.set(name, handler)),
      {} as RegistryDependencies,
    );
    return commands;
  }

  function reachability(
    overrides: Partial<ContainerHostReachability> = {},
  ): ContainerHostReachability {
    return {
      ...initialContainerHostReachability(),
      status: "blocked",
      reason: null,
      summary: "Containers cannot reach Orkestrator's agent tools server.",
      checkedAt: "2026-09-28T12:00:00.000Z",
      trigger: "boot",
      port: 43_123,
      url: "http://host.docker.internal:43123/mcp",
      ...overrides,
    };
  }

  function contextWith(service?: {
    snapshot?: () => ContainerHostReachability;
    check?: (trigger: string) => Promise<ContainerHostReachability>;
  }): CommandContext {
    return (
      service
        ? {
            containerHostReachability:
              service as unknown as CommandContext["containerHostReachability"],
          }
        : {}
    ) as CommandContext;
  }

  test("returns the service's current snapshot without running a check", async () => {
    const snapshot = reachability();
    const check = mock(async (_trigger: string) => reachability({ trigger: "manual" }));
    const handler = dockerCommands().get("get_container_host_reachability");

    await expect(
      Promise.resolve(handler?.({}, contextWith({ snapshot: () => snapshot, check }))),
    ).resolves.toBe(snapshot);
    expect(check).not.toHaveBeenCalled();
  });

  test("runs a manual check and returns its result", async () => {
    const result = reachability({ status: "reachable", trigger: "manual" });
    const check = mock(async (_trigger: string) => result);
    const snapshot = mock(() => reachability());
    const handler = dockerCommands().get("check_container_host_reachability");

    await expect(Promise.resolve(handler?.({}, contextWith({ snapshot, check })))).resolves.toBe(
      result,
    );
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith("manual");
    expect(snapshot).not.toHaveBeenCalled();
  });

  test("reports the not-checked state when no reachability service is wired", async () => {
    const commands = dockerCommands();
    const context = contextWith();

    for (const name of ["get_container_host_reachability", "check_container_host_reachability"]) {
      const result = await commands.get(name)?.({}, context);
      expect(result).toEqual(initialContainerHostReachability());
      expect(result).toMatchObject({ status: "unverified", reason: "not-checked" });
    }
  });
});
