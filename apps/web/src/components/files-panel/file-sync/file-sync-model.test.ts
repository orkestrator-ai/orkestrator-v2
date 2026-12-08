import { describe, expect, test } from "bun:test";
import {
  canPreview,
  comparisonLabel,
  confirmationText,
  planSync,
  type HeldComparison,
} from "./file-sync-model";

const held = (nodeId: string, rest: Partial<HeldComparison>): HeldComparison => ({
  nodeId,
  status: "text",
  fingerprint: `fp-${nodeId}`,
  sourceFingerprint: "src",
  ...rest,
});

describe("file sync plan", () => {
  test("splits ticked machines into overwrite, create and same, and sends what the user saw", () => {
    const comparisons = new Map<string, HeldComparison | "loading">([
      ["a", held("a", { status: "text", added: 2, removed: 1 })],
      ["b", held("b", { status: "differs" })],
      ["c", held("c", { status: "new", fingerprint: "absent" })],
      ["d", held("d", { status: "same" })],
      ["e", held("e", { status: "error", fingerprint: undefined, error: "x" })],
      ["unticked", held("unticked", {})],
    ]);
    const plan = planSync(["a", "b", "c", "d", "e"], comparisons);
    expect(plan.overwrite).toEqual(["a", "b"]);
    expect(plan.create).toEqual(["c"]);
    expect(plan.same).toEqual(["d"]);
    expect(plan.targets).toEqual([
      { nodeId: "a", fingerprint: "fp-a" },
      { nodeId: "b", fingerprint: "fp-b" },
      { nodeId: "c", fingerprint: "absent" },
      { nodeId: "d", fingerprint: "fp-d" },
    ]);
    expect(plan.sourceFingerprint).toBe("src");
    expect(plan.pending).toBe(false);
    expect(plan.sourceChanged).toBe(false);
  });

  test("is pending while a ticked machine loads, and notices a source that changed between comparisons", () => {
    const loading = planSync(["a"], new Map([["a", "loading" as const]]));
    expect(loading.pending).toBe(true);
    const changed = planSync(
      ["a", "b"],
      new Map([
        ["a", held("a", { sourceFingerprint: "one" })],
        ["b", held("b", { sourceFingerprint: "two" })],
      ]),
    );
    expect(changed.sourceChanged).toBe(true);
    expect(changed.sourceFingerprint).toBeNull();
  });

  test("confirmation wording counts files, machines and creations", () => {
    expect(confirmationText({ overwrite: ["a", "b"], create: [] })).toBe(
      "You're about to overwrite 2 files on 2 machines.",
    );
    expect(confirmationText({ overwrite: ["a"], create: ["c"] })).toBe(
      "You're about to overwrite 1 file on 1 machine and create the file on 1 machine.",
    );
    expect(confirmationText({ overwrite: [], create: ["c", "d"] })).toBe(
      "You're about to create the file on 2 machines.",
    );
  });

  test("labels and preview availability", () => {
    expect(comparisonLabel("loading")).toBe("Comparing…");
    expect(comparisonLabel(held("a", { added: 3, removed: 1 }))).toBe("+3 −1");
    expect(comparisonLabel(held("a", { status: "new", added: 4 }))).toBe("New file (+4)");
    expect(comparisonLabel(held("a", { status: "new" }))).toBe("New file");
    expect(comparisonLabel(held("a", { status: "same" }))).toBe("Same");
    expect(comparisonLabel(held("a", { status: "differs" }))).toBe("Differs");
    expect(comparisonLabel(held("a", { status: "error", error: "Nope." }))).toBe("Nope.");
    expect(canPreview(held("a", {}))).toBe(true);
    expect(canPreview(held("a", { status: "new", added: 1 }))).toBe(true);
    expect(canPreview(held("a", { status: "new" }))).toBe(false);
    expect(canPreview(held("a", { status: "differs" }))).toBe(false);
    expect(canPreview("loading")).toBe(false);
  });
});
