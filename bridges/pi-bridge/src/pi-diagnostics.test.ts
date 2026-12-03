import { describe, expect, test } from "bun:test";
import { newSessionState } from "./agent-session.js";
import { redactPaths, reportRuntimeDiagnostics, withPiNoticeFields } from "./pi-diagnostics.js";

describe("Pi runtime diagnostics", () => {
  test("each becomes one provider notice with Pi's severity, paths cut, a stable id", () => {
    const state = newSessionState();
    let pending = [
      {
        type: "error",
        message: 'Extension "/home/someone/.pi/agent/extensions/llm.ts" error: bad provider',
      },
      { type: "info", message: "Flag --fast applied" },
      { type: "warning", message: "models.json error: Unexpected end of JSON input" },
    ];
    state.runtime = {
      takeUnreportedDiagnostics: () => pending.splice(0),
    } as unknown as NonNullable<typeof state.runtime>;

    reportRuntimeDiagnostics(state);
    reportRuntimeDiagnostics(state);
    pending = [];

    const notices = state.health.listNotices().map(withPiNoticeFields);
    expect(notices).toHaveLength(3);
    const [extension, info, models] = notices;
    expect(extension).toMatchObject({
      message: 'Extension "llm.ts" error: bad provider',
      method: "session/diagnostics",
      severity: "error",
      source: "provider",
    });
    expect(extension!.id).toMatch(/^pi:extension-diagnostic:[0-9a-f]{8}$/);
    expect(extension!.code).toBe("extension-diagnostic");
    expect(withPiNoticeFields(extension!).id).toBe(extension!.id);
    expect(info).toMatchObject({ severity: "info", method: "session/diagnostics" });
    expect(info!.id).not.toBe(extension!.id);
    expect(models).toMatchObject({
      code: "config-not-applied",
      id: "pi:config-not-applied",
      method: "models/config",
      severity: "warning",
      occurrences: [expect.objectContaining({ detail: "Unexpected end of JSON input" })],
    });
  });

  test("a runtime that cannot report leaves no notice, and other notices keep no id", () => {
    const state = newSessionState();
    state.runtime = {
      takeUnreportedDiagnostics: () => {
        throw new Error("disposed");
      },
    } as unknown as NonNullable<typeof state.runtime>;
    reportRuntimeDiagnostics(state);
    expect(state.health.listNotices()).toEqual([]);
    expect(withPiNoticeFields({ message: "x", method: "extension/load" })).toEqual({
      message: "x",
      method: "extension/load",
    });
  });

  test("absolute paths keep only their last segment", () => {
    expect(redactPaths("cannot read /Users/a/b/models.json now")).toBe(
      "cannot read models.json now",
    );
    expect(redactPaths("C:\\Users\\a\\x.ts failed")).toBe("x.ts failed");
    expect(redactPaths("no paths here")).toBe("no paths here");
  });
});
