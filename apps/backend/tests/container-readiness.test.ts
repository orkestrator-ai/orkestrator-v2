import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  emptyContainerLifecycle,
  parseContainerLifecycleError,
  setupCompletionIsCurrent,
} from "@orkestrator/protocol/container-lifecycle";
import {
  BOOT_RECORD_REFUSED,
  ContainerInitializationError,
  assertContainerNotDraining,
  assertEnvironmentNotDraining,
  bootProbeScript,
  drainContainerProcesses,
  ensureCurrentBootReady,
  parseBootProbe,
  parseExitedBootRecord,
  waitForContainerBoot,
  withEnvironmentDraining,
} from "../src/core/containers/readiness";
import { EnvironmentOperations } from "../src/core/environments/operations";
import { tempDir, withDockerScript } from "./container-lifecycle-fixtures";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** What `docker cp <container>:/run/orkestrator/boot-status.json -` streams. */
async function bootRecordTar(content: string): Promise<string> {
  const dir = await tempDir("ork-boot-record-tar-");
  cleanup.push(dir);
  await fs.writeFile(path.join(dir, "boot-status.json"), content);
  const tarPath = path.join(dir, "out.tar");
  // One-block records, as Docker writes: GNU tar's default 20-block record
  // pads the archive to 10 KiB, past the bounded copy-out's limit.
  const result = spawnSync(
    "tar",
    ["--format=ustar", "-b", "1", "-cf", tarPath, "-C", dir, "boot-status.json"],
    { env: { ...process.env, COPYFILE_DISABLE: "1" } },
  );
  expect(result.status).toBe(0);
  return tarPath;
}

const record = (fields: Record<string, unknown>) =>
  JSON.stringify({
    version: 1,
    bootId: "0b0b0b0b-1111-2222-3333-444444444444",
    pid1Start: "5000",
    phase: "ready",
    failureCode: null,
    updatedAt: "2026-09-27T00:00:00Z",
    ...fields,
  });

describe("boot status probe", () => {
  test("accepts only a record written by the current PID 1", () => {
    expect(parseBootProbe(`${record({})}\n5000\n`)).toEqual({
      kind: "current",
      bootId: "0b0b0b0b-1111-2222-3333-444444444444",
      phase: "ready",
      failureCode: null,
    });
    // Left by an earlier start of the same container: not evidence of anything.
    expect(parseBootProbe(`${record({})}\n9000\n`)).toEqual({ kind: "pending" });
    expect(parseBootProbe("ORKESTRATOR_NO_BOOT_STATUS\n9000\n")).toEqual({ kind: "pending" });
    expect(parseBootProbe(`${record({}).slice(0, 30)}\n5000\n`)).toEqual({ kind: "pending" });
    expect(
      parseBootProbe(`${record({ phase: "failed", failureCode: "firewall-failed" })}\n5000\n`),
    ).toEqual({
      kind: "current",
      bootId: "0b0b0b0b-1111-2222-3333-444444444444",
      phase: "failed",
      failureCode: "firewall-failed",
    });
    // Arbitrary text in a failure code is dropped, not echoed.
    expect(
      parseBootProbe(`${record({ phase: "failed", failureCode: "rm -rf /" })}\n5000\n`),
    ).toMatchObject({
      failureCode: null,
    });
    expect(parseBootProbe("ORKESTRATOR_NO_BOOT_DIR\n1\n")).toEqual({ kind: "no-boot-status" });
    expect(parseBootProbe("\n1\n")).toEqual({ kind: "pending" });
    expect(parseBootProbe("unexpected\n1\n")).toEqual({ kind: "pending" });
  });
});

describe("an exited container's final boot record", () => {
  const failed = (fields: Record<string, unknown> = {}) =>
    record({
      phase: "failed",
      failureCode: "firewall-failed",
      updatedAt: "2026-09-27T10:00:05Z",
      ...fields,
    });

  test("names the failure only when this run wrote it", () => {
    const startedAt = "2026-09-27T10:00:04.123456789Z";
    expect(parseExitedBootRecord(`${failed()}\n`, startedAt)).toBe("firewall-failed");
    // Written in the same second the run started.
    expect(parseExitedBootRecord(failed(), "2026-09-27T10:00:05.900Z")).toBe("firewall-failed");
    // Left by an earlier start: the entrypoint of this one died before writing.
    expect(parseExitedBootRecord(failed(), "2026-09-27T10:00:06.000Z")).toBeNull();
    expect(parseExitedBootRecord(failed(), "0001-01-01T00:00:00Z")).toBeNull();
    expect(parseExitedBootRecord(failed(), "")).toBeNull();
    // Only a failed boot names a failure, and only with a well-formed code.
    expect(parseExitedBootRecord(failed({ phase: "ready" }), startedAt)).toBeNull();
    expect(parseExitedBootRecord(failed({ failureCode: "rm -rf /" }), startedAt)).toBeNull();
    expect(parseExitedBootRecord(failed({ failureCode: null }), startedAt)).toBeNull();
    expect(parseExitedBootRecord(failed({ version: 2 }), startedAt)).toBeNull();
    expect(parseExitedBootRecord(failed({ updatedAt: "yesterday" }), startedAt)).toBeNull();
    expect(parseExitedBootRecord(failed().slice(0, 40), startedAt)).toBeNull();
  });

  test("a fail-closed boot that exited reports its own code, not container-exited", async () => {
    const tar = await bootRecordTar(
      `${record({ phase: "failed", failureCode: "firewall-missing", updatedAt: "2026-09-27T10:00:05Z" })}\n`,
    );
    await withDockerScript(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  exec) printf 'Error response from daemon: container is not running\\n' >&2; exit 1 ;;
  inspect) printf 'false 2026-09-27T10:00:04.5Z\\n' ;;
  cp) cat '${tar}' ;;
esac
`,
      async (log) => {
        const failure = await waitForContainerBoot("container-1", { pollMs: 1 }).catch((e) => e);
        expect((failure as ContainerInitializationError).failureCode).toBe("firewall-missing");
        expect(String(failure)).toContain("firewall-missing");
        expect(await log.read()).toContain("cp container-1:/run/orkestrator/boot-status.json -");
      },
    );
  });

  test("a record Docker refuses to copy out is named, not read as container-exited", async () => {
    await withDockerScript(
      `#!/bin/sh
case "$1" in
  exec) exit 1 ;;
  inspect) printf 'false 2026-09-27T10:00:04.5Z\\n' ;;
  cp) printf 'Error response from daemon: remount-ro /d/rootfs/overlayfs/1/git, flags: 0x1021: operation not permitted\\n' >&2; exit 1 ;;
esac
`,
      async () => {
        const failure = await waitForContainerBoot("container-1", { pollMs: 1 }).catch((e) => e);
        expect((failure as ContainerInitializationError).failureCode).toBe(BOOT_RECORD_REFUSED);
        expect(String(failure)).toContain("nosuid or nodev");
        expect(parseContainerLifecycleError(failure)?.code).toBe("not-ready");
      },
    );
  });

  test("an unreadable or earlier record still reads as container-exited", async () => {
    const stale = await bootRecordTar(
      `${record({ phase: "failed", failureCode: "firewall-failed", updatedAt: "2026-09-27T09:00:00Z" })}\n`,
    );
    for (const cp of [
      `cat '${stale}'`,
      "printf 'Error response from daemon: Could not find the file /run/orkestrator/boot-status.json in container container-1\\n' >&2; exit 1",
      "printf 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\\n' >&2; exit 1",
    ]) {
      await withDockerScript(
        `#!/bin/sh
case "$1" in
  exec) exit 1 ;;
  inspect) printf 'false 2026-09-27T10:00:04.5Z\\n' ;;
  cp) ${cp} ;;
esac
`,
        async () => {
          const failure = await waitForContainerBoot("container-1", { pollMs: 1 }).catch((e) => e);
          expect((failure as ContainerInitializationError).failureCode).toBe("container-exited");
        },
      );
    }
  });
});

describe("generation-bound readiness", () => {
  test("waits past a stale record for the current boot to become ready", async () => {
    await withDockerScript(
      `#!/bin/sh
count_file="$FAKE_DOCKER_LOG.count"
count=$(cat "$count_file" 2>/dev/null || echo 0)
count=$((count + 1))
echo "$count" > "$count_file"
if [ "$1" = "exec" ]; then
  if [ "$count" -lt 3 ]; then
    printf '%s\\n5000\\n' '${record({ pid1Start: "4000" })}'
  else
    printf '%s\\n5000\\n' '${record({ bootId: "12345678-aaaa-bbbb-cccc-dddddddddddd" })}'
  fi
fi
`,
      async () => {
        expect(await waitForContainerBoot("container-1", { pollMs: 1 })).toBe(
          "12345678-aaaa-bbbb-cccc-dddddddddddd",
        );
      },
    );
  });

  test("a failed boot, an exited container and a timeout are typed and retryable", async () => {
    await withDockerScript(
      `#!/bin/sh
[ "$1" = "exec" ] && printf '%s\\n5000\\n' '${record({ phase: "failed", failureCode: "firewall-failed" })}'
exit 0
`,
      async () => {
        const failure = await waitForContainerBoot("container-1", { pollMs: 1 }).catch((e) => e);
        expect(failure).toBeInstanceOf(ContainerInitializationError);
        expect(String(failure)).toContain("ContainerLifecycleError:not-ready");
        expect(String(failure)).toContain("firewall-failed");
      },
    );
    // A firewall failure carries the reason its container's log names.
    await withDockerScript(
      `#!/bin/sh
case "$1" in
  exec) printf '%s\\n5000\\n' '${record({ phase: "failed", failureCode: "firewall-failed" })}' ;;
  inspect) printf 'true 2026-12-30T13:00:00Z\\n' ;;
  logs) [ "$3" = 2026-12-30T13:00:00Z ] && printf 'ERROR: Failed to fetch GitHub IP ranges: GitHub answered HTTP 503\\n' ;;
esac
`,
      async () => {
        const failure = await waitForContainerBoot("container-1", { pollMs: 1 }).catch((e) => e);
        expect(String(failure)).toContain("(firewall-failed). GitHub answered HTTP 503");
      },
    );
    await withDockerScript(
      `#!/bin/sh
case "$1" in
  exec) printf 'Error response from daemon: container is not running\\n' >&2; exit 1 ;;
  inspect) printf 'false\\n' ;;
esac
`,
      async () => {
        const failure = await waitForContainerBoot("container-1", { pollMs: 1 }).catch((e) => e);
        expect((failure as ContainerInitializationError).failureCode).toBe("container-exited");
      },
    );
    // A boot that ends while it checks its network policy leaves no record;
    // the log of that run still says why, and a line it does not know does not.
    for (const [line, says] of [
      ["Invalid network policy version", "recorded network policy is not valid"],
      ["something else at 203.0.113.9", "Check the container logs, then retry."],
    ] as const) {
      await withDockerScript(
        `#!/bin/sh
case "$1" in
  exec) printf 'Error response from daemon: container is not running\\n' >&2; exit 1 ;;
  inspect) printf 'false 2026-12-30T13:00:00Z\\n' ;;
  cp) printf 'Error response from daemon: Could not find the file /run/orkestrator/boot-status.json in container container-1\\n' >&2; exit 1 ;;
  logs) [ "$3" = 2026-12-30T13:00:00Z ] && printf '${line}\\n' >&2 ;;
esac
`,
        async () => {
          const failure = await waitForContainerBoot("container-1", { pollMs: 1 }).catch((e) => e);
          expect((failure as ContainerInitializationError).failureCode).toBe("container-exited");
          expect(String(failure)).toContain(says);
          expect(String(failure)).not.toContain("203.0.113.9");
        },
      );
    }
    await withDockerScript(
      `#!/bin/sh
[ "$1" = "exec" ] && printf 'ORKESTRATOR_NO_BOOT_STATUS\\n5000\\n'
exit 0
`,
      async () => {
        const failure = await waitForContainerBoot("container-1", {
          pollMs: 1,
          timeoutMs: 20,
        }).catch((e) => e);
        expect((failure as ContainerInitializationError).reason).toBe("timed-out");
      },
    );
  });

  test("a daemon that stops answering is waited out, not read as an exited container", async () => {
    // The first two probes find no daemon at all (a daemon restart); then it
    // answers again and the same container's boot is ready (live-restore).
    await withDockerScript(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
count_file="$FAKE_DOCKER_LOG.count"
count=$(cat "$count_file" 2>/dev/null || echo 0)
if [ "$1" = exec ]; then
  count=$((count + 1))
  echo "$count" > "$count_file"
fi
if [ "$count" -le 2 ]; then
  printf 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\\n' >&2
  exit 1
fi
[ "$1" = exec ] && printf '%s\\n5000\\n' '${record({})}'
exit 0
`,
      async (log) => {
        expect(await waitForContainerBoot("container-1", { pollMs: 1 })).toBe(
          "0b0b0b0b-1111-2222-3333-444444444444",
        );
        const calls = await log.read();
        expect(calls).toContain("inspect");
        expect(calls).not.toContain("cp container-1");
      },
    );
    // A daemon that never comes back within the budget times out, as any
    // unfinished boot does; it is never reported as the container exiting.
    await withDockerScript(
      `#!/bin/sh
printf 'failed to connect to the docker API at unix:///var/run/docker.sock: dial unix /var/run/docker.sock: connect: no such file or directory\\n' >&2
exit 1
`,
      async () => {
        const failure = await waitForContainerBoot("container-1", {
          pollMs: 1,
          timeoutMs: 50,
        }).catch((e) => e);
        expect(failure).toBeInstanceOf(ContainerInitializationError);
        expect((failure as ContainerInitializationError).reason).toBe("timed-out");
      },
    );
  });

  test("a docker inspect that times out is waited out, not read as an exited container", async () => {
    // A hung daemon: the first two probes fail and the inspect asking whether
    // the container still runs never answers, so it times out. That says
    // nothing about the container, whose boot is then found ready.
    await withDockerScript(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
count_file="$FAKE_DOCKER_LOG.count"
count=$(cat "$count_file" 2>/dev/null || echo 0)
if [ "$1" = exec ]; then
  count=$((count + 1))
  echo "$count" > "$count_file"
fi
if [ "$count" -le 2 ]; then
  [ "$1" = inspect ] && exec sleep 5
  printf 'Error response from daemon: context deadline exceeded\\n' >&2
  exit 1
fi
[ "$1" = exec ] && printf '%s\\n5000\\n' '${record({})}'
exit 0
`,
      async (log) => {
        expect(
          await waitForContainerBoot("container-1", { pollMs: 1, inspectTimeoutMs: 100 }),
        ).toBe("0b0b0b0b-1111-2222-3333-444444444444");
        const calls = await log.read();
        expect(calls).toContain("inspect");
        expect(calls).not.toContain("cp container-1");
      },
    );
  });

  test("an image without boot status is not ready and names the rebuild, and an unanswered probe remains gated", async () => {
    await withDockerScript(
      `#!/bin/sh
[ "$1" = "exec" ] && printf 'ORKESTRATOR_NO_BOOT_DIR\\n1\\n'
exit 0
`,
      async () => {
        const failure = await ensureCurrentBootReady("container-1").catch(
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(ContainerInitializationError);
        expect((failure as ContainerInitializationError).failureCode).toBe("boot-status-missing");
        expect(String((failure as Error).message)).toContain("Rebuild the container");
      },
    );
    await withDockerScript(
      '#!/bin/sh\n[ "$1" = inspect ] && printf \'true\\n\'\n[ "$1" = exec ] && exit 9\n',
      async () => {
        await expect(
          ensureCurrentBootReady("container-1", { timeoutMs: 20 }),
        ).rejects.toBeInstanceOf(ContainerInitializationError);
      },
    );
  });

  test("a capable image with no boot directory is still gated", async () => {
    await withDockerScript(
      `#!/bin/sh
case "$1:$2" in
  exec:*) printf 'ORKESTRATOR_NO_BOOT_DIR\\n5000\\n' ;;
  inspect:-f) case "$*" in *capabilities*) printf 'boot-status=1,staged-inputs=1\\n' ;; *) printf 'true\\n' ;; esac ;;
esac
`,
      async () => {
        await expect(
          ensureCurrentBootReady("container-1", { timeoutMs: 20 }),
        ).rejects.toBeInstanceOf(ContainerInitializationError);
      },
    );
  });
});

// The probe's real `sh` polling loops, timed on the wall clock, are in the
// slow-tier container-readiness-boot-wait.test.ts.
describe("bounded in-container boot wait", () => {
  test("without a window the probe is one read", () => {
    expect(bootProbeScript()).not.toContain("while");
    expect(bootProbeScript(0)).toBe(bootProbeScript());
  });
});

describe("draining", () => {
  test("fences new work only while the drain runs", async () => {
    let fenced = false;
    const environments = new EnvironmentOperations();
    await withEnvironmentDraining(environments, "env-1", "container-1", async () => {
      try {
        assertContainerNotDraining("container-1");
      } catch (error) {
        fenced = String(error).includes("operation-in-progress");
      }
      expect(() => assertEnvironmentNotDraining(environments, "env-1")).toThrow(
        "operation-in-progress",
      );
    });
    expect(fenced).toBe(true);
    expect(() => assertContainerNotDraining("container-1")).not.toThrow();
    expect(() => assertEnvironmentNotDraining(environments, "env-1")).not.toThrow();
  });

  test("reports what the drain signalled and what remained", async () => {
    await withDockerScript(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
printf 'ORKESTRATOR_DRAIN signalled=4 remaining=1\\n'
`,
      async (log) => {
        expect(await drainContainerProcesses("container-1", 5)).toEqual({
          signalled: 4,
          remaining: 1,
        });
        expect(await log.read()).toContain(
          "exec --env PATH=/usr/sbin:/usr/bin:/sbin:/bin --user root container-1 /usr/local/bin/orkestrator-drain.sh 5",
        );
      },
    );
  });

  test("reads a drain report that also counts hung-up shells", async () => {
    await withDockerScript(
      `#!/bin/sh
printf 'ORKESTRATOR_DRAIN signalled=2 remaining=0 hungup=1\\n'
`,
      async () => {
        expect(await drainContainerProcesses("container-1", 5)).toEqual({
          signalled: 2,
          remaining: 0,
        });
      },
    );
  });
});

describe("setup completion currency", () => {
  test("a legacy-layer completion does not survive a runtime replacement", () => {
    const record = {
      ...emptyContainerLifecycle(),
      lastRuntimeGeneration: 2,
      runtime: { containerId: "c2", runtimeGeneration: 2, owner: "o" },
      setup: { runtimeGeneration: 1, workspaceGeneration: 1, completedAt: "" },
    };
    expect(setupCompletionIsCurrent(record)).toBe(false);
    expect(
      setupCompletionIsCurrent({ ...record, setup: { ...record.setup, runtimeGeneration: 2 } }),
    ).toBe(true);
    // Persistent storage keeps project setup across runtime replacement until
    // the workspace itself is reset.
    const persistent = {
      ...record,
      storage: { format: "volume-v1" as const, workspaceGeneration: 3 },
      setup: { runtimeGeneration: 1, workspaceGeneration: 3, completedAt: "" },
    };
    expect(setupCompletionIsCurrent(persistent)).toBe(true);
    expect(
      setupCompletionIsCurrent({
        ...persistent,
        storage: { ...persistent.storage, workspaceGeneration: 4 },
      }),
    ).toBe(false);
    // No record: the generation-less flag is trusted as before.
    expect(setupCompletionIsCurrent(emptyContainerLifecycle())).toBe(true);
  });
});
