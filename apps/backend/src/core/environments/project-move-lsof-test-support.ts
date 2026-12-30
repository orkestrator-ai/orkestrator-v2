import { spyOn } from "bun:test";
import * as shell from "../shell.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

/** `mock.restore()` does the rest. */
export const restorePlatform = () => Object.defineProperty(process, "platform", platform);

/**
 * Looks for readers as on a Mac, on any system. No Git process has the folder open, but each
 * `lsof` for which `fails` returns true fails as on a busy Mac. Returns what each one did.
 */
export function fakeLsof(fails: (look: number, timeoutMs: number) => boolean | Promise<boolean>) {
  const run = shell.runCommand;
  const looks: ("failure" | "nobody")[] = [];
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  spyOn(shell, "runCommand").mockImplementation(async (name, args, options) => {
    if (name !== "/usr/sbin/lsof") return run(name, args, options);
    const failure = await fails(looks.length, options!.timeoutMs!);
    looks.push(failure ? "failure" : "nobody");
    // It exits with 1 in both cases.
    const stderr = failure ? "lsof: can't get argument buffer\n" : "";
    throw new shell.CommandFailedError(stderr || "exit 1", { stderr, exitCode: 1 });
  });
  return looks;
}

/** Time passes only in `Bun.sleep`, and when a test says so. */
export function fakeClock() {
  const start = Date.now();
  const clock = { elapsed: 0 };
  spyOn(Date, "now").mockImplementation(() => start + clock.elapsed);
  spyOn(Bun, "sleep").mockImplementation(async (duration) => {
    clock.elapsed += Number(duration);
  });
  return clock;
}
