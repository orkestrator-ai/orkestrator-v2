/**
 * Ordinary agent tools for transcript artifacts, registered on the common
 * `orkestrator` MCP server (never on the restricted workflow-result servers).
 *
 * Input schemas stay shallow and portable (no $ref/$defs/recursion): deep
 * payloads such as chart specs are typed as open objects here and validated
 * authoritatively by the protocol validators, which return stable field paths.
 * Results are compact versioned JSON delivered as BOTH text content and
 * structured content, so adapters that flatten results keep every id. Errors
 * use the same envelope with `isError: true`. HTML bodies and base64 never
 * appear in JSON; an operation read may add one separate image block.
 * Top-level arguments are strict (unknown keys are rejected); an oversized
 * result is trimmed by `fitToolResult`, never turned into an error.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { Schema } from "effect";
import {
  describe,
  int,
  list,
  looseObject,
  refine,
  str,
  strictObject,
  toolInput,
} from "../tool-schema.js";
import { AGENT_CHART_SPEC_SHAPES } from "@orkestrator/protocol/agent-system-instructions";
import {
  ARTIFACT_TOOL_POLICY,
  STATIC_PRESENTATION_POLICY,
  utf8ByteLength,
} from "@orkestrator/protocol/rich-content-policy";
import {
  ARTIFACT_KINDS,
  type ArtifactKind,
  type ArtifactToolName,
} from "@orkestrator/protocol/transcript-artifacts";
import type { ArtifactCallerScope } from "./owner.js";
import {
  MAX_REQUEST_KEY_BYTES,
  type ArtifactAuthoringAvailability,
  type ArtifactResponse,
} from "./service-context.js";

export interface TranscriptArtifactToolHost {
  handleTool(
    name: ArtifactToolName,
    scope: ArtifactCallerScope,
    args: Record<string, unknown>,
    meta?: { toolCallId?: string },
  ): Promise<ArtifactResponse>;
  /** What verification can do now; absent on hosts that do not report it. */
  authoringAvailability?(): ArtifactAuthoringAvailability;
  /**
   * Scope of an artifact-only connection authenticated by a turn's artifact
   * grant (`/artifact-mcp`), or null when the grant does not verify.
   */
  authenticateArtifactGrant?(token: string): { environmentId: string; projectId: string } | null;
}

/**
 * The pointer appended to the common server's instructions. The rules for
 * each kind live once, in `create_artifact`'s description, which every
 * provider with these tools receives (network-bytes 2030); the shared
 * system instructions carry a one-line pointer too.
 */
export const ARTIFACT_TOOL_INSTRUCTIONS =
  " Artifacts: answer in Markdown by default and use the artifact tools for durable, larger or interactive output; create_artifact describes each kind and returns its preview; then publish_artifact. Pass scopeCapability when your instructions provide one.";

/**
 * Instructions of the artifact-only `orkestrator-artifacts` server a backend
 * workflow turn gets beside its result tools. Its connection is already bound
 * to this conversation and turn, so no scopeCapability is needed.
 */
export const ARTIFACT_ONLY_SERVER_INSTRUCTIONS =
  "Transcript artifact tools for this conversation; they never change the repository or your result." +
  ARTIFACT_TOOL_INSTRUCTIONS.replace(
    " Pass scopeCapability when your instructions provide one.",
    " This connection is already bound to this conversation; omit scopeCapability.",
  );

/**
 * What this host's verification can do, as of this connection. Instructions
 * are read when a client connects, so this is a statement at that moment;
 * `preview_artifact` still answers `renderer_unavailable` if it changes.
 * Publications are not affected: they replay from stored bytes.
 */
export function artifactAuthoringNotice(status: ArtifactAuthoringAvailability | undefined): string {
  if (!status) return "";
  if (!status.preview) {
    const reason = status.previewReason ? ` (${status.previewReason.slice(0, 200)})` : "";
    if (status.diagramsAvailable)
      return ` On this host HTML artifacts cannot currently be verified or published${reason}. Mermaid and chart artifacts still work. Artifacts already published still display.`;
    return ` On this host HTML and Mermaid artifacts cannot currently be verified or published${reason}; explain that if it affects your answer and use Markdown, a Mermaid fence, a chart fence or a chart artifact instead. Artifacts already published still display.`;
  }
  if (status.diagramsAvailable === false)
    return ` On this host Mermaid${status.interactive ? "" : " and html-interactive"} artifacts cannot currently be verified or published. Static HTML and chart artifacts still work. Artifacts already published still display.`;
  if (!status.interactive)
    return " On this host html-interactive artifacts cannot currently be prepared; html-static, mermaid and chart artifacts still work.";
  return "";
}

const requestKey = describe(
  str({ min: 1, max: ARTIFACT_TOOL_POLICY.maxRequestKeyCharacters }).check(
    refine(
      (value) => utf8ByteLength(value) <= MAX_REQUEST_KEY_BYTES,
      `At most ${MAX_REQUEST_KEY_BYTES} bytes of UTF-8`,
    ),
  ),
  "Caller-generated idempotency key; reuse it only to retry this exact call.",
);
const scopeCapability = Schema.optionalKey(
  describe(
    str({ max: 1_024 }),
    "Artifact scope capability from this turn's Orkestrator instructions, when provided.",
  ),
);
const artifactId = str({ min: 1, max: 80 });
const positiveInteger = int({ min: 1 });

/** Kinds of a caller with no workflow runs of its own to snapshot. */
const KINDS_WITHOUT_WORKFLOWS: readonly ArtifactKind[] = ARTIFACT_KINDS.filter(
  (kind) => kind !== "workflow-snapshot",
);

const PAYLOAD_SHAPES =
  `html-static: {kind, html}, a custom report or layout: self-contained HTML, CSS and inline SVG, no scripts or network; shown as selectable content within ${STATIC_PRESENTATION_POLICY.maxDocumentBytes / 1024} KiB and ${STATIC_PRESENTATION_POLICY.maxElements} elements. ` +
  'html-interactive: {kind, html, dependencyIds? (from "d3@7.9.0", "chart.js@4.5.1"; classic scripts read the globals d3/Chart, module scripts import "d3", "chart.js" or "chart.js/auto"), probes?}, for authored JavaScript; must work offline; runs when the reader reaches it, or presses Run where their browser cannot block its network; probes verify it. ' +
  "Both HTML kinds sit in your reply, at most 768px wide on a dark theme: no page background, outer card, padding or repeated title; fluid widths, height from content (no vh units). Colour with --ork-foreground, --ork-muted-foreground, --ork-card, --ork-border, --ork-primary, --ork-success, --ork-destructive and --ork-chart-1..8. " +
  "probes: up to 20 of {op:'click',target} | {op:'set-number',target,value} | {op:'fill',target,text} | " +
  "{op:'expect-text',target,equals} | {op:'expect-number',target,equals,tolerance?} | {op:'wait-visible',target,timeoutMs?}; " +
  "target is the value of a unique data-artifact-test attribute. mermaid: {kind, source}. " +
  `chart: {kind, spec} where spec = {schemaVersion:1, kind:'bar'|'line'|'area'|'scatter'|'donut', title, description, sourceNotes?, ...}; ${AGENT_CHART_SPEC_SHAPES}.`;
const WORKFLOW_SHAPE =
  " workflow-snapshot: {kind, workflowId: multi-review|build-pipeline, runId, expectedWorkflowRevision?}.";

const draftSchema = (workflowSnapshots: boolean) =>
  looseObject({
    title: describe(Schema.String, "At most 120 characters."),
    summary: describe(Schema.String, "Plain-language summary, at most 400 characters."),
    payload: describe(
      looseObject({
        kind: Schema.Literals(workflowSnapshots ? ARTIFACT_KINDS : KINDS_WITHOUT_WORKFLOWS),
      }),
      PAYLOAD_SHAPES + (workflowSnapshots ? WORKFLOW_SHAPE : ""),
    ),
    assets: Schema.optionalKey(
      describe(
        list(looseObject({ name: Schema.String, assetRef: Schema.String }), { max: 32 }),
        "HTML only: {name, assetRef}. assetRef is a staged upload id (stg-…) the user attached to this conversation. Never a path or URL.",
      ),
    ),
  });

/**
 * `update_artifact`'s draft: a patch, not a second copy of `draftSchema`
 * (network-bytes 2031). It names the fields an update may change and points
 * at `create_artifact` for the payload shapes; the backend merges it onto
 * revision `expectedRevision` and validates the merged draft as a whole
 * (`ArtifactAuthoring.mergedDraft`), so a full draft is still accepted.
 */
const draftPatchSchema = (workflowSnapshots: boolean) =>
  describe(
    looseObject({
      title: Schema.optionalKey(Schema.String),
      summary: Schema.optionalKey(Schema.String),
      payload: Schema.optionalKey(
        describe(
          looseObject({
            kind: Schema.Literals(workflowSnapshots ? ARTIFACT_KINDS : KINDS_WITHOUT_WORKFLOWS),
          }),
          "A whole payload in create_artifact's shapes; kind is fixed.",
        ),
      ),
      assets: Schema.optionalKey(
        list(looseObject({ name: Schema.String, assetRef: Schema.String }), { max: 32 }),
      ),
    }),
    `Partial drafts inherit omitted fields. Title, summary and payload together replace the draft; omit assets to clear them.${workflowSnapshots ? " Workflow snapshots need payload." : ""}`,
  );

const profileSchema = Schema.optionalKey(
  describe(
    Schema.Struct({
      theme: Schema.Literals(["light", "dark"]),
      viewport: Schema.Struct({
        width: Schema.Int,
        height: Schema.Int,
        deviceScaleFactor: Schema.Literal(1),
      }),
    }),
    "Defaults to dark, 768 wide, scale 1; the capture is as tall as the page.",
  ),
);

const MUTATION = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const READ = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** Fields a truncated result always keeps: identity, status and the error envelope. */
const KEPT_RESULT_FIELDS = new Set([
  "schemaVersion",
  "ok",
  "error",
  "replayed",
  "artifactId",
  "revision",
  "kind",
  "operationId",
  "publicationId",
  "receiptId",
  "status",
  "operation",
  "conversationSequence",
  "next",
  "previewError",
  "captures",
  "visualInspection",
  "imageDelivery",
  "image",
]);

/**
 * Fits a result into the 16 KiB tool budget without misreporting it: the
 * largest optional top-level fields are dropped (largest first) and named in
 * `omittedFields` with `truncated: true`. The call itself already happened
 * (it may have committed), so an oversized success stays a success; the
 * omitted detail can be re-read with get_artifact / get_artifact_operation.
 */
export function fitToolResult(value: Record<string, unknown>): Record<string, unknown> {
  const budget = ARTIFACT_TOOL_POLICY.maxResultBytes;
  if (utf8ByteLength(JSON.stringify(value)) <= budget) return value;
  const optional = Object.keys(value)
    .filter((field) => !KEPT_RESULT_FIELDS.has(field))
    .map((field) => ({ field, bytes: utf8ByteLength(JSON.stringify(value[field]) ?? "") }))
    .sort((a, b) => b.bytes - a.bytes);
  const fitted: Record<string, unknown> = { ...value, truncated: true, omittedFields: [] };
  const omitted: string[] = [];
  for (const { field } of optional) {
    delete fitted[field];
    omitted.push(field);
    fitted.omittedFields = omitted;
    if (utf8ByteLength(JSON.stringify(fitted)) <= budget) return fitted;
  }
  // Only kept fields remain and they still do not fit: keep bare identity.
  const minimal: Record<string, unknown> = { truncated: true, omittedFields: Object.keys(value) };
  for (const field of [
    "schemaVersion",
    "ok",
    "artifactId",
    "revision",
    "operationId",
    "publicationId",
    "receiptId",
    "status",
  ]) {
    const entry = value[field];
    if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean")
      minimal[field] = typeof entry === "string" ? entry.slice(0, 200) : entry;
  }
  return minimal;
}

/** MCP tool result: the same JSON as text and structured content; optional image block. */
export function artifactToolResult(response: ArtifactResponse) {
  const value = fitToolResult(response.value);
  const text = JSON.stringify(value);
  const content: Array<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  > = [{ type: "text", text }];
  if (response.image)
    content.push({ type: "image", data: response.image.data, mimeType: response.image.mimeType });
  return {
    content,
    structuredContent: value,
    ...(response.isError ? { isError: true } : {}),
  };
}

function toolCallId(ctx: unknown): string | undefined {
  const meta = (ctx as { mcpReq?: { _meta?: Record<string, unknown> } } | undefined)?.mcpReq?._meta;
  const value = meta?.["claudecode/toolUseId"] ?? meta?.toolCallId;
  return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : undefined;
}

export function registerTranscriptArtifactTools(
  server: McpServer,
  host: TranscriptArtifactToolHost,
  scope: ArtifactCallerScope,
  options: {
    /**
     * The artifact grant that authenticated this connection (`/artifact-mcp`).
     * Every call is authorized with it, whatever `scopeCapability` the model
     * passed: the connection, not the model, names the conversation.
     */
    boundGrant?: string;
    /**
     * The connection already names one conversation and never needs a grant
     * (a coordinator's credential), so the tools leave `scopeCapability` out.
     */
    sessionBound?: boolean;
    /**
     * Whether this caller can have workflow runs of its own (default true). A
     * snapshot belongs to the environment that ran the workflow, so a
     * coordinator, which has none, is not offered the kind.
     */
    workflowSnapshots?: boolean;
  } = {},
): void {
  const workflowSnapshots = options.workflowSnapshots ?? true;
  // Typed as present so every schema below keeps one shape; absent, the strict
  // object refuses the argument.
  const capabilityField = (options.sessionBound ? {} : { scopeCapability }) as {
    scopeCapability: typeof scopeCapability;
  };
  const callerScope: ArtifactCallerScope = {
    environmentId: scope.environmentId,
    projectId: scope.projectId,
    ...(scope.tabId ? { tabId: scope.tabId } : {}),
    ...(scope.workflowResultKey ? { workflowResultKey: scope.workflowResultKey } : {}),
    ...(scope.workflowResultBroker ? { workflowResultBroker: true } : {}),
  };
  const run = async (name: ArtifactToolName, args: Record<string, unknown>, ctx: unknown) =>
    artifactToolResult(
      await host.handleTool(
        name,
        callerScope,
        options.boundGrant ? { ...args, scopeCapability: options.boundGrant } : args,
        { toolCallId: toolCallId(ctx) },
      ),
    );

  server.registerTool(
    "create_artifact",
    {
      title: "Create a transcript artifact",
      description:
        "Create a draft artifact (revision 1) for durable, larger or interactive output; Markdown, Mermaid and ```chart fences render inline without one, and HTML fences never execute. Returns its preview picture, size, page errors and a receiptId. Fix problems with update_artifact, then call publish_artifact.",
      inputSchema: toolInput(
        strictObject({ requestKey, draft: draftSchema(workflowSnapshots), ...capabilityField }),
      ),
      annotations: MUTATION,
    },
    async (args, ctx) => run("create_artifact", args as Record<string, unknown>, ctx),
  );

  server.registerTool(
    "update_artifact",
    {
      title: "Update a transcript artifact",
      description: `Write revision expectedRevision + 1 (compare-and-swap; kind is fixed): the given draft fields replaced. Use it to fix what the preview showed, at most ${ARTIFACT_TOOL_POLICY.maxRepairRevisions} times; previews and returns like create_artifact.`,
      inputSchema: toolInput(
        strictObject({
          requestKey,
          artifactId,
          expectedRevision: positiveInteger,
          draft: draftPatchSchema(workflowSnapshots),
          ...capabilityField,
        }),
      ),
      annotations: MUTATION,
    },
    async (args, ctx) => run("update_artifact", args as Record<string, unknown>, ctx),
  );

  server.registerTool(
    "preview_artifact",
    {
      title: "Verify a transcript artifact revision",
      description:
        "Preview a revision again, after a capacity error or in another profile (light, or 390 wide). create_artifact and update_artifact already preview. If still running, use get_artifact_operation.",
      inputSchema: toolInput(
        strictObject({
          requestKey,
          artifactId,
          revision: positiveInteger,
          profile: profileSchema,
          ...capabilityField,
        }),
      ),
      annotations: MUTATION,
    },
    async (args, ctx) => run("preview_artifact", args as Record<string, unknown>, ctx),
  );

  server.registerTool(
    "publish_artifact",
    {
      title: "Publish a transcript artifact",
      description:
        "Publish exactly expectedRevision (it must be the current head) into this conversation using a successful receipt for that revision. It appears in your reply here: write any lead-in first and do not describe it after. Retrying returns the same publication.",
      inputSchema: toolInput(
        strictObject({
          requestKey,
          artifactId,
          expectedRevision: positiveInteger,
          receiptId: str({ min: 1, max: 80 }),
          ...capabilityField,
        }),
      ),
      annotations: MUTATION,
    },
    async (args, ctx) => run("publish_artifact", args as Record<string, unknown>, ctx),
  );

  server.registerTool(
    "get_artifact",
    {
      title: "Read a transcript artifact",
      description:
        "Read artifact metadata (default) and optionally a bounded UTF-8 source slice: sourceRange {offsetBytes, limitBytes ≤ 8192}; continue with nextOffsetBytes until it is null.",
      inputSchema: toolInput(
        strictObject({
          artifactId,
          revision: Schema.optionalKey(positiveInteger),
          sourceRange: Schema.optionalKey(
            Schema.Struct({
              offsetBytes: int({ min: 0 }),
              limitBytes: int({ min: 1, max: ARTIFACT_TOOL_POLICY.maxSourceSliceBytes }),
            }),
          ),
          ...capabilityField,
        }),
      ),
      annotations: READ,
    },
    async (args, ctx) => run("get_artifact", args as Record<string, unknown>, ctx),
  );

  server.registerTool(
    "get_artifact_operation",
    {
      title: "Read a verification operation",
      description:
        "Read-only status, diagnostics, probe results and evidence of a preview. includePreviewImage adds one capture (captureIndex, default 0); seeing it is not an assessment.",
      inputSchema: toolInput(
        strictObject({
          operationId: str({ min: 1, max: 80 }),
          includePreviewImage: Schema.optionalKey(Schema.Boolean),
          captureIndex: Schema.optionalKey(int({ min: 0 })),
          ...capabilityField,
        }),
      ),
      annotations: READ,
    },
    async (args, ctx) => run("get_artifact_operation", args as Record<string, unknown>, ctx),
  );

  server.registerTool(
    "cancel_artifact_operation",
    {
      title: "Cancel a verification operation",
      description:
        "Request cancellation of a queued or running preview. Returns the actual status; a completed operation stays completed. Never affects publications.",
      inputSchema: toolInput(
        strictObject({
          requestKey,
          operationId: str({ min: 1, max: 80 }),
          ...capabilityField,
        }),
      ),
      annotations: MUTATION,
    },
    async (args, ctx) => run("cancel_artifact_operation", args as Record<string, unknown>, ctx),
  );
}
