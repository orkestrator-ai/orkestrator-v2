import { describe, expect, test } from "bun:test";
import {
  applyBuildPipelineLive,
  extractBuildPipelineLive,
  omitBuildPipelineLive,
} from "./build-pipeline-live";

const snapshot = {
  id: "p1",
  phase: "building",
  backendRevision: 3,
  sessions: [
    { sessionKey: "build", status: "running", tokenCount: 10, messageRevision: 2, label: "Build" },
    { sessionKey: "review", status: "idle", label: "Review" },
  ],
};

describe("build pipeline live fields", () => {
  test("extract, omit and apply round-trip a snapshot", () => {
    const live = extractBuildPipelineLive(snapshot)!;
    expect(live.fields).toEqual({ backendRevision: 3 });
    expect(live.sessions).toEqual([
      ["build", { tokenCount: 10, messageRevision: 2 }],
      ["review", {}],
    ]);
    const control = omitBuildPipelineLive(snapshot);
    expect(control.sessions[0]).toEqual({ sessionKey: "build", status: "running", label: "Build" });
    expect(snapshot.sessions[0]!.tokenCount).toBe(10);
    expect(applyBuildPipelineLive(control, live)).toEqual(snapshot);
  });

  test("apply replaces live fields, clears absent ones and keeps the rest", () => {
    const held = {
      ...snapshot,
      sessions: [{ ...snapshot.sessions[0]!, messages: ["kept"] }, snapshot.sessions[1]!],
    };
    const next = applyBuildPipelineLive(held, {
      fields: { backendRevision: 4 },
      sessions: [
        ["build", { tokenCount: 20 }],
        ["review", {}],
      ],
    })!;
    expect(next.backendRevision).toBe(4);
    expect(next.sessions[0] as unknown).toEqual({
      sessionKey: "build",
      status: "running",
      label: "Build",
      messages: ["kept"],
      tokenCount: 20,
    });
  });

  test("a patch for other sessions does not apply", () => {
    const live = extractBuildPipelineLive(snapshot)!;
    expect(applyBuildPipelineLive(snapshot, { ...live, sessions: live.sessions.slice(1) })).toBe(
      null,
    );
    expect(
      applyBuildPipelineLive(snapshot, {
        ...live,
        sessions: [live.sessions[1]!, live.sessions[0]!],
      }),
    ).toBe(null);
  });
});
