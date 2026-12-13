import { DESIGN_MAX_DOCUMENT_BYTES, type DesignCanvas } from "@orkestrator/protocol/design-canvas";
import { designAgentInstructions } from "@orkestrator/protocol/design-operations";
import type {
  DesignCapabilities,
  DesignLibraryPage,
  DesignOperationInput,
  DesignOperationStatus,
  DesignPreconditions,
  DesignReadiness,
  DesignRendererState,
} from "@orkestrator/protocol/design-operations";
import {
  classifyTransportError,
  DesignClientError,
  designApiFor,
  designBackendKeyFor,
  failureOf,
  getCapabilities,
  type DesignV2Api,
} from "@/lib/design-client";
import {
  normalizeTranscriptAnnotationText,
  type TranscriptAnnotation,
} from "@/lib/chat/transcript-annotations";
import type { NodeScope } from "@/lib/node-scope/node-scope";

// ---------------------------------------------------------------------------
// New design inputs
// ---------------------------------------------------------------------------

export const DESIGN_NAME_MAX = 120;
export const DESIGN_BRIEF_MAX = 20_000;

export type DesignAgent = "claude" | "codex";
export const DESIGN_AGENTS: readonly DesignAgent[] = ["claude", "codex"];
export const DESIGN_AGENT_LABELS: Record<DesignAgent, string> = {
  claude: "Claude",
  codex: "Codex",
};

/** Returns a user-facing problem with the name, or null when it is usable. */
export function validateDesignName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a name for the design.";
  if (trimmed.length > DESIGN_NAME_MAX) return `Use at most ${DESIGN_NAME_MAX} characters.`;
  return null;
}

export type DesignFramePresetId = "none" | "desktop" | "mobile";

export const DESIGN_FRAME_PRESETS: Record<
  DesignFramePresetId,
  { label: string; width?: number; height?: number }
> = {
  none: { label: "No initial frame" },
  desktop: { label: "Desktop 1440×900", width: 1440, height: 900 },
  mobile: { label: "Mobile 390×844", width: 390, height: 844 },
};

export const DESIGN_BRIEF_EXAMPLES = [
  "Review this repository and mock up a cleaner settings page.",
  "Design an onboarding flow for first-time users in three screens.",
  "Explore two alternative layouts for the dashboard header.",
];

export const DESIGN_CONTENT_EXPLANATION =
  "Designs are static HTML/CSS with embedded resources (inline CSS, data-URL images and fonts). Authored scripts and remote resources are blocked.";

/**
 * The canvas guidance is provider-only, so it travels in a system-instructions
 * frame: the agent receives it, while the transcript shows only the brief.
 */
export function buildDesignAgentPrompt(canvasId: string, brief: string): string {
  const guidance = designAgentInstructions(canvasId);
  return `${guidance}\n\n${brief.trim()}`;
}

/**
 * The design workspace's identity as a removable composer annotation,
 * so the user's own first message carries it to the agent.
 */
export function buildDesignAgentContextAnnotation(input: {
  id: string;
  canvasId: string;
  canvasName: string;
}): TranscriptAnnotation {
  return {
    id: input.id,
    source: "design",
    text: normalizeTranscriptAnnotationText(
      [
        "Design workspace",
        `Canvas: ${JSON.stringify(input.canvasName)}`,
        `Canvas ID: ${input.canvasId}`,
      ].join("\n"),
    ),
    comment: "",
  };
}

/**
 * How a new design agent starts. A brief is sent as the opening prompt. With
 * no brief nothing is sent: the canvas identity waits in the composer as
 * design context until the user writes their first message.
 */
export type DesignAgentOpening =
  { kind: "prompt"; prompt: string } | { kind: "context"; annotation: TranscriptAnnotation };

export function designAgentOpening(
  canvas: Pick<DesignCanvas, "id" | "name">,
  brief: string,
  annotationId: string,
): DesignAgentOpening {
  if (brief.trim()) return { kind: "prompt", prompt: buildDesignAgentPrompt(canvas.id, brief) };
  return {
    kind: "context",
    annotation: buildDesignAgentContextAnnotation({
      id: annotationId,
      canvasId: canvas.id,
      canvasName: canvas.name,
    }),
  };
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export interface DesignImportFile {
  name: string;
  size: number;
  type: string;
  text: () => Promise<string>;
}

/** Validates type, size and header before anything is sent to the backend. */
export async function readDesignImport(file: DesignImportFile): Promise<string> {
  const lower = file.name.toLowerCase();
  if (!lower.endsWith(".orkdes") && !lower.endsWith(".json"))
    throw new Error("Choose an .orkdes design file.");
  if (file.type && !/json|octet-stream/i.test(file.type))
    throw new Error("Choose an .orkdes design file.");
  if (file.size > DESIGN_MAX_DOCUMENT_BYTES) throw new Error("Design file exceeds 4 MiB.");
  const text = await file.text();
  if (new TextEncoder().encode(text).byteLength > DESIGN_MAX_DOCUMENT_BYTES)
    throw new Error("Design file exceeds 4 MiB.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("This is not a valid .orkdes design file.");
  }
  const header = parsed as { format?: unknown; version?: unknown } | null;
  if (!header || typeof header !== "object" || header.format !== "orkdes")
    throw new Error("This is not an .orkdes design file.");
  if (header.version !== 1)
    throw new Error(`Design file version ${String(header.version)} is not supported.`);
  return text;
}

export interface DesignImportResult {
  canvas: DesignCanvas;
  opened: boolean;
  openError?: string;
}

/**
 * Imports a document (the backend assigns fresh identities and never copies
 * session/export links) and opens it. An open failure keeps the import: the
 * design is listed in Saved designs and can be reopened once there is room.
 */
export async function importAndOpenDesign(options: {
  document: string;
  importCanvas: (document: string) => Promise<DesignCanvas>;
  openCanvas: (canvasId: string) => string | null;
}): Promise<DesignImportResult> {
  const canvas = await options.importCanvas(options.document);
  const openError = options.openCanvas(canvas.id);
  return openError ? { canvas, opened: false, openError } : { canvas, opened: true };
}

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

export type DesignRendererViewState = DesignRendererState;

export interface DesignReadinessView {
  backend: { state: "connected" | "disconnected" | "unauthorized" | "failed"; message?: string };
  /** "unknown" (with null capabilities) until the backend has answered. */
  protocol: "v2" | "unknown";
  capabilities: DesignCapabilities | null;
  storage: {
    state: "available" | "unavailable" | "unknown";
    canvases?: number;
    limit?: number;
    message?: string;
  };
  renderer: {
    state: DesignRendererViewState;
    ready: boolean;
    message: string;
    queued?: number;
    running?: number;
    executableConfigured?: boolean;
  };
}

export interface DesignReadinessDeps {
  capabilities: () => Promise<DesignCapabilities>;
  readiness: (probe: boolean) => Promise<DesignReadiness>;
}

/** Readiness of `scope`'s node: the design canvas's (plan item 4007). */
export function designReadinessDeps(scope: NodeScope): DesignReadinessDeps {
  return {
    capabilities: () => getCapabilities(designBackendKeyFor(scope), scope),
    readiness: (probe) => designApiFor(scope).readiness(probe),
  };
}

const UNKNOWN_RENDERER = {
  state: "unknown",
  ready: false,
  message: "Renderer not checked.",
} as const;

/**
 * Loads separate backend, storage and renderer facts. `probe` asks a v2
 * backend to actually check the renderer (it caches health for 60s); call it
 * when the dialog opens and on explicit Retry only.
 */
export async function loadDesignReadiness(
  probe: boolean,
  deps: DesignReadinessDeps,
): Promise<DesignReadinessView> {
  let capabilities: DesignCapabilities;
  try {
    capabilities = await deps.capabilities();
  } catch (error) {
    const kind = classifyTransportError(error);
    return {
      backend: {
        state: kind === "unsupported" ? "failed" : kind,
        message: failureOf(error).message,
      },
      protocol: "unknown",
      capabilities: null,
      storage: { state: "unknown" },
      renderer: { ...UNKNOWN_RENDERER },
    };
  }
  try {
    const readiness = await deps.readiness(probe);
    return {
      backend: { state: "connected" },
      protocol: "v2",
      capabilities: readiness.capabilities ?? capabilities,
      storage: {
        state: readiness.storage.available ? "available" : "unavailable",
        canvases: readiness.storage.canvases,
        limit: readiness.storage.limit,
        ...(readiness.storage.message ? { message: readiness.storage.message } : {}),
      },
      renderer: {
        state: readiness.renderer.state,
        ready: readiness.renderer.ready,
        message: readiness.renderer.message,
        queued: readiness.renderer.queued,
        running: readiness.renderer.running,
        executableConfigured: readiness.renderer.executableConfigured,
      },
    };
  } catch (error) {
    const failure = failureOf(error);
    if (failure.code === "disconnected" || failure.code === "forbidden")
      return {
        backend: {
          state: failure.code === "forbidden" ? "unauthorized" : "disconnected",
          message: failure.message,
        },
        protocol: "v2",
        capabilities,
        storage: { state: "unknown" },
        renderer: { ...UNKNOWN_RENDERER },
      };
    return {
      backend: { state: "connected" },
      protocol: "v2",
      capabilities,
      storage: { state: "unavailable", message: failure.message },
      renderer: { ...UNKNOWN_RENDERER },
    };
  }
}

/** The renderer is known to be unusable (not merely busy or unchecked). */
export function rendererUnavailable(view: DesignReadinessView | null): boolean {
  return (
    view !== null &&
    (view.renderer.state === "missing-executable" || view.renderer.state === "launch-failed")
  );
}

// ---------------------------------------------------------------------------
// Library data
// ---------------------------------------------------------------------------

/** One saved-designs library entry. */
export type DesignLibraryItem = DesignLibraryPage["entries"][number];

export type DesignLibraryResult = DesignLibraryPage;

/**
 * Runs one lifecycle operation through prepare + execute and resolves only
 * when it committed (or was a no-op). Anything else is a typed failure.
 */
export async function runDesignLifecycle(
  environmentId: string,
  canvasId: string,
  input: DesignOperationInput,
  preconditions: DesignPreconditions,
  /** The canvas's node: `designApiFor(scope)`. */
  api: Pick<DesignV2Api, "prepare" | "execute">,
): Promise<DesignOperationStatus> {
  const prepared = await api.prepare(environmentId, {
    canvasId,
    input,
    preconditions,
    correlationId: crypto.randomUUID(),
  });
  const status = await api.execute(environmentId, prepared.canvasId, prepared.token, 10_000);
  if (status.state === "committed" || status.state === "no-op") return status;
  if (status.failure) throw new DesignClientError(status.failure);
  throw new DesignClientError({
    code: "unknown-outcome",
    message:
      status.state === "executing" || status.state === "prepared"
        ? "The action is still running. Refresh the list to see its result."
        : `The action did not complete (${status.state}).`,
    retry: "review",
  });
}
