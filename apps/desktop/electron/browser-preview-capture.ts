/**
 * Trusted capture coordination in Electron main.
 *
 * Main assigns the capture id and a per-install nonce, binds the page runtime
 * to the expected web contents and document generation, polls its bounded
 * status, and on selection takes a coherent screenshot: geometry is read
 * before and after `capturePage()`, a frame drawn before the selection is
 * refused until its deadline, one bounded retry is allowed for a
 * transient change, and anything still incoherent is spooled as stale. Page
 * output is always untrusted: every field is revalidated and rebuilt, messages
 * shown to the user are chosen here, and page identity comes from the actual
 * web contents URL rather than anything the page reports.
 *
 * Result captures (`purpose: "result"`) additionally wait for a bounded
 * font/layout stability window, report `stable`/`unstable` instead of marking
 * a layout change stale, and repaint the original capture's masks. When the
 * start asks for `sampleUnstable` (a backend with `operations.resultDiffs`),
 * a second screenshot taken a moment later gives the unstable-region mask.
 */
import type {
  BrowserPreviewCaptureAck,
  BrowserPreviewCaptureCapabilities,
  BrowserPreviewCaptureErrorCode,
  BrowserPreviewCaptureEvent,
  BrowserPreviewCaptureMask,
  BrowserPreviewCaptureMode,
  BrowserPreviewCapturePurpose,
  BrowserPreviewExpiredCaptureNotice,
  BrowserPreviewPendingCaptureWire,
  BrowserPreviewPendingCaptureDescriptor,
  BrowserPreviewReplaceImageInput,
  BrowserPreviewResultCaptureMetadata,
  BrowserPreviewSelectionStatus,
  BrowserPreviewStartCaptureInput,
} from "@orkestrator/protocol/browser-preview";
import { BROWSER_PREVIEW_CAPTURE_CONTRACT_VERSION } from "@orkestrator/protocol/browser-preview";
import type {
  WebAnnotationCaptureInput,
  WebAnnotationGeometry,
  WebAnnotationRect,
} from "@orkestrator/protocol/web-annotations";
import { validateWebAnnotationCaptureInput } from "@orkestrator/protocol/web-annotations-validation";
import { randomUUID } from "node:crypto";
import {
  BROWSER_PREVIEW_CAPTURE_CANCEL_SCRIPT,
  BROWSER_PREVIEW_CAPTURE_STATUS_SCRIPT,
  browserPreviewCapturePrepareScript,
  browserPreviewCaptureProbeScript,
  browserPreviewCaptureSettleScript,
  browserPreviewCaptureStartScript,
} from "./browser-preview-annotation-script.js";
import {
  boundedScreenshotPng,
  captureImageRepresentation,
  clampRect,
  cropPng,
  documentMask,
  maskCaptureImage,
  masksInViewport,
  showsFrameBeforeSelection,
  unstableRegionsBetween,
} from "./browser-preview-capture-image.js";
import {
  browserPreviewPageIdentity,
  CAPTURE_ERROR_MESSAGES,
  CaptureFailure,
  finite,
  isRecord,
  parseJson,
  runInPage,
  type CaptureImageLike,
  type CaptureNativeImageApi,
  type CapturePreviewHandle,
  type CaptureWebContents,
} from "./browser-preview-capture-page.js";
import {
  incoherence,
  parseCaptureProbe,
  parseCaptureRuntimeStatus,
  STALE_REASONS,
  type ParsedSelection,
  type Probe,
  type Viewport,
} from "./browser-preview-capture-parse.js";
import {
  BrowserPreviewCaptureSpoolError,
  createBrowserPreviewCaptureId,
  decodePngBytes,
  type BrowserPreviewCaptureStore,
} from "./browser-preview-capture-store.js";
import {
  captureAck,
  captureId as validCaptureId,
  captureIdList,
  captureTabId,
  replaceImageInput,
  RESPONSIVE_SET_LIMITS,
  startCaptureInput,
} from "./browser-preview-capture-validation.js";

export {
  BROWSER_PREVIEW_CAPTURE_WORLD_ID,
  browserPreviewPageIdentity,
  browserPreviewRouteUrl,
  runInPage,
  sameBrowserPreviewRoute,
  type CaptureDeviceEmulation,
  type CaptureImageLike,
  type CaptureNativeImageApi,
  type CapturePreviewHandle,
  type CaptureWebContents,
} from "./browser-preview-capture-page.js";
export { parseCaptureProbe, parseCaptureRuntimeStatus } from "./browser-preview-capture-parse.js";
export { boundedScreenshotPng, maskCaptureImage } from "./browser-preview-capture-image.js";

const DEFAULT_POLL_INTERVAL_MS = 250;
/** Result captures: the whole stability window, and the quiet period that ends it early. */
export const RESULT_STABILITY_DEADLINE_MS = 1_500;
export const RESULT_STABILITY_QUIET_MS = 150;
/** How long a capture waits for the frame that shows the selection, and how often it looks. */
const SELECTED_FRAME = { deadlineMs: 2_000, retryMs: 50 };
const ERROR_MESSAGES = CAPTURE_ERROR_MESSAGES;

export type CaptureStoreLike = Pick<
  BrowserPreviewCaptureStore,
  | "hasCapacity"
  | "create"
  | "list"
  | "readWire"
  | "readRecapture"
  | "replaceImage"
  | "acknowledge"
  | "discard"
  | "recordReceipt"
  | "masksFor"
  | "listExpiredNotices"
  | "dismissExpiredNotices"
> &
  Partial<Pick<BrowserPreviewCaptureStore, "stats">>;

export interface BrowserPreviewCaptureOptions {
  preview: (tabId: string) => CapturePreviewHandle | null;
  store?: CaptureStoreLike;
  emit?: (event: BrowserPreviewCaptureEvent) => void;
  nativeImage?: CaptureNativeImageApi;
  /** Background runtime polling while selecting; 0 disables it (status reads still poll). */
  pollIntervalMs?: number;
  now?: () => number;
  /**
   * Return keyboard focus to the app window's renderer (after a capture ends
   * with a spooled capture or a host-side error) so its editor can take focus.
   */
  focusHost?: () => void;
  /** Result-capture stability window (tests shorten it). */
  stability?: { deadlineMs: number; quietMs: number };
  /** Wait between the screenshot and the unstable-region sample (tests shorten it). */
  unstableSampleDelayMs?: number;
  /** How long to wait for the frame that shows the selection (tests shorten it). */
  selectedFrame?: { deadlineMs: number; retryMs: number };
}

/** Long enough for a typical animation frame or carousel step to show movement. */
const UNSTABLE_SAMPLE_DELAY_MS = 300;

// ---------------------------------------------------------------------------
// Sessions

interface CaptureSession {
  tabId: string;
  captureId: string;
  nonce: string;
  mode: BrowserPreviewCaptureMode;
  environmentId: string;
  annotationId: string | null;
  contents: CaptureWebContents;
  generation: number;
  state: "selecting" | "capturing" | "done";
  inFlight: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  purpose: BrowserPreviewCapturePurpose;
  originalCaptureId: string | null;
  /** Result captures: masks of the original capture, in document CSS pixels. */
  resultMasks: BrowserPreviewCaptureMask[];
  /** Result captures: sample twice for the unstable-region mask. */
  sampleUnstable: boolean;
  /** Pending capture this session replaces once it is spooled. */
  recaptureOf: string | null;
}

/** The part of a stored target that lets the runtime start on it again. */
function initialTargetFor(
  target: WebAnnotationCaptureInput["target"],
): Record<string, unknown> | null {
  switch (target.kind) {
    case "element":
      return { kind: "element", anchor: target.anchor };
    case "text-range":
      return { kind: "text-range", quote: target.quote, container: target.container };
    case "region":
      return { kind: "region", rect: target.rect };
    default:
      return null;
  }
}

function parseSettle(
  encoded: unknown,
  expected: { captureId: string; nonce: string },
): { stable: boolean; fontsReady: boolean } | null {
  const parsed = parseJson(encoded, 1_024);
  if (
    !isRecord(parsed) ||
    parsed.captureId !== expected.captureId ||
    parsed.nonce !== expected.nonce ||
    typeof parsed.stable !== "boolean" ||
    typeof parsed.fontsReady !== "boolean"
  ) {
    return null;
  }
  return { stable: parsed.stable, fontsReady: parsed.fontsReady };
}

export class BrowserPreviewCaptureSessions {
  private readonly sessions = new Map<string, CaptureSession>();
  private readonly statuses = new Map<string, BrowserPreviewSelectionStatus>();
  private readonly now: () => number;
  private readonly pollIntervalMs: number;

  constructor(private readonly options: BrowserPreviewCaptureOptions) {
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  private store(): CaptureStoreLike {
    if (!this.options.store) throw new Error("Trusted capture is unavailable in this build");
    return this.options.store;
  }

  private handle(tabId: string): CapturePreviewHandle {
    const handle = this.options.preview(tabId);
    if (!handle) throw new Error(`Browser preview ${tabId} is not attached`);
    return handle;
  }

  /** True while a selection or capture is in progress for the tab. */
  isBusy(tabId: string): boolean {
    const session = this.sessions.get(tabId);
    return Boolean(session && session.state !== "done");
  }

  capabilities(): BrowserPreviewCaptureCapabilities {
    const available = Boolean(this.options.store);
    const crop = Boolean(this.options.nativeImage?.createFromBuffer);
    return {
      contractVersion: BROWSER_PREVIEW_CAPTURE_CONTRACT_VERSION,
      modes: available ? ["element", "text", "region", "page"] : [],
      features: {
        keyboardSelection: available,
        recapture: available,
        receipts: available,
        resultCapture: {
          stability: available,
          masks: available,
          unstableRegions: available,
        },
        regionCrop: available && crop,
        responsiveSets: available ? { ...RESPONSIVE_SET_LIMITS } : null,
        livePins: true,
        showOnPage: true,
        expiredNotices: available,
      },
    };
  }

  private setStatus(
    tabId: string,
    status: BrowserPreviewSelectionStatus,
    extra: Pick<BrowserPreviewCaptureEvent, "focus"> = {},
  ): BrowserPreviewSelectionStatus {
    this.statuses.set(tabId, status);
    this.emit({
      tabId,
      captureId: "captureId" in status ? status.captureId : null,
      status: status.status,
      ...extra,
    });
    return status;
  }

  private emit(event: BrowserPreviewCaptureEvent): void {
    try {
      this.options.emit?.(event);
    } catch {
      // Events are hints; status and spool reads remain authoritative.
    }
  }

  private error(
    tabId: string,
    captureId: string | null,
    code: BrowserPreviewCaptureErrorCode,
    message?: string,
  ) {
    return this.setStatus(tabId, {
      status: "error",
      captureId,
      code,
      message: message ?? ERROR_MESSAGES[code],
    });
  }

  private isCurrent(session: CaptureSession): boolean {
    return this.sessions.get(session.tabId) === session && session.state !== "done";
  }

  private end(
    session: CaptureSession,
    status: BrowserPreviewSelectionStatus,
    removeRuntime = true,
  ): BrowserPreviewSelectionStatus {
    if (this.sessions.get(session.tabId) === session) this.sessions.delete(session.tabId);
    const wasCapturing = session.state === "capturing";
    session.state = "done";
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    if (removeRuntime && !session.contents.isDestroyed()) {
      void runInPage(session.contents, BROWSER_PREVIEW_CAPTURE_CANCEL_SCRIPT).catch(
        () => undefined,
      );
    }
    // Selection focused the native preview; hand focus back so the trusted
    // editor (or the error it shows) can take it.
    const handOff = status.status === "captured" || (status.status === "error" && wasCapturing);
    if (handOff) {
      try {
        this.options.focusHost?.();
      } catch {
        // Focus is a convenience; the event still asks the renderer to focus.
      }
    }
    return this.setStatus(session.tabId, status, handOff ? { focus: "editor" } : {});
  }

  async start(value: BrowserPreviewStartCaptureInput): Promise<BrowserPreviewSelectionStatus> {
    const input = startCaptureInput(value);
    const handle = this.handle(input.tabId);
    const store = this.store();
    const existing = this.sessions.get(input.tabId);
    if (existing) this.end(existing, { status: "cancelled", captureId: existing.captureId });

    let mode = input.mode;
    let environmentId = input.environmentId;
    let annotationId = input.annotationId ?? null;
    let initialTarget: Record<string, unknown> | null = null;
    let recaptureOf: string | null = null;
    let purpose = input.purpose ?? "note";
    let previousResult: Awaited<ReturnType<typeof store.readRecapture>> = null;
    if (input.recaptureCaptureId) {
      const previous = await store.readRecapture(input.recaptureCaptureId);
      if (!previous) {
        return this.error(
          input.tabId,
          null,
          "stale-session",
          "That capture is no longer pending. Start a new capture.",
        );
      }
      recaptureOf = previous.descriptor.captureId;
      mode = previous.descriptor.mode;
      environmentId = previous.descriptor.environmentId;
      annotationId = previous.descriptor.annotationId;
      initialTarget = initialTargetFor(previous.target);
      purpose = previous.descriptor.purpose ?? "note";
      previousResult = previous;
    }
    if (!(await store.hasCapacity(input.tabId, recaptureOf ? { excluding: recaptureOf } : {}))) {
      return this.error(input.tabId, null, "spool-full");
    }
    const previousOptions = previousResult?.resultRecapture;
    const requestedOriginalId = input.result?.originalCaptureId;
    const remembered =
      purpose === "result" && !previousOptions && requestedOriginalId && !input.result?.masks
        ? await store.masksFor(requestedOriginalId)
        : null;
    const resultMasks = previousOptions?.masks ?? input.result?.masks ?? remembered?.masks ?? [];
    // Incomplete geometry can still be reapplied to the new image, but it
    // cannot establish which pixels to exclude from the original.
    const originalCaptureId = previousOptions
      ? previousOptions.originalCaptureId
      : remembered?.complete || resultMasks.length === 0
        ? (requestedOriginalId ?? null)
        : null;
    const session: CaptureSession = {
      tabId: input.tabId,
      captureId: createBrowserPreviewCaptureId(),
      nonce: randomUUID(),
      mode,
      environmentId,
      annotationId,
      contents: handle.contents,
      generation: handle.generation,
      state: "selecting",
      inFlight: null,
      timer: null,
      purpose,
      originalCaptureId,
      resultMasks,
      sampleUnstable:
        purpose === "result" &&
        (previousResult?.resultRecapture?.sampleUnstable ?? input.result?.sampleUnstable) === true,
      recaptureOf,
    };
    this.sessions.set(input.tabId, session);
    let encoded: unknown;
    try {
      encoded = await runInPage(
        session.contents,
        browserPreviewCaptureStartScript({
          captureId: session.captureId,
          nonce: session.nonce,
          mode: session.mode,
          initialTarget,
        }),
      );
    } catch {
      if (!this.isCurrent(session)) return this.statuses.get(input.tabId) ?? { status: "inactive" };
      return this.end(session, {
        status: "error",
        captureId: session.captureId,
        code: "capture-failed",
        message: ERROR_MESSAGES["capture-failed"],
      });
    }
    if (!this.isCurrent(session)) return this.statuses.get(input.tabId) ?? { status: "inactive" };
    await this.handleRuntimeStatus(session, encoded);
    if (session.state === "selecting") {
      if (handle.visible) session.contents.focus?.();
      this.schedulePoll(session);
    }
    return this.statuses.get(input.tabId) ?? { status: "inactive" };
  }

  async status(tabId: string): Promise<BrowserPreviewSelectionStatus> {
    captureTabId(tabId);
    const session = this.sessions.get(tabId);
    if (session?.inFlight) await session.inFlight;
    else if (session?.state === "selecting") await this.poll(session);
    return this.statuses.get(tabId) ?? { status: "inactive" };
  }

  async cancel(tabId: string): Promise<void> {
    captureTabId(tabId);
    const session = this.sessions.get(tabId);
    if (!session) return;
    this.end(session, { status: "cancelled", captureId: session.captureId }, false);
    if (!session.contents.isDestroyed()) {
      await runInPage(session.contents, BROWSER_PREVIEW_CAPTURE_CANCEL_SCRIPT).catch(
        () => undefined,
      );
    }
  }

  private schedulePoll(session: CaptureSession): void {
    if (this.pollIntervalMs <= 0 || session.timer || !this.isCurrent(session)) return;
    session.timer = setTimeout(() => {
      session.timer = null;
      void this.poll(session).catch(() => undefined);
    }, this.pollIntervalMs);
    (session.timer as { unref?: () => void }).unref?.();
  }

  private poll(session: CaptureSession): Promise<void> {
    if (session.inFlight) return session.inFlight;
    const run = this.pollOnce(session).finally(() => {
      session.inFlight = null;
      if (session.state === "selecting") this.schedulePoll(session);
    });
    session.inFlight = run;
    return run;
  }

  private async pollOnce(session: CaptureSession): Promise<void> {
    if (!this.isCurrent(session) || session.state !== "selecting") return;
    const handle = this.options.preview(session.tabId);
    if (!handle || handle.contents !== session.contents || session.contents.isDestroyed()) {
      this.end(session, this.errorStatus(session, "stale-session"), false);
      return;
    }
    if (handle.generation !== session.generation) {
      this.end(session, this.errorStatus(session, "navigation"));
      return;
    }
    let encoded: unknown;
    try {
      encoded = await runInPage(session.contents, BROWSER_PREVIEW_CAPTURE_STATUS_SCRIPT);
    } catch {
      if (this.isCurrent(session)) this.end(session, this.errorStatus(session, "capture-failed"));
      return;
    }
    await this.handleRuntimeStatus(session, encoded);
  }

  private errorStatus(
    session: CaptureSession,
    code: BrowserPreviewCaptureErrorCode,
  ): BrowserPreviewSelectionStatus {
    return { status: "error", captureId: session.captureId, code, message: ERROR_MESSAGES[code] };
  }

  private async handleRuntimeStatus(session: CaptureSession, encoded: unknown): Promise<void> {
    if (!this.isCurrent(session)) return;
    const handle = this.options.preview(session.tabId);
    if (
      !handle ||
      handle.contents !== session.contents ||
      handle.generation !== session.generation
    ) {
      this.end(session, this.errorStatus(session, "navigation"));
      return;
    }
    const parsed = parseCaptureRuntimeStatus(encoded, session);
    switch (parsed.kind) {
      case "selecting": {
        const current = this.statuses.get(session.tabId);
        if (!(current?.status === "selecting" && current.captureId === session.captureId)) {
          this.setStatus(session.tabId, {
            status: "selecting",
            captureId: session.captureId,
            mode: session.mode,
          });
        }
        return;
      }
      case "cancelled":
        this.end(session, { status: "cancelled", captureId: session.captureId });
        return;
      case "error":
        this.end(session, this.errorStatus(session, parsed.code));
        return;
      case "selected":
        await this.captureSelected(session, parsed.selection);
        return;
      default:
        // Missing, unbound, or malformed output: a page echoing a valid id still supplies untrusted data.
        this.end(session, this.errorStatus(session, "stale-session"));
    }
  }

  /** Result captures: bounded font/layout quiet window; `unstable` when it never settles. */
  private async settle(session: CaptureSession): Promise<"stable" | "unstable"> {
    const window = this.options.stability ?? {
      deadlineMs: RESULT_STABILITY_DEADLINE_MS,
      quietMs: RESULT_STABILITY_QUIET_MS,
    };
    const settled = parseSettle(
      await runInPage(
        session.contents,
        browserPreviewCaptureSettleScript(session.captureId, window),
      ).catch(() => null),
      session,
    );
    return settled?.stable ? "stable" : "unstable";
  }

  private async captureSelected(
    session: CaptureSession,
    selection: ParsedSelection,
  ): Promise<void> {
    session.state = "capturing";
    this.setStatus(session.tabId, { status: "capturing", captureId: session.captureId });
    try {
      const store = this.store();
      const contents = session.contents;
      // Page identity is the page the user selected on. Read it before any
      // probe: a navigation during capture marks the capture stale, but the
      // target and evidence still belong to this page, not the next one.
      const url = contents.isDestroyed() ? "" : contents.getURL();
      const title =
        typeof contents.getTitle === "function" && !contents.isDestroyed()
          ? contents.getTitle()
          : selection.title;
      const describeService = this.options.preview(session.tabId)?.describeService;
      const isResult = session.purpose === "result";
      const settled = isResult ? await this.settle(session) : "stable";
      if (this.sessions.get(session.tabId) !== session) return;
      const outcome = await this.coherentCapture(session);
      if (this.sessions.get(session.tabId) !== session) return;
      const identity = browserPreviewPageIdentity(
        url,
        typeof title === "string" ? title : "",
        describeService,
      );
      const view: Viewport = outcome.probe ?? selection;
      const zoom = contents.isDestroyed() ? 1 : contents.getZoomFactor?.();
      const zoomFactor = finite(zoom, 0.05, 20) ? zoom : 1;
      // A layout that keeps moving is reported as unstable for a result capture
      // (the comparison is labelled), not as stale evidence.
      const layoutOnly = outcome.staleReason === STALE_REASONS.layout;
      const stability: "stable" | "unstable" =
        settled === "stable" && !outcome.staleReason ? "stable" : "unstable";
      const staleReason = isResult && layoutOnly ? null : outcome.staleReason;
      let png: { png: Buffer; width: number; height: number; reduced: boolean } | null = null;
      let unmaskable = false;
      const painted: BrowserPreviewCaptureMask[] = [];
      let sensitiveCount = 0;
      if (outcome.image) {
        const nativeSize = captureImageRepresentation(outcome.image);
        if (nativeSize.width < 1 || nativeSize.height < 1)
          throw new CaptureFailure("capture-failed");
        const sensitive = outcome.probe?.sensitive ?? [];
        const reapplied = masksInViewport(session.resultMasks, view.scroll, view.viewport);
        const rects: WebAnnotationRect[] = [...sensitive, ...reapplied.map((entry) => entry.rect)];
        const maskedImage = maskCaptureImage(
          outcome.image,
          rects,
          view.viewport,
          this.options.nativeImage,
        );
        if (!outcome.privacyVerified || (rects.length > 0 && !maskedImage.masked)) {
          // Sensitive fields (or redactions to reapply) are on screen and could
          // not be painted over, or the page could not finish looking for them
          // (budget, nesting), or the sensitive rectangles changed during capture:
          // keep text evidence only rather than spool pixels.
          unmaskable = true;
        } else {
          sensitiveCount = sensitive.length;
          for (const rect of sensitive) {
            painted.push(documentMask(rect, view.scroll, "sensitive-field"));
          }
          for (const entry of reapplied) painted.push(entry.mask);
          const decoded = decodePngBytes(boundedScreenshotPng(maskedImage.image));
          png = {
            png: decoded.bytes,
            width: decoded.width,
            height: decoded.height,
            reduced: decoded.width < nativeSize.width || decoded.height < nativeSize.height,
          };
        }
      }
      const unstableRegions =
        png && session.sampleUnstable && outcome.image && outcome.probe && !outcome.staleReason
          ? await this.sampleUnstableRegions(session, outcome.image, outcome.probe, url, zoomFactor)
          : null;
      if (this.sessions.get(session.tabId) !== session) return;
      const scale = png ? png.width / view.viewport.width : null;
      const geometry: WebAnnotationGeometry = {
        viewport: { ...view.viewport },
        scroll: { ...view.scroll },
        zoomFactor,
        devicePixelRatio: view.devicePixelRatio,
        image:
          png && scale !== null
            ? { width: png.width, height: png.height, scale, reduced: png.reduced }
            : null,
      };
      const target = this.coherentTarget(selection.target, outcome.probe, png, scale);
      const capture: WebAnnotationCaptureInput = {
        producer: isResult ? "result-capture" : "desktop-native",
        capturedAt: new Date(this.now()).toISOString(),
        documentGeneration: session.generation,
        page: identity.page,
        target,
        geometry,
        evidence: selection.evidence,
        assetIds: [],
        redaction: {
          attributesRemoved: selection.redaction.attributesRemoved,
          valuesMasked: selection.redaction.valuesMasked,
          urlParametersRemoved: Math.min(
            10_000,
            selection.redaction.urlParametersRemoved + identity.removedParameters,
          ),
          sensitiveRegionsMasked: png ? sensitiveCount : 0,
          manualRegions: 0,
          imageExcluded: unmaskable,
        },
        ...(staleReason ? { stale: { reason: staleReason } } : {}),
      };
      const validation = validateWebAnnotationCaptureInput(capture);
      if (!validation.ok) {
        throw new CaptureFailure(
          validation.error.includes("64 KiB") ? "too-large" : "capture-failed",
        );
      }
      const result: BrowserPreviewResultCaptureMetadata | undefined = isResult
        ? {
            zoomFactor,
            deviceScaleFactor: view.devicePixelRatio,
            scroll: { ...view.scroll },
            stability,
            masks: painted,
            ...(unstableRegions
              ? {
                  unstableRegions,
                  originalMasks: {
                    captureId: session.originalCaptureId,
                    rects: session.resultMasks.map(({ rect }) => rect),
                  },
                }
              : {}),
          }
        : undefined;
      if (this.sessions.get(session.tabId) !== session) return;
      const descriptor = await store.create({
        captureId: session.captureId,
        tabId: session.tabId,
        environmentId: session.environmentId,
        annotationId: session.annotationId,
        mode: session.mode,
        capture,
        image: png,
        purpose: session.purpose,
        ...(painted.length > 0 && png ? { masks: painted } : {}),
        ...(result
          ? {
              result,
              resultRecapture: {
                originalCaptureId: session.originalCaptureId,
                masks: session.resultMasks,
                sampleUnstable: session.sampleUnstable,
              },
            }
          : {}),
        ...(session.recaptureOf ? { replaces: session.recaptureOf } : {}),
      });
      if (this.sessions.get(session.tabId) !== session) {
        // Cancelled while writing: the user asked to drop this capture.
        await store.discard(descriptor.captureId).catch(() => undefined);
        return;
      }
      this.end(session, { status: "captured", captureId: session.captureId, pending: descriptor });
    } catch (error) {
      if (this.sessions.get(session.tabId) !== session) return;
      if (error instanceof BrowserPreviewCaptureSpoolError) {
        const code =
          error.code === "spool-full" || error.code === "too-large" ? error.code : "capture-failed";
        this.end(session, {
          status: "error",
          captureId: session.captureId,
          code,
          message: code === "spool-full" ? error.message : ERROR_MESSAGES[code],
        });
        return;
      }
      const code = error instanceof CaptureFailure ? error.code : "capture-failed";
      this.end(session, this.errorStatus(session, code));
    }
  }

  /**
   * A second screenshot a moment after the first, compared with it to find
   * what moves on its own. Null (no mask) when the page navigated, the view
   * changed size or scroll, or the samples cannot be compared: a missing mask
   * makes a later diff refuse, which is safer than a mask that is wrong.
   */
  private async sampleUnstableRegions(
    session: CaptureSession,
    first: CaptureImageLike,
    firstProbe: Probe,
    url: string,
    zoomFactor: number,
  ): Promise<WebAnnotationRect[] | null> {
    const delay = this.options.unstableSampleDelayMs ?? UNSTABLE_SAMPLE_DELAY_MS;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delay);
      timer.unref?.();
    });
    if (this.sessions.get(session.tabId) !== session) return null;
    const handle = this.options.preview(session.tabId);
    if (
      !handle ||
      handle.contents !== session.contents ||
      handle.generation !== session.generation ||
      session.contents.isDestroyed()
    ) {
      return null;
    }
    const second = await this.coherentCapture(session).catch(() => null);
    if (
      !second?.image ||
      !second.probe ||
      !second.privacyVerified ||
      second.staleReason ||
      session.contents.isDestroyed() ||
      session.contents.getURL() !== url ||
      (session.contents.getZoomFactor?.() ?? 1) !== zoomFactor ||
      second.probe.viewport.width !== firstProbe.viewport.width ||
      second.probe.viewport.height !== firstProbe.viewport.height ||
      second.probe.devicePixelRatio !== firstProbe.devicePixelRatio ||
      second.probe.scroll.x !== firstProbe.scroll.x ||
      second.probe.scroll.y !== firstProbe.scroll.y
    ) {
      return null;
    }
    const { viewport, scroll } = firstProbe;
    // Mask the union on both frames before any resize can blend private pixels
    // into their neighbours. The same geometry is used on each frame.
    const rects = [
      ...firstProbe.sensitive,
      ...second.probe.sensitive,
      ...masksInViewport(session.resultMasks, scroll, viewport).map(({ rect }) => rect),
    ];
    const a = maskCaptureImage(first, rects, viewport, this.options.nativeImage);
    const b = maskCaptureImage(second.image, rects, viewport, this.options.nativeImage);
    if (rects.length > 0 && (!a.masked || !b.masked)) return null;
    return unstableRegionsBetween(a.image, b.image, viewport, scroll, this.now);
  }

  /** Align the target with the pixels: use the pre-capture rect and derive region image coordinates. */
  private coherentTarget(
    target: WebAnnotationCaptureInput["target"],
    probe: Probe | null,
    png: { width: number; height: number } | null,
    scale: number | null,
  ): WebAnnotationCaptureInput["target"] {
    if (target.kind === "element" && probe?.rect) return { ...target, rect: probe.rect };
    if (target.kind === "text-range" && probe?.rect) {
      const dx = probe.rect.x - target.rect.x;
      const dy = probe.rect.y - target.rect.y;
      return {
        ...target,
        rect: probe.rect,
        rects: target.rects.map((rect) => ({ ...rect, x: rect.x + dx, y: rect.y + dy })),
      };
    }
    if (target.kind === "region") {
      const imageRect =
        png && scale !== null
          ? clampRect(
              {
                x: Math.round(target.rect.x * scale),
                y: Math.round(target.rect.y * scale),
                width: Math.round(target.rect.width * scale),
                height: Math.round(target.rect.height * scale),
              },
              png.width,
              png.height,
            )
          : null;
      return { ...target, imageRect };
    }
    return target;
  }

  /**
   * `capturePage()` returns the last frame the compositor drew. The two animation
   * frames `prepare` waits for say that the page handed over a newer one, not that
   * it is on screen: on a busy machine the picture can still be the page as it was
   * before the selection, with its hover outline, tooltip and pins (flake 9806).
   * Ask again until it is not, or answer null when the page never catches up.
   */
  private async captureAfterSelection(
    session: CaptureSession,
    before: Probe,
  ): Promise<CaptureImageLike | null> {
    const { deadlineMs, retryMs } = this.options.selectedFrame ?? SELECTED_FRAME;
    const deadline = Date.now() + deadlineMs;
    for (;;) {
      const image = await session.contents.capturePage();
      if (!showsFrameBeforeSelection(image, before.rect, before.viewport)) return image;
      if (Date.now() >= deadline) return null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, retryMs);
        timer.unref?.();
      });
      if (this.sessions.get(session.tabId) !== session || session.contents.isDestroyed()) {
        return null;
      }
    }
  }

  /**
   * Read geometry before and after `capturePage()`. One retry for a transient
   * change; never a loop. Navigation drops the pixels, which may show another page.
   */
  private async coherentCapture(session: CaptureSession): Promise<{
    image: CaptureImageLike | null;
    probe: Probe | null;
    staleReason: string | null;
    privacyVerified: boolean;
  }> {
    let reason: string | null = null;
    let image: CaptureImageLike | null = null;
    let privacyVerified = false;
    let probe: Probe | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      privacyVerified = false;
      const handle = this.options.preview(session.tabId);
      if (!handle || handle.contents !== session.contents || session.contents.isDestroyed()) {
        throw new CaptureFailure("stale-session");
      }
      if (handle.generation !== session.generation) {
        reason = STALE_REASONS.navigation;
        continue;
      }
      const urlBefore = session.contents.getURL();
      const before = parseCaptureProbe(
        await runInPage(
          session.contents,
          browserPreviewCapturePrepareScript(session.captureId),
        ).catch(() => null),
        session,
      );
      if (!before) {
        const current = this.options.preview(session.tabId);
        reason =
          current?.generation !== session.generation
            ? STALE_REASONS.navigation
            : STALE_REASONS.runtimeLost;
        continue;
      }
      probe = before;
      if (!before.connected) {
        reason = STALE_REASONS.targetRemoved;
        continue;
      }
      if (!before.paintConfirmed) {
        reason = STALE_REASONS.paintUnconfirmed;
        image = null;
        break;
      }
      let captured: CaptureImageLike | null;
      try {
        captured = await this.captureAfterSelection(session, before);
      } catch {
        throw new CaptureFailure("capture-failed");
      }
      const after = parseCaptureProbe(
        await runInPage(
          session.contents,
          browserPreviewCaptureProbeScript(session.captureId),
        ).catch(() => null),
        session,
      );
      if (!captured) {
        reason = STALE_REASONS.paintUnconfirmed;
        image = null;
        break;
      }
      image = captured;
      // The prepare-time masks cannot cover fields added or moved during its
      // paint wait or capturePage. Only retain pixels if both scans completed
      // and the sensitive rectangles stayed identical. Missing probes fail closed.
      privacyVerified =
        before.sensitiveComplete &&
        after?.sensitiveComplete === true &&
        before.sensitive.length === after.sensitive.length &&
        before.sensitive.every((rect, index) => {
          const next = after.sensitive[index]!;
          return (
            rect.x === next.x &&
            rect.y === next.y &&
            rect.width === next.width &&
            rect.height === next.height
          );
        });
      const current = this.options.preview(session.tabId);
      if (
        !current ||
        current.generation !== session.generation ||
        session.contents.isDestroyed() ||
        session.contents.getURL() !== urlBefore
      ) {
        reason = STALE_REASONS.navigation;
        continue;
      }
      reason = incoherence(before, after);
      if (!reason) break;
    }
    if (reason === STALE_REASONS.navigation) image = null;
    return { image, probe, staleReason: reason, privacyVerified };
  }

  // -- Spool ----------------------------------------------------------------

  async listPending(): Promise<BrowserPreviewPendingCaptureDescriptor[]> {
    return this.store().list();
  }

  /** Non-consuming byte read; region captures include a crop of the current image. */
  async readPendingWire(captureId: string): Promise<BrowserPreviewPendingCaptureWire | null> {
    const pending = await this.store().readWire(validCaptureId(captureId));
    if (!pending) return null;
    const target = pending.capture.target;
    if (target.kind !== "region") return pending;
    let regionCrop: BrowserPreviewPendingCaptureWire["regionCrop"] = null;
    if (pending.imageBytes && target.imageRect) {
      try {
        const cropped = cropPng(
          Buffer.from(pending.imageBytes),
          target.imageRect,
          this.options.nativeImage,
        );
        if (cropped) {
          regionCrop = {
            imageBytes: cropped.png,
            width: cropped.width,
            height: cropped.height,
            sourceRect: { ...target.imageRect },
          };
        }
      } catch {
        regionCrop = null;
      }
    }
    return { ...pending, regionCrop };
  }

  async replacePendingImage(
    captureId: string,
    input: BrowserPreviewReplaceImageInput,
  ): Promise<BrowserPreviewPendingCaptureDescriptor> {
    return this.store().replaceImage(validCaptureId(captureId), replaceImageInput(input));
  }

  async acknowledgePending(ack: BrowserPreviewCaptureAck): Promise<void> {
    return this.store().acknowledge(captureAck(ack));
  }

  async recordPendingReceipt(
    ack: BrowserPreviewCaptureAck,
  ): Promise<BrowserPreviewPendingCaptureDescriptor | null> {
    return this.store().recordReceipt(captureAck(ack));
  }

  async discardPending(captureId: string): Promise<void> {
    return this.store().discard(validCaptureId(captureId));
  }

  async listExpiredNotices(): Promise<BrowserPreviewExpiredCaptureNotice[]> {
    return this.store().listExpiredNotices();
  }

  async dismissExpiredNotices(captureIds?: unknown): Promise<void> {
    return this.store().dismissExpiredNotices(captureIdList(captureIds));
  }

  // -- Preview lifecycle ----------------------------------------------------

  /** Document generation changed: end a selection in progress. */
  onDocumentChanged(tabId: string): void {
    const session = this.sessions.get(tabId);
    if (session?.state === "selecting") this.end(session, this.errorStatus(session, "navigation"));
  }

  /** Hiding ends a selection in progress; captures already spooled are untouched. */
  onHidden(tabId: string): void {
    const session = this.sessions.get(tabId);
    if (session?.state === "selecting")
      this.end(session, { status: "cancelled", captureId: session.captureId });
  }

  /** The view is going away. Only transient state is dropped; the spool is not touched. */
  onRemoved(tabId: string): void {
    const session = this.sessions.get(tabId);
    if (session) this.end(session, { status: "cancelled", captureId: session.captureId }, false);
    this.statuses.delete(tabId);
  }
}
