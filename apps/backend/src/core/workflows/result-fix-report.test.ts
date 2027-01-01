import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitKeptEntryNotes } from "@orkestrator/protocol/fix-report-entries";
import { graphBuiltInType } from "@orkestrator/protocol/graphs/types";
import type { WorkflowResultSlotInput } from "@orkestrator/protocol/workflow-results";
import { graphOutputSlotInput } from "./result-graph-output.js";
import { WorkflowResultService } from "./result-service.js";

const scope = { environmentId: "env-1", projectId: "project-1" };
const COMMAND = "bun test src/a.test.ts";
const LIMITATION = "Not tested on Windows.";

const clean = {
  complete: true,
  summary: "Fixed the regression.",
  filesChanged: ["src/a.ts"],
  commandsRun: [] as Array<Record<string, unknown>>,
  notes: [] as string[],
  limitations: [] as string[],
};
const blocked = {
  ...clean,
  commandsRun: [{ command: COMMAND, result: "failed", summary: "3 tests failed." }],
  limitations: [LIMITATION],
};
const KEPT = [`failed check \`${COMMAND}\` (3 tests failed.)`, `limitation: ${LIMITATION}`];
const testList = {
  tests: [{ kind: "file", target: "src/a.test.ts", reason: "Covers the fix." }],
  checks: [],
  testFilesCommand: null,
  fullSuiteCommand: null,
  fullSuiteRequest: null,
  notCovered: [],
  noTestsReason: null,
  cannotRunHere: [],
};

let dataDir: string;
let service: WorkflowResultService;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "ork-fix-report-"));
  service = new WorkflowResultService(dataDir);
});

afterEach(async () => {
  service.closeStorage();
  await rm(dataDir, { recursive: true, force: true });
});

/** The same data directory after a backend restart. */
function restart(): void {
  service.closeStorage();
  service = new WorkflowResultService(dataDir);
}

async function prepare(input: Partial<WorkflowResultSlotInput> = {}): Promise<string> {
  const resultKey = input.resultKey ?? crypto.randomUUID();
  await service.prepare({
    kind: "address-findings-result",
    ...scope,
    provider: "claude",
    ...input,
    resultKey,
  });
  return resultKey;
}

async function kept(resultKey: string): Promise<string[]> {
  const result = await service.structured<{ notes: string[] }>(resultKey);
  if (!result?.ok) throw new Error("The report was not accepted");
  return splitKeptEntryNotes(result.value.notes).kept;
}

describe("a refused Fix report", () => {
  const slots: Array<[string, Partial<WorkflowResultSlotInput>, object]> = [
    ["a pipeline Fix", {}, {}],
    ["a Build hand-over", { kind: "implementation-handover" }, { testList }],
    ["a Multi Review Fix", { context: { type: "multi-review-address-findings" } }, {}],
    ...(["address-findings-result@1", "address-findings-result@2"] as const).map(
      (type): [string, Partial<WorkflowResultSlotInput>, object] => [
        `a graph's ${type} port`,
        graphOutputSlotInput(
          { resultKey: crypto.randomUUID(), ...scope, provider: "claude" },
          { name: "result" },
          graphBuiltInType(type)!,
        ),
        {},
      ],
    ),
  ];

  test.each(slots)(
    "of %s names its blockers, and what the next one drops stays in the result",
    async (_name, input, extra) => {
      const excuse =
        input.context?.type === "graph-output" && input.context.artifactType.endsWith("@2");
      const commands = excuse
        ? blocked.commandsRun.map((entry) => ({ ...entry, excusedFailures: null }))
        : blocked.commandsRun;
      const key = await prepare(input);
      const refused = await service.submit(scope, key, {
        ...blocked,
        commandsRun: commands,
        ...extra,
      });
      if (refused.ok) throw new Error("The report was accepted");
      expect(refused.error.nextAction).toBe("correct");
      const messages = refused.error.issues!.map(({ message }) => message).join("\n");
      expect(messages).toContain(COMMAND);
      expect(messages).toContain(LIMITATION);
      expect(messages).toContain("Do not remove an entry");

      expect(await service.submit(scope, key, { ...clean, ...extra })).toMatchObject({ ok: true });
      expect(await kept(key)).toEqual(KEPT);
      // Sending the accepted report again is still a duplicate of it.
      expect(await service.submit(scope, key, { ...clean, ...extra })).toMatchObject({
        ok: true,
        duplicate: true,
      });
    },
  );

  test("leaves no trace once the next report accounts for its entries", async () => {
    const key = await prepare();
    await service.submit(scope, key, blocked);
    const honest = { ...blocked, complete: false };
    expect(await service.submit(scope, key, honest)).toMatchObject({ ok: true });
    expect((await service.structured(key))!).toMatchObject({ value: honest });
  });

  test("counts when only the validation tool refused it, without spending a correction", async () => {
    const key = await prepare();
    expect(await service.validate(scope, key, blocked)).toMatchObject({ ok: false });
    expect(await service.projection(key)).toBe("preparing");
    const validated = await service.validate(scope, key, clean);
    if (!validated.ok) throw new Error("The clean report was refused");
    expect(await service.submitValidated(scope, key, validated.validatedDigest!)).toMatchObject({
      ok: true,
    });
    expect(await kept(key)).toEqual(KEPT);
  });

  test("is remembered across a backend restart", async () => {
    const key = await prepare();
    await service.submit(scope, key, blocked);
    restart();
    await service.submit(scope, key, clean);
    expect(await kept(key)).toEqual(KEPT);
  });

  test("is remembered by the slot that replaces it, whenever that one is prepared", async () => {
    for (const successorFirst of [false, true]) {
      const key = await prepare();
      const successor = crypto.randomUUID();
      await service.submit(scope, key, blocked);
      if (successorFirst) await prepare({ resultKey: successor });
      await service.close(key, "superseded", successor);
      restart();
      if (!successorFirst) await prepare({ resultKey: successor });
      await service.submit(scope, successor, clean);
      expect(await kept(successor)).toEqual(KEPT);
    }
  });

  test("can be carried over after its slot was closed, but not from a live or cancelled one", async () => {
    const paused = await prepare();
    await service.submit(scope, paused, blocked);
    await service.close(paused, "superseded");
    const resumed = crypto.randomUUID();
    service.carryRefusedEntries(paused, resumed);
    await prepare({ resultKey: resumed });
    await service.submit(scope, resumed, clean);
    expect(await kept(resumed)).toEqual(KEPT);

    const live = await prepare();
    await service.submit(scope, live, blocked);
    const cancelled = await prepare();
    await service.submit(scope, cancelled, blocked);
    await service.close(cancelled, "cancelled");
    for (const source of [live, cancelled]) {
      const other = await prepare();
      service.carryRefusedEntries(source, other);
      await service.submit(scope, other, clean);
      expect(await kept(other)).toEqual([]);
    }
  });

  test("does not leak into a slot that does not replace it", async () => {
    const key = await prepare();
    await service.submit(scope, key, blocked);
    const other = await prepare();
    await service.submit(scope, other, clean);
    expect(await kept(other)).toEqual([]);
  });
});
