/**
 * Mermaid jobs of the preview worker. Mermaid 13 lays out and draws without a
 * DOM, so a diagram needs no browser: the pinned bundle runs in this
 * short-lived worker process, which the backend supervisor kills at the render
 * deadline. The SVG that leaves here is untrusted; the backend sanitizes and
 * verifies the exact bytes it stores (`mermaid-svg.ts`).
 */
import vm from "node:vm";

import { MERMAID_POLICY } from "@orkestrator/protocol/rich-content-policy";

import {
  RENDERER_BUNDLES,
  loadPinnedBundle,
  mermaidRendererBundleHash,
} from "./dependency-manifest.js";
import { JobFailure } from "./preview-worker-browser.js";
import type { WorkerEvent, WorkerJobPackage, WorkerResult } from "./preview-worker-protocol.js";

interface MermaidRenderOutput {
  svg: string;
  diagramType: string;
}

interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, source: string): Promise<MermaidRenderOutput>;
}

/** The fields of a `MermaidError` this worker reads. */
interface MermaidErrorShape {
  code?: string;
  message?: string;
  shortMessage?: string;
  line?: number;
  column?: number;
  diagnostics?: ReadonlyArray<{ code?: string }>;
}

/**
 * Config keys diagram text (front matter, init directives) may not set. Mermaid
 * itself never lets text change the security level or the limits.
 */
const SECURE_KEYS = [
  "secure",
  "securityLevel",
  "startOnLoad",
  "maxTextSize",
  "maxEdges",
  "flowchart",
  "theme",
  "themeVariables",
  "fontFamily",
  "altFontFamily",
  "arrowMarkerAbsolute",
  "deterministicIds",
  "deterministicIDSeed",
  "suppressErrorRendering",
  "elk",
  "layout",
  "look",
  "handDrawnSeed",
  "fontSize",
  "markdownAutoWrap",
  "wrap",
];

/** The policy limit behind a `LIMIT` error's diagnostic code; any other one bounds the drawing. */
const LIMIT_RESOURCES: Record<string, string> = {
  EDGE_LIMIT: "edges",
  SOURCE_LIMIT: "source-bytes",
};

/** Elements drawn for one edge, by diagram type (flowchart, class, state, sequence, ER). */
const EDGE_CLASSES = new Set([
  "flowchart-link",
  "relation",
  "transition",
  "messageLine0",
  "messageLine1",
  "relationshipLine",
]);

export function countMermaidEdges(svg: string): number {
  let edges = 0;
  for (const [, names] of svg.matchAll(/<[a-z]+\b[^<>]*?\sclass="([^"]*)"/gi)) {
    if (names!.split(/\s+/).some((name) => EDGE_CLASSES.has(name))) edges++;
  }
  return edges;
}

function countElements(svg: string): number {
  return svg.match(/<[a-z]/gi)?.length ?? 0;
}

/**
 * Evaluates the bundle in a context without Node or web globals. The diagram
 * is data to Mermaid, never code; the missing globals only keep the bundle
 * itself from reaching the process, the disk or the network.
 */
function loadMermaid(bundle: Uint8Array): MermaidApi {
  const context = vm.createContext(Object.create(null)) as {
    mermaid?: MermaidApi & { default?: MermaidApi };
  };
  vm.runInContext(new TextDecoder().decode(bundle), context, { filename: "mermaid.min.js" });
  const api = context.mermaid?.default ?? context.mermaid;
  if (!api) throw new Error("The Mermaid bundle defined no API");
  return api;
}

function renderFailure(error: unknown, result: WorkerResult): JobFailure {
  const { code, message, shortMessage, line, column, diagnostics } = (error ??
    {}) as MermaidErrorShape;
  const text = (shortMessage ?? message ?? "Render failed").slice(0, 400);
  if (code === "SYNTAX") {
    const location =
      typeof line === "number"
        ? `line ${line}${typeof column === "number" ? `:${column}` : ""}`
        : undefined;
    result.diagnostics.push({
      severity: "error",
      code: "mermaid_syntax",
      message: text,
      ...(location ? { location } : {}),
    });
    return new JobFailure(
      "validation_failed",
      `Mermaid syntax error${location ? ` at ${location}` : ""}: ${text}`.slice(0, 450),
    );
  }
  const limit = code === "LIMIT";
  result.diagnostics.push({
    severity: "error",
    code: limit ? "mermaid_limit" : "mermaid_render",
    message: text,
  });
  if (!limit) return new JobFailure("validation_failed", text);
  const resource = LIMIT_RESOURCES[diagnostics?.[0]?.code ?? ""] ?? "svg";
  return new JobFailure("package_size_exceeded", text, resource);
}

export async function runMermaid(
  job: Extract<WorkerJobPackage["job"], { kind: "mermaid" }>,
  pkg: WorkerJobPackage,
  result: WorkerResult,
  emit: (event: WorkerEvent) => void | Promise<void>,
): Promise<void> {
  const sourceBytes = new TextEncoder().encode(job.source).length;
  if (sourceBytes > MERMAID_POLICY.maxSourceBytes) {
    throw new JobFailure(
      "package_size_exceeded",
      `Diagram source is ${sourceBytes} bytes; the limit is ${MERMAID_POLICY.maxSourceBytes}`,
      "source-bytes",
    );
  }
  let mermaid: MermaidApi;
  try {
    mermaid = loadMermaid(await loadPinnedBundle(RENDERER_BUNDLES.mermaid));
  } catch {
    throw new JobFailure(
      "renderer_unavailable",
      "The pinned Mermaid renderer bundle is unavailable",
      "mermaid-bundle",
    );
  }
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: job.theme === "dark" ? "dark" : "default",
    secure: SECURE_KEYS,
    // Measure text with Mermaid's own font tables, so every host draws the same SVG.
    deterministic: true,
    // Plain presentation attributes: no CSS variables the embedding page could set.
    output: { cssVariables: false },
    limits: {
      maxSourceLength: MERMAID_POLICY.maxSourceBytes,
      maxEdges: MERMAID_POLICY.maxEdges,
      maxOutputLength: MERMAID_POLICY.maxSvgBytes,
    },
    logLevel: 5,
  });
  // The supervisor kills this process `mermaidRenderMs` after this event, so
  // it must be written before the synchronous layout blocks this thread.
  await emit({ t: "phase", phase: "render-start" });
  if (pkg.testing?.blockMermaidRender === true) {
    // Test-only: a deliberately blocking renderer proves the external watchdog.
    for (;;) {
      /* spin */
    }
  }
  let rendered: MermaidRenderOutput;
  try {
    rendered = await mermaid.render("ork-mermaid", job.source);
  } catch (error) {
    throw renderFailure(error, result);
  }
  await emit({ t: "phase", phase: "render-done" });
  const bytes = new TextEncoder().encode(rendered.svg).length;
  const elements = countElements(rendered.svg);
  result.preSanitize = { bytes, elements };
  if (bytes > MERMAID_POLICY.maxSvgBytes || elements > MERMAID_POLICY.maxSvgElements) {
    const message = `Generated SVG is ${bytes} bytes with ${elements} elements; limits are ${MERMAID_POLICY.maxSvgBytes} bytes and ${MERMAID_POLICY.maxSvgElements} elements`;
    result.diagnostics.push({ severity: "error", code: "mermaid_limit", message });
    throw new JobFailure("package_size_exceeded", message, "svg");
  }
  result.svg = rendered.svg;
  result.diagramType = rendered.diagramType;
  result.svgElements = elements;
  result.edges = countMermaidEdges(rendered.svg);
  // The bundle loaded above passed this worker's pinned SHA-256 check.
  result.rendererBundleHash = mermaidRendererBundleHash();
  result.ok = true;
}
