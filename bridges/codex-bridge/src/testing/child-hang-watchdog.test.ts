import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";

import { watchChildProcess, withChildHangReport } from "./child-hang-watchdog.js";

const spawned: ChildProcess[] = [];

afterEach(() => {
  // Only the children this file spawned, through their own handles.
  for (const child of spawned.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

function shell(script: string): ChildProcess {
  const child = spawn("/bin/sh", ["-c", script], { stdio: ["ignore", "pipe", "pipe"] });
  spawned.push(child);
  return child;
}

describe("child hang watchdog", () => {
  test("settles with the work when the child closes and counts multibyte output", async () => {
    const child = shell("printf 'é'; printf '雪' >&2");
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    const watch = watchChildProcess(child, "quick");
    const code = await withChildHangReport(
      () => new Promise<number | null>((resolve) => child.once("close", resolve)),
      [watch],
    );
    expect(code).toBe(0);
    const report = watch.report();
    expect(report).toContain("quick: pid=");
    expect(report).toContain("alive=reaped");
    expect(report).toMatch(/exit=\+\d+ms \(code=0 signal=null\)/);
    expect(report).toMatch(/close=\+\d+ms/);
    expect(report).toContain(`stdout=${Buffer.byteLength("é")}B ended`);
    expect(report).toContain(`stderr=${Buffer.byteLength("雪")}B ended`);
  });

  test("captures the hang report before stopping the child", async () => {
    const child = shell("printf started; exec sleep 30");
    const watch = watchChildProcess(child, "stuck");
    // Proceed only once the child has written, so the report has output to count.
    await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
    const closed = new Promise<NodeJS.Signals | null>((resolve) =>
      child.once("close", (_code, signal) => resolve(signal)),
    );
    const error = await withChildHangReport(() => closed, [watch], 50).then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );
    expect(error?.message).toStartWith("child process did not settle within 50 ms: stuck: pid=");
    expect(error?.message).toContain("alive=yes");
    expect(error?.message).toContain("exit=never");
    expect(error?.message).toContain("close=never");
    expect(error?.message).toContain("stdout=7B open");
    expect(await closed).toBe("SIGKILL");
    expect(watch.report()).toContain("alive=reaped");
  });
});
