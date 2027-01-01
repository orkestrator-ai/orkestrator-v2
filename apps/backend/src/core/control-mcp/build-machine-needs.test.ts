import { describe, expect, test } from "bun:test";
import type { MachineCondition } from "@orkestrator/protocol/contract/domains/nodes";

import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { checksNeedOf } from "./build-machine-needs.js";

const machine: MachineCondition = {
  canRun: [
    { name: "docker", state: "present", version: "29.1.0" },
    { name: "docker buildx", state: "missing" },
    { name: "electron libraries", state: "missing", missing: ["libgtk-3.so.0"] },
    { name: "display", state: "unknown" },
    { name: "sox", state: "missing" },
  ],
  disks: [],
  pauses: [],
};
const snapshot = {
  version: "9",
  buildCommit: null,
  capturedAt: "now",
  freeDiskBytes: 1,
  freeMemoryBytes: 1,
  uptimeSeconds: 1,
  logs: [],
  failures: [],
  truncated: false,
};

function ask(
  checks: string,
  options: {
    nodeId?: string | null;
    environmentType?: string;
    answer?: () => unknown;
    needs?: () => unknown;
    timeoutMs?: number;
  } = {},
) {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const answer = options.answer ?? (() => ({ ...snapshot, machine }));
  const invoke = (async (command: string, args: Record<string, unknown>) => {
    calls.push({ command, args });
    if (command === "get_project_machine_needs")
      return options.needs?.() ?? { needs: [], checks: [], problem: null };
    if (command === "invoke_on_node") return { outcome: "ok", result: await answer() };
    return answer();
  }) as ControlMcpInvoker;
  const result = checksNeedOf(
    invoke,
    {
      projectId: "p",
      nodeId: options.nodeId ?? null,
      environmentType: options.environmentType ?? "local",
      pipeline: {
        taskSnapshot: { title: "", description: `## Checks\n${checks}`, acceptanceCriteria: "" },
      } as never,
    },
    options.timeoutMs,
  );
  return { result, calls };
}

describe("what a started build's checks need of its machine", () => {
  test("names what is missing, with the check that needs it, here and on another machine", async () => {
    for (const nodeId of [null, "bk_leaf"]) {
      const { result, calls } = ask("- `docker buildx build .`\n- `electron .`", { nodeId });
      const { checksNeed } = await result;
      expect(checksNeed!.missing).toEqual([
        { name: "docker buildx", check: "docker buildx build ." },
        { name: "electron libraries", check: "electron .", libraries: ["libgtk-3.so.0"] },
      ]);
      expect(checksNeed!.unknown).toEqual([{ name: "display", check: "electron ." }]);
      expect(checksNeed!.note).toContain("The build started all the same.");
      // Only the part that needs no link proof, so it reads no log and no process.
      const read = calls.at(-1)!;
      expect(nodeId ? read.args.args : read.args).toMatchObject({
        machine: true,
        machineOnly: true,
      });
    }
  });

  test("a project's own rule adds what its checks need", async () => {
    const needs = () => ({
      needs: [],
      checks: [{ when: ["audio"], needs: ["sox"] }],
      problem: null,
    });
    const { result } = ask("- `bun run test:audio`", { needs });
    expect((await result).checksNeed!.missing).toEqual([
      { name: "sox", check: "bun run test:audio" },
    ]);
  });

  test("a project's many names do not hide a missing built-in, and the rest is unknown", async () => {
    const own = Array.from({ length: 40 }, (_, index) => `tool${index}`);
    const needs = () => ({
      needs: [],
      checks: [
        { when: ["buildx"], needs: own.slice(0, 32) },
        { when: ["build ."], needs: own.slice(32) },
      ],
      problem: null,
    });
    const answer = () => ({
      ...snapshot,
      machine: {
        ...machine,
        canRun: [...machine.canRun, ...own.map((name) => ({ name, state: "present" }))].slice(
          0,
          37,
        ),
      },
    });
    const { result, calls } = ask("- `docker buildx build .`", { needs, answer });
    const { checksNeed } = await result;
    expect(calls.at(-1)!.args.lookFor).toEqual(own.slice(0, 32));
    expect(checksNeed!.missing!.map(({ name }) => name)).toEqual(["docker buildx"]);
    expect(checksNeed!.unknown!.map(({ name }) => name)).toEqual(own.slice(32));
  });

  test("a project lookup that hangs leaves time to ask the machine", async () => {
    const { result } = ask("- `docker buildx ls`", {
      needs: () => new Promise<never>(() => undefined),
      timeoutMs: 400,
    });
    expect((await result).checksNeed!.missing).toEqual([
      { name: "docker buildx", check: "docker buildx ls" },
    ]);
  });

  test("says nothing when nothing is needed or missing, or the build runs in a container", async () => {
    const none = ask("- `./check.sh`");
    expect(await none.result).toEqual({});
    expect(none.calls.map(({ command }) => command)).toEqual(["get_project_machine_needs"]);
    expect(await ask("- `docker ps`").result).toEqual({});
    const container = ask("- `docker buildx ls`", { environmentType: "containerized" });
    expect(await container.result).toEqual({});
    expect(container.calls).toEqual([]);
  });

  test("never fails or holds up a start: an older, broken or silent machine is unknown", async () => {
    for (const answer of [
      () => snapshot,
      () => ({ nonsense: true }),
      () => {
        throw new Error("/home/someone refused");
      },
      () => new Promise<never>(() => undefined),
    ]) {
      const started = performance.now();
      const { checksNeed } = await ask("- `docker ps`", { answer, timeoutMs: 100 }).result;
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(checksNeed!.unknown).toEqual([{ name: "docker", check: "docker ps" }]);
      expect(checksNeed!.note).toStartWith("The build started all the same.");
      expect(JSON.stringify(checksNeed)).not.toContain("someone");
    }
  });
});
