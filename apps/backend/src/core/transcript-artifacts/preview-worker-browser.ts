/**
 * Browser-side building blocks shared by the preview worker's jobs (see
 * preview-jobs.ts and preview-worker-print.ts). Runs ONLY inside a
 * supervised worker process or container, never in the backend event loop.
 */
import type { Browser, BrowserContext, Page, Route } from "playwright-core";

import {
  FRAME_CHANNEL_POLICY,
  PREVIEW_CAPTURE_POLICY,
} from "@orkestrator/protocol/rich-content-policy";
import type {
  ArtifactDiagnostic,
  ArtifactPreviewProfile,
} from "@orkestrator/protocol/transcript-artifacts";

import type { WorkerCapture, WorkerResult } from "./preview-worker-protocol.js";

/** The only URL a preview page may load; `.invalid` never resolves. */
export const PREVIEW_DOCUMENT_URL = "https://artifact-preview.invalid/document";

export class JobFailure extends Error {
  constructor(
    readonly code: NonNullable<WorkerResult["failure"]>["code"],
    message: string,
    readonly resource?: string,
    readonly retryClass?: NonNullable<WorkerResult["failure"]>["retryClass"],
  ) {
    super(message);
  }
}

export function deadline<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), Math.max(1, ms));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function increment(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}

export function checkProfile(profile: ArtifactPreviewProfile): void {
  const { width, height } = profile.viewport;
  const p = PREVIEW_CAPTURE_POLICY;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < p.minDimension ||
    height < p.minDimension ||
    width > p.maxDimension ||
    height > p.maxDimension ||
    width * height > p.maxPixels
  ) {
    throw new JobFailure(
      "invalid_input",
      "Preview viewport is outside the capture limits",
      "viewport",
    );
  }
}

export async function capture(
  page: Page,
  profile: ArtifactPreviewProfile,
  label: WorkerCapture["label"],
  background: string | undefined,
  timeoutMs: number,
): Promise<WorkerCapture> {
  const stopped = () => new JobFailure("render_timeout", "The page stopped responding", "runtime");
  const paint = (color: string) =>
    deadline(page.evaluate(paintTransparentPage, color), Math.min(2_000, timeoutMs), stopped);
  await paint(background ?? "");
  // The viewport was fitted to the content (`fitViewport`) within the inline
  // limit, so this is the whole page or its first screenful, never an
  // unbounded full-page allocation.
  const png = await page.screenshot({
    type: "png",
    animations: "disabled",
    timeout: Math.max(1, timeoutMs),
    fullPage: false,
  });
  await paint("");
  if (png.byteLength > PREVIEW_CAPTURE_POLICY.maxPngBytes) {
    throw new JobFailure(
      "package_size_exceeded",
      `Capture is ${png.byteLength} bytes; the limit is ${PREVIEW_CAPTURE_POLICY.maxPngBytes}`,
      "capture-bytes",
    );
  }
  return {
    pngBase64: png.toString("base64"),
    width: page.viewportSize()?.width ?? profile.viewport.width,
    height: page.viewportSize()?.height ?? profile.viewport.height,
    label,
  };
}

/**
 * Runs in the page, after the document has been serialized: what the
 * transcript's static frame adds to it. The rules match `applyTheme` and
 * `render` in `@orkestrator/protocol/static-html-presentation`.
 */
export function applyStaticTheme(theme: {
  tokens: Record<string, string>;
  baseStyle?: string;
  appearance: "light" | "dark";
}): void {
  const root = document.documentElement;
  if (theme.baseStyle) {
    const style = document.createElement("style");
    style.textContent = theme.baseStyle;
    document.head.prepend(style);
  }
  for (const [name, value] of Object.entries(theme.tokens)) root.style.setProperty(name, value);
  root.dataset.orkTheme = theme.appearance;
  root.style.colorScheme = theme.appearance;
}

/**
 * Init script of an interactive page: its first theme, before any of its
 * scripts. An adopted sheet follows the document's own, so it replaces the
 * injected defaults, while authored rules (and later the host's inline
 * tokens) still win over its zero specificity.
 */
export function applyInitialTheme(style: string): void {
  if (!style) return;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(style);
  document.adoptedStyleSheets = [sheet];
}

/** Runs in the page: the size its frame would report, and any sideways overflow. */
export function measurePage(): { height: number; overflowX: number } {
  const root = document.documentElement;
  const height =
    root.scrollHeight > root.clientHeight
      ? root.scrollHeight
      : Math.max(root.getBoundingClientRect().height, document.body?.scrollHeight ?? 0);
  return {
    height: Math.ceil(height),
    overflowX: Math.max(0, root.scrollWidth - root.clientWidth),
  };
}

/**
 * Runs in the page around a capture. The transcript shows through a page that
 * sets no background of its own; on its own it would be captured on the
 * browser's canvas colour instead. An empty colour removes the paint again.
 */
export function paintTransparentPage(color: string): void {
  const root = document.documentElement;
  if (!color) {
    if (root.dataset.orkCanvas) {
      root.style.removeProperty("background-color");
      delete root.dataset.orkCanvas;
    }
    return;
  }
  const transparent = [root, document.body].every((element) => {
    if (!element) return true;
    const style = getComputedStyle(element);
    return style.backgroundImage === "none" && style.backgroundColor === "rgba(0, 0, 0, 0)";
  });
  if (!transparent) return;
  root.dataset.orkCanvas = "true";
  root.style.backgroundColor = color;
}

/**
 * Resize the viewport to the content, as the transcript sizes the frame, and
 * report what the author should know about the fit. Content taller than the
 * inline limit scrolls there, so only its first part is captured.
 */
export async function fitViewport(
  page: Page,
  profile: ArtifactPreviewProfile,
  timeoutMs: number,
): Promise<ArtifactDiagnostic[]> {
  const stopped = () => new JobFailure("render_timeout", "The page stopped responding", "runtime");
  const measure = () => deadline(page.evaluate(measurePage), timeoutMs, stopped);
  const { width } = profile.viewport;
  const { minInlineHeight, maxInlineHeight } = FRAME_CHANNEL_POLICY;
  const first = await measure();
  const height = Math.min(maxInlineHeight, Math.max(minInlineHeight, first.height));
  await page.setViewportSize({ width, height });
  await deadline(page.evaluate(settleAssets, 500), timeoutMs, stopped);
  const fitted = await measure();
  const notes: ArtifactDiagnostic[] = [];
  if (first.height <= maxInlineHeight && fitted.height > height + 1) {
    notes.push({
      severity: "warning",
      code: "height_follows_viewport",
      message:
        "The page grows when its frame grows, so the frame can never fit it. Size the page by its content: no vh units, and no height: 100% on html or body",
    });
  } else if (fitted.height > maxInlineHeight) {
    notes.push({
      severity: "warning",
      code: "taller_than_inline",
      message: `The page is ${fitted.height} px tall; the reply shows ${maxInlineHeight} px and scrolls the rest. The capture is cropped there`,
    });
  }
  if (fitted.overflowX > 0) {
    notes.push({
      severity: "warning",
      code: "wider_than_reply",
      message: `The page is ${fitted.overflowX} px wider than its ${width} px frame. Let it shrink, or scroll the wide part inside its own container`,
    });
  }
  return notes;
}

/** Runs in the page: settle fonts and images, bounded so capture cannot hang. */
export async function settleAssets(maxMs: number): Promise<void> {
  const images = Array.from(document.images).map((image) =>
    image.complete ? undefined : image.decode().catch(() => undefined),
  );
  await Promise.race([
    Promise.all([document.fonts?.ready, ...images]).then(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    ),
    new Promise((resolve) => setTimeout(resolve, maxMs)),
  ]);
}

const WEBRTC_ATTEMPT_BINDING = "__orkPreviewWebRtcAttempt";
/**
 * Init script: tells the worker when a page tries to open a peer connection,
 * so that the preview's result can say so. It only reports. What keeps the
 * connection from leaving is the browser's own launch arguments
 * (`NETWORK_DENIAL_ARGS`), not this wrapper.
 */
export function reportWebRtcAttempts(binding: string): void {
  const scope = window as unknown as Record<string, unknown>;
  const report = scope[binding] as (() => Promise<void>) | undefined;
  // Taken before any authored script runs, so a page cannot call it.
  delete scope[binding];
  let reported = 0;
  for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection"]) {
    const original = scope[name];
    if (typeof original !== "function") continue;
    const wrapped: unknown = new Proxy(original, {
      construct(target, args, newTarget) {
        if (reported < 100) {
          reported += 1;
          report?.().catch(() => undefined);
        }
        return Reflect.construct(target, args, newTarget === wrapped ? target : newTarget);
      },
    });
    Object.defineProperty(scope, name, { value: wrapped, configurable: true, writable: true });
    (original.prototype as { constructor: unknown }).constructor = wrapped;
  }
}

export async function isolatedContext(
  browser: Browser,
  profile: { theme: "light" | "dark"; viewport: { width: number; height: number } },
  blocked: Record<string, number>,
  allow: (route: Route) => Promise<boolean>,
): Promise<BrowserContext> {
  const context = await browser.newContext({
    viewport: { width: profile.viewport.width, height: profile.viewport.height },
    deviceScaleFactor: 1,
    colorScheme: profile.theme,
    reducedMotion: "reduce",
    forcedColors: "none",
    serviceWorkers: "block",
    acceptDownloads: false,
    permissions: [],
    locale: "en-US",
    timezoneId: "UTC",
    javaScriptEnabled: true,
    bypassCSP: false,
    ignoreHTTPSErrors: false,
  });
  // Interception is installed before any page exists.
  await context.route("**/*", async (route) => {
    if (await allow(route)) return;
    const request = route.request();
    if (request.isNavigationRequest()) {
      increment(blocked, "navigation");
      // A 204 answer cancels the navigation without committing an error page,
      // so the document under test stays in place (and stays observable).
      await route.fulfill({ status: 204, body: "" }).catch(() => undefined);
      return;
    }
    increment(blocked, request.resourceType());
    await route.abort("blockedbyclient").catch(() => undefined);
  });
  // WebRTC passes no route: count the attempt where it starts, in every frame.
  await context.exposeBinding(WEBRTC_ATTEMPT_BINDING, () => increment(blocked, "webrtc"));
  await context.addInitScript(reportWebRtcAttempts, WEBRTC_ATTEMPT_BINDING);
  await context.routeWebSocket(/.*/, (socket) => {
    increment(blocked, "websocket");
    socket.close({ code: 1008, reason: "blocked" }).catch(() => undefined);
  });
  context.on("page", (page) => {
    page.on("dialog", (dialog) => {
      increment(blocked, "dialog");
      dialog.dismiss().catch(() => undefined);
    });
  });
  return context;
}

/** Reports what the document was refused, and returns the failure that goes with it. */
export function prohibitedAccess(result: WorkerResult): JobFailure {
  const entries = Object.entries(result.blockedRequests);
  const count = entries.reduce((sum, [, value]) => sum + value, 0);
  result.diagnostics.push({
    severity: "error",
    code: "prohibited_resource",
    message: `Blocked ${count} prohibited resource, navigation or dialog attempt${count === 1 ? "" : "s"} (${entries
      .map(([key, value]) => `${key}: ${value}`)
      .join(", ")})`,
  });
  return new JobFailure(
    "policy_denied",
    "The document attempted prohibited network, navigation or dialog access",
    "network",
  );
}

/**
 * Reports a document that navigates to a favicon address. Playwright takes every
 * request for a URL ending in `/favicon.ico` for the browser's own probe: it
 * aborts it before any route or request event, a document's navigation included.
 * So the navigation goes nowhere, but only the DevTools protocol shows it.
 */
async function watchFaviconNavigations(
  context: BrowserContext,
  page: Page,
  refused: (leavesPage: boolean) => void,
): Promise<void> {
  const session = await context.newCDPSession(page);
  const { frameTree } = await session.send("Page.getFrameTree");
  session.on("Network.requestWillBeSent", (event) => {
    // A navigation is the request that loads its own document.
    if (event.type !== "Document" || event.requestId !== event.loaderId) return;
    if (!event.request.url.endsWith("/favicon.ico")) return;
    refused(event.frameId === frameTree.frame.id);
  });
  await session.send("Network.enable");
}

/**
 * An isolated context that serves one prepared interactive document, once, from
 * memory and under its own CSP. Add init scripts to `context` before `open`.
 */
export async function preparedDocumentContext(
  browser: Browser,
  profile: ArtifactPreviewProfile,
  result: WorkerResult,
  document: { preparedDocument: string; contentSecurityPolicy: string },
): Promise<{
  context: BrowserContext;
  open: () => Promise<Page>;
  /** False when the document was refused a navigation of its own before it had loaded. */
  load: (page: Page, timeoutMs: number) => Promise<boolean>;
}> {
  let served = false;
  let mainPage: Page | undefined;
  // A document that tries to leave before it has loaded never loads once that
  // is refused, so its load is not worth waiting for.
  const leftWhileLoading = Promise.withResolvers<void>();
  const context = await isolatedContext(browser, profile, result.blockedRequests, async (route) => {
    const request = route.request();
    const navigatesPage =
      request.isNavigationRequest() &&
      mainPage !== undefined &&
      request.frame() === mainPage.mainFrame();
    // One turn later, so a load reported just before it counts and the refusal
    // below is in the blocked requests.
    if (served && navigatesPage) setImmediate(leftWhileLoading.resolve);
    if (
      !served &&
      navigatesPage &&
      request.url() === PREVIEW_DOCUMENT_URL &&
      request.method() === "GET"
    ) {
      served = true;
      await route.fulfill({
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": document.contentSecurityPolicy,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
        body: document.preparedDocument,
      });
      return true;
    }
    return false;
  });
  return {
    context,
    open: async () => {
      const page = await context.newPage();
      mainPage = page;
      await watchFaviconNavigations(context, page, (leavesPage) => {
        increment(result.blockedRequests, "navigation");
        if (leavesPage) setImmediate(leftWhileLoading.resolve);
      });
      return page;
    },
    load: async (page, timeoutMs) => {
      const load = page
        .goto(PREVIEW_DOCUMENT_URL, { waitUntil: "load", timeout: timeoutMs })
        .then(() => true);
      const loaded = await Promise.race([load, leftWhileLoading.promise.then(() => false)]);
      if (!loaded) load.catch(() => undefined);
      return loaded;
    },
  };
}

/** Init script: records the runtime's ready message (a presentation signal only). */
export function readinessListener(expectedNonce: string | null) {
  const channel = "orkestrator-artifact";
  window.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as { channel?: unknown; type?: unknown; nonce?: unknown } | null;
    if (!data || data.channel !== channel || data.type !== "ready") return;
    if (expectedNonce !== null && data.nonce !== expectedNonce) return;
    (window as unknown as { __orkPreviewReady?: boolean }).__orkPreviewReady = true;
  });
}
