import { describe, expect, mock, test } from "bun:test";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { recordedProcess, stopTrackedRuntimeProcesses } from "./lifecycle.js";
import {
  processIdentity,
  processMatches,
  processStartTime,
  sameProcessStart,
  type ProcessStartSources,
} from "./profile-io.js";

const BOOT_ID = "0f1e2d3c-4b5a-4678-9abc-def012345678";
const BOOT_SECONDS = 1_793_401_581;
const START_TICKS = 523_460_357;

/** This process on a Linux host whose boot and start ticks the test sets. */
function linuxHost(
  bootSeconds: number,
  startTicks = START_TICKS,
  bootId = BOOT_ID,
): ProcessStartSources {
  const fields = Array.from({ length: 50 }, () => "0");
  fields[0] = "S";
  fields[19] = String(startTicks);
  return {
    platform: "linux",
    readText: (file) => {
      if (file === "/proc/stat") return `cpu 1 2 3\nbtime ${bootSeconds}\nprocesses 9\n`;
      if (file === "/proc/sys/kernel/random/boot_id") return `${bootId}\n`;
      return `${process.pid} (bun (dev) test) ${fields.join(" ")}\n`;
    },
  };
}

const RECORDED_HOST = linuxHost(BOOT_SECONDS);
const recordedStart = () => processStartTime(process.pid, RECORDED_HOST)!;
const recordedIdentity = () => processIdentity(process.pid, RECORDED_HOST)!;

/** Whether the process recorded on `RECORDED_HOST` is still the one `host` shows. */
const matchesOn = (host: ProcessStartSources) =>
  processMatches(process.pid, recordedStart(), recordedIdentity(), host);

describe("a recorded process identity", () => {
  test("still names the running process after the clock was corrected", () => {
    expect(recordedIdentity()).toBe(`${BOOT_ID}:${START_TICKS}`);
    for (const seconds of [-3_600, -30, -1, 0, 1, 30, 3_600])
      expect(matchesOn(linuxHost(BOOT_SECONDS + seconds))).toBe(true);
  });

  test("does not name a later process that reused the PID", () => {
    // 100 and 200 ticks are whole seconds, the move a clock correction makes.
    for (const ticks of [1, 100, 101, 200, 3_000])
      expect(matchesOn(linuxHost(BOOT_SECONDS, START_TICKS + ticks))).toBe(false);
    const rebooted = "11111111-2222-4333-8444-555555555555";
    expect(matchesOn(linuxHost(BOOT_SECONDS, START_TICKS, rebooted))).toBe(false);
  });

  test("does not name a process that has exited and was not reaped yet", () => {
    const zombie: ProcessStartSources = {
      platform: "linux",
      readText: (file) => RECORDED_HOST.readText(file).replace(") S ", ") Z "),
    };
    // Signal 0, the start time and the identity all still answer for it.
    expect(processIdentity(process.pid, zombie)).toBe(recordedIdentity());
    expect(matchesOn(zombie)).toBe(false);
    expect(processMatches(process.pid, recordedStart(), undefined, zombie)).toBe(false);
  });

  test("an identity that cannot be read now matches nothing", () => {
    const unreadable: ProcessStartSources = {
      platform: "linux",
      readText: (file) => {
        if (file.endsWith("boot_id")) throw new Error("EACCES");
        return RECORDED_HOST.readText(file);
      },
    };
    expect(processIdentity(process.pid, unreadable)).toBeNull();
    expect(matchesOn(unreadable)).toBe(false);
  });

  test("shutdown sends no signal to a process that reused every recorded PID", async () => {
    const names = ["launcher", "vite", "electron", "backend"] as const;
    const each = <T>(value: T) =>
      Object.fromEntries(names.map((name) => [name, value])) as Record<(typeof names)[number], T>;
    const status = {
      version: 1 as const,
      status: "ready" as const,
      profile: "qa",
      flavor: "agent-test" as const,
      dataDir: "/tmp/data",
      electronTitle: "Orkestrator AI — DEV [qa]",
      rendererUrl: "http://127.0.0.1:1",
      logDir: "/tmp/logs",
      statusPath: "/tmp/status.json",
      startedAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      pids: each(process.pid),
      processStartTimes: { ...each(recordedStart()), linuxIdentities: each(recordedIdentity()) },
    };
    const signalled = async (host: ProcessStartSources) => {
      let running = true;
      const signal = mock(() => {
        running = false;
      });
      await stopTrackedRuntimeProcesses(status, {
        matches: (pid, start, identity) => running && processMatches(pid, start, identity, host),
        signal,
        sleep: async () => undefined,
      });
      return signal.mock.calls.length;
    };
    expect(await signalled(linuxHost(BOOT_SECONDS, START_TICKS + 200))).toBe(0);
    // The recorded process itself is stopped, also after a clock correction.
    expect(await signalled(linuxHost(BOOT_SECONDS - 1))).toBe(1);
  });
});

describe("a record without an identity", () => {
  test("is compared by start time, within a second", () => {
    const wholeSeconds = Math.floor(recordedStart() / 1_000) * 1_000;
    expect(wholeSeconds).not.toBe(recordedStart());
    const matches = (host: ProcessStartSources) =>
      processMatches(process.pid, wholeSeconds, undefined, host);
    expect(matches(RECORDED_HOST)).toBe(true);
    // Whole seconds away can be a clock correction or a reused PID; it is refused.
    expect(matches(linuxHost(BOOT_SECONDS, START_TICKS + 200))).toBe(false);
    expect(matches(linuxHost(BOOT_SECONDS + 2))).toBe(false);
  });

  test("start times a second or more apart differ", () => {
    expect(sameProcessStart(5_000, 5_999)).toBe(true);
    expect(sameProcessStart(5_000, 6_000)).toBe(false);
    expect(sameProcessStart(6_000, 5_000)).toBe(false);
  });

  test("other platforms have no identity to record", () => {
    expect(processIdentity(process.pid, { ...RECORDED_HOST, platform: "darwin" })).toBeNull();
  });
});

describe("recordedProcess", () => {
  test("records this process so that it matches, and keeps the other names", () => {
    const earlier = {
      pids: { vite: fakePid(1) },
      processStartTimes: { vite: 1, linuxIdentities: { vite: `${BOOT_ID}:1` } },
    };
    const { pids, processStartTimes } = recordedProcess(earlier, "launcher", process.pid);
    expect(pids).toEqual({ vite: fakePid(1), launcher: process.pid });
    expect(processStartTimes.vite).toBe(1);
    expect(processStartTimes.linuxIdentities?.vite).toBe(`${BOOT_ID}:1`);
    expect(processStartTimes.linuxIdentities?.launcher).toBe(
      processIdentity(process.pid) ?? undefined,
    );
    expect(
      processMatches(
        pids.launcher,
        processStartTimes.launcher,
        processStartTimes.linuxIdentities?.launcher,
      ),
    ).toBe(true);
  });

  test("a name recorded again never keeps the earlier process's identity", () => {
    const earlier = {
      pids: { vite: fakePid(1) },
      processStartTimes: { vite: 1, linuxIdentities: { vite: `${BOOT_ID}:1` } },
    };
    // No such process, so there is no identity to replace the earlier one with.
    const { pids, processStartTimes } = recordedProcess(earlier, "vite", fakePid(2));
    expect(pids.vite).toBe(fakePid(2));
    expect(processStartTimes.linuxIdentities).toBeUndefined();
  });
});
