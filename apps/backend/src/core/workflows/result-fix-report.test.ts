import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KEPT_ENTRY_NOTE_PREFIX,
  splitKeptEntryNotes,
} from "@orkestrator/protocol/fix-report-entries";
import { graphBuiltInType, validateGraphArtifactValue } from "@orkestrator/protocol/graphs/types";
import {
  WORKFLOW_RESULT_MAX_BYTES,
  type WorkflowResultSlotInput,
} from "@orkestrator/protocol/workflow-results";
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
  tests: [
    {
      kind: "file",
      target: "src/a.test.ts",
      reason: "Covers the fix.",
      tests: null,
      section: null,
    },
  ],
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

  test("reaches the session's next slot when the one in between was never prepared", async () => {
    const first = await prepare();
    await service.submit(scope, first, blocked);
    await service.close(first, "superseded");
    const never = crypto.randomUUID();
    service.carryRefusedEntries(first, never);
    restart();
    const last = crypto.randomUUID();
    service.carryRefusedEntries(never, last);
    await prepare({ resultKey: last });
    await service.submit(scope, last, clean);
    expect(await kept(last)).toEqual(KEPT);
    // Moved, not copied: the slot that was skipped has nothing left to give.
    await prepare({ resultKey: never });
    await service.submit(scope, never, clean);
    expect(await kept(never)).toEqual([]);
  });

  test("reaches a slot another connection prepares around the handover", async () => {
    const other = new WorkflowResultService(dataDir);
    try {
      for (const order of ["prepared-first", "closed-first", "prepared-twice"] as const) {
        const key = await prepare();
        await service.submit(scope, key, blocked);
        const successor = crypto.randomUUID();
        const slot = {
          kind: "address-findings-result" as const,
          ...scope,
          provider: "claude" as const,
          resultKey: successor,
        };
        // Each connection read the store before the other one wrote.
        await other.status(scope, key);
        if (order !== "closed-first") await other.prepare(slot);
        await service.close(key, "superseded", successor);
        if (order !== "prepared-first") await other.prepare(slot);
        await other.submit(scope, successor, clean);
        expect(await kept(successor)).toEqual(KEPT);
      }
    } finally {
      other.closeStorage();
    }
  });

  test("keeps its entries beside a report at the limits of its size and number of notes", async () => {
    const notes = Array.from({ length: 512 }, (_, index) => `note ${index}`);
    const room = WORKFLOW_RESULT_MAX_BYTES - JSON.stringify({ ...clean, notes }).length - 200;
    const full = {
      ...clean,
      notes: [
        ...notes.slice(0, 500),
        ...notes.slice(500).map((note) => note.padEnd(room / 12, "x")),
      ],
    };
    const inputs: Array<Partial<WorkflowResultSlotInput>> = [
      {},
      slots.find(([name]) => name.includes("@2"))![1],
    ];
    for (const input of inputs) {
      const key = await prepare({ ...input, resultKey: crypto.randomUUID() });
      await service.submit(scope, key, { ...clean, limitations: [LIMITATION] });
      expect(await service.submit(scope, key, full)).toMatchObject({ ok: true });
      expect(await kept(key)).toEqual([`limitation: ${LIMITATION}`]);
      const stored = await service.structured(key);
      // The artifact store has the last word on a graph's report.
      if (input.kind === "graph-output" && stored?.ok)
        expect(
          validateGraphArtifactValue(
            graphBuiltInType("address-findings-result@2")!,
            stored.value as object,
          ),
        ).toEqual([]);
    }
  });

  test("is not settled by an excuse its contract refuses", async () => {
    for (const context of [undefined, { type: "multi-review-address-findings" as const }]) {
      const key = await prepare({ context });
      await service.submit(scope, key, { ...blocked, limitations: [] });
      const excused = { ...blocked.commandsRun[0], excusedFailures: [] };
      expect(await service.submit(scope, key, { ...clean, commandsRun: [excused] })).toMatchObject({
        ok: false,
      });
      await service.submit(scope, key, clean);
      expect(await kept(key)).toEqual([KEPT[0]!]);
    }
  });

  test("cannot be imitated by the agent's own note", async () => {
    const key = await prepare();
    await service.submit(scope, key, {
      ...clean,
      notes: [`${KEPT_ENTRY_NOTE_PREFIX}limitation: made up`],
    });
    expect(await kept(key)).toEqual([]);
  });

  test("of a turn without a slot is remembered under its owner's key until that lets go", () => {
    const owner = {
      kind: "address-findings-result" as const,
      ...scope,
      provider: "claude" as const,
    };
    const read = () => service.refusedReportEntries("owner").map(({ text }) => text);
    expect(read()).toEqual([]);
    service.rememberRefusedReport("owner", owner, blocked, {});
    restart();
    expect(read()).toEqual([COMMAND, LIMITATION]);
    const passed = { command: COMMAND, result: "passed", summary: "Passed." };
    service.rememberRefusedReport("owner", owner, { ...blocked, commandsRun: [passed] }, {});
    expect(read()).toEqual([LIMITATION]);
    service.forgetRefusedReport("owner");
    service.forgetRefusedReport("owner");
    restart();
    expect(read()).toEqual([]);
  });

  test("does not leak into a slot that does not replace it", async () => {
    const key = await prepare();
    await service.submit(scope, key, blocked);
    const other = await prepare();
    await service.submit(scope, other, clean);
    expect(await kept(other)).toEqual([]);
  });
});
