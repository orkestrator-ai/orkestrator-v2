import { buildNativeComposerPrompt } from "@/lib/chat/design-opening-context";
import { describe, expect, mock, test } from "bun:test";
import type { DesignCanvas } from "@orkestrator/protocol/design-canvas";
import type {
  DesignCapabilities,
  DesignOperationStatus,
  DesignReadiness,
} from "@orkestrator/protocol/design-operations";
import { SYSTEM_INSTRUCTIONS_FRAME_OPEN } from "@orkestrator/protocol/review-evidence-frames";
import { userPromptDisplayText } from "@/lib/chat/user-prompt-display";
import { DesignClientError, getCapabilities, resetCapabilities } from "@/lib/design-client";
import { invoke } from "@/lib/native/backend";
import {
  buildDesignAgentPrompt,
  designAgentOpening,
  importAndOpenDesign,
  loadDesignReadiness,
  readDesignImport,
  runDesignLifecycle,
  validateDesignName,
} from "./design-launch";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;

const canvas = {
  format: "orkdes",
  version: 1,
  id: "64d58108-a2a1-46d8-a8ae-459d98fb6e06",
  environmentId: "env",
  name: "Design",
  revision: 1,
  frames: [],
} satisfies DesignCanvas;

describe("design inputs", () => {
  test("validates trimmed, non-blank names of at most 120 characters", () => {
    expect(validateDesignName("   ")).toContain("Enter a name");
    expect(validateDesignName("x".repeat(121))).toContain("120");
    expect(validateDesignName(`  ${"x".repeat(120)}  `)).toBeNull();
  });

  test("the agent guidance recommends compact, conflict-safe tools and save_canvas", () => {
    const prompt = buildDesignAgentPrompt("canvas-1", "Mock it up");
    const context = designAgentOpening(
      { id: "canvas-1", name: "Design" },
      "",
      "tab-design-context",
    );
    if (context.kind !== "context") throw new Error("expected a context opening");
    const firstMessage = buildNativeComposerPrompt("Mock it up", "tab", [context.annotation]);
    for (const expected of [
      "Canvas ID: canvas-1",
      "get_canvas_summary",
      "get_frame",
      'response:"compact"',
      "re-read the frame",
      "capture_frame",
      "save_canvas",
      "replaceFingerprint",
    ]) {
      expect(prompt).toContain(expected);
      expect(firstMessage).toContain(expected);
    }
  });

  test("frames the canvas guidance so the transcript shows only the brief", () => {
    const prompt = buildDesignAgentPrompt("canvas-1", "  Mock up the sidebar  ");
    expect(prompt.startsWith(SYSTEM_INSTRUCTIONS_FRAME_OPEN)).toBe(true);
    expect(prompt).toContain("Canvas ID: canvas-1");
    expect(prompt.endsWith("\n\nMock up the sidebar")).toBe(true);
    expect(userPromptDisplayText(prompt)).toBe("Mock up the sidebar");
  });

  test("only a brief produces an opening prompt; none is invented", () => {
    expect(designAgentOpening({ id: "canvas-1", name: "Design" }, "  ", "c").kind).toBe("context");
    const opening = designAgentOpening({ id: "canvas-1", name: "Design" }, " Go ", "c");
    expect(opening.kind).toBe("prompt");
    if (opening.kind === "prompt") expect(userPromptDisplayText(opening.prompt)).toBe("Go");
  });
});

describe("design import", () => {
  const file = (name: string, text: string, type = "application/json", size = text.length) => ({
    name,
    type,
    size,
    text: async () => text,
  });
  const valid = JSON.stringify({ format: "orkdes", version: 1 });

  test("accepts a version-1 .orkdes document", async () => {
    expect(await readDesignImport(file("a.orkdes", valid, ""))).toBe(valid);
  });

  test("rejects wrong type, oversize, malformed, foreign and future files", async () => {
    await expect(readDesignImport(file("a.png", valid, "image/png"))).rejects.toThrow(".orkdes");
    await expect(
      readDesignImport(file("a.orkdes", valid, "", 4 * 1024 * 1024 + 1)),
    ).rejects.toThrow("4 MiB");
    await expect(readDesignImport(file("a.orkdes", "{"))).rejects.toThrow("not a valid");
    await expect(readDesignImport(file("a.json", "{}"))).rejects.toThrow("not an .orkdes");
    await expect(
      readDesignImport(file("a.orkdes", JSON.stringify({ format: "orkdes", version: 2 }))),
    ).rejects.toThrow("version 2 is not supported");
  });

  test("keeps an import that cannot be opened yet", async () => {
    const result = await importAndOpenDesign({
      document: "{}",
      importCanvas: async () => canvas,
      openCanvas: () => "No room",
    });
    expect(result).toEqual({ canvas, opened: false, openError: "No room" });
  });
});

const capabilities = { protocolVersion: 2, sessions: true, lifecycle: true } as DesignCapabilities;

describe("loadDesignReadiness", () => {
  test("maps v2 readiness into separate backend, storage and renderer facts", async () => {
    const readiness = mock(async (): Promise<DesignReadiness> => ({
      capabilities,
      storage: { available: true, canvases: 3, limit: 256 },
      renderer: {
        state: "missing-executable",
        ready: false,
        message: "install",
        queued: 0,
        running: 0,
        generation: 0,
        executableConfigured: false,
      },
    }));
    const view = await loadDesignReadiness(true, {
      capabilities: async () => capabilities,
      readiness,
    });
    expect(readiness).toHaveBeenCalledWith(true);
    expect(view.protocol).toBe("v2");
    expect(view.backend.state).toBe("connected");
    expect(view.storage).toEqual({ state: "available", canvases: 3, limit: 256 });
    expect(view.renderer.state).toBe("missing-executable");
  });

  test("a backend without design_capabilities is refused, not read as v1", async () => {
    resetCapabilities();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (command: string) => {
      throw new Error(`Unknown backend command: ${command}`);
    });
    const readiness = mock(async (): Promise<DesignReadiness> => {
      throw new Error("must not be called");
    });
    const view = await loadDesignReadiness(true, {
      capabilities: () => getCapabilities("old-backend"),
      readiness,
    });
    expect(readiness).not.toHaveBeenCalled();
    expect(view.protocol).toBe("unknown");
    expect(view.capabilities).toBeNull();
    expect(view.backend.state).toBe("failed");
    expect(view.backend.message).toMatch(/too old for the design canvas/);
    expect(view.renderer.state).toBe("unknown");
    // Nothing falls back to the retired `design_status` command.
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual(["design_capabilities"]);
    invokeMock.mockReset();
    invokeMock.mockImplementation(() => Promise.resolve());
    resetCapabilities();
  });

  test("reports a disconnected backend without guessing renderer state", async () => {
    const view = await loadDesignReadiness(true, {
      capabilities: async () => {
        throw new Error("Failed to fetch");
      },
      readiness: async () => {
        throw new Error("unreachable");
      },
    });
    expect(view.backend.state).toBe("disconnected");
    expect(view.renderer.state).toBe("unknown");
  });

  test("a storage failure is distinct from a disconnected backend", async () => {
    const view = await loadDesignReadiness(false, {
      capabilities: async () => capabilities,
      readiness: async () => {
        throw new DesignClientError({ code: "storage", message: "disk full", retry: "never" });
      },
    });
    expect(view.backend.state).toBe("connected");
    expect(view.storage).toEqual({ state: "unavailable", message: "disk full" });
  });
});

describe("lifecycle helpers", () => {
  test("lifecycle operations resolve only when committed", async () => {
    const status = (state: DesignOperationStatus["state"], extra = {}) =>
      ({
        token: "t",
        canvasId: "c",
        kind: "rename_canvas",
        state,
        ...extra,
      }) as DesignOperationStatus;
    const prepare = mock(async (_environmentId: string, _descriptor: unknown) => ({
      token: "t",
      canvasId: "c",
      state: "prepared" as const,
      expiresAt: "",
    }));
    let next = status("committed");
    const execute = mock(async () => next);
    const api = { prepare, execute } as never;
    await expect(
      runDesignLifecycle(
        "env",
        "c",
        { kind: "rename_canvas", name: "B" },
        { canvasRevision: 3 },
        api,
      ),
    ).resolves.toBe(next);
    expect(prepare.mock.calls[0]?.[1]).toMatchObject({
      canvasId: "c",
      input: { kind: "rename_canvas", name: "B" },
      preconditions: { canvasRevision: 3 },
    });
    next = status("rejected", {
      failure: { code: "conflict", message: "changed", retry: "after-refresh" },
    });
    const rejected = await runDesignLifecycle("env", "c", { kind: "delete_canvas" }, {}, api).catch(
      (reason) => reason,
    );
    expect(rejected).toBeInstanceOf(DesignClientError);
    expect(rejected.failure.code).toBe("conflict");
    next = status("executing");
    const pending = await runDesignLifecycle("env", "c", { kind: "delete_canvas" }, {}, api).catch(
      (reason) => reason,
    );
    expect(pending.failure.code).toBe("unknown-outcome");
  });
});
