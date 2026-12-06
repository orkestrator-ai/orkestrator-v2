/**
 * The real browser annotation panel against an in-page fake backend with
 * shared-component groups (to-do 8339, retired), for layout checks and screenshots of
 * the Components scope, a group, the batch tray's framing, the composer
 * option, chips and a shared-component request's per-page review.
 *
 *   /annotation-component-groups             Components scope
 *   ?view=all                                All pages, with chips
 *   ?view=review                             A note whose request is in review
 *   &legacy=1                                A backend without groups (before)
 */
import {
  WEB_ANNOTATION_CONTRACT_VERSION,
  WEB_ANNOTATION_LIMITS,
  webAnnotationPageKey,
  type WebAnnotation,
  type WebAnnotationCapabilities,
  type WebAnnotationComponent,
  type WebAnnotationResultObservation,
  type WebAnnotationRequest,
  type WebAnnotationResult,
} from "@orkestrator/protocol/web-annotations";
import {
  fixtureAnnotation,
  fixtureCapture,
  fixtureDestination,
  fixtureEntry,
  fixturePage,
  fixtureRequest,
} from "@orkestrator/protocol/testing/web-annotations-fixtures";
import { sanitizeWebAnnotationUrl } from "@orkestrator/protocol/web-annotations-validation";
import {
  AnnotatedPreviewArea,
  AnnotationsButton,
} from "../../apps/web/src/components/browser/annotations/BrowserAnnotationsLayout";
import type { CurrentAnnotationPage } from "../../apps/web/src/components/browser/annotations/format";
import { useBrowserAnnotations } from "../../apps/web/src/components/browser/annotations/useBrowserAnnotations";
import { getWindowScope } from "../../apps/web/src/lib/node-scope/app-window-scope";
import { paneLayoutStore, usePaneLayoutStore } from "../../apps/web/src/stores/paneLayoutStore";
import type { BrowserAnnotationPanelState, TabInfo } from "../../apps/web/src/types/paneLayout";
import { fakeComponentGroups } from "../../apps/web/src/test/web-annotation-fake-components";

const ENVIRONMENT = "groups-env";
const TAB = "browser-groups";
const PAGE_URL = "http://localhost:5173/settings";
const params = new URLSearchParams(window.location.search);
const view = params.get("view");
const legacy = params.get("legacy") === "1";

const BUTTON: WebAnnotationComponent = {
  key: "component-3f0c2a9b1d7e4c55a1b2c3d4e5f60718",
  path: "apps/web/src/components/ui/Button.tsx",
  name: "Button",
  producer: "orkestrator-vite",
  line: 14,
};
const CARD: WebAnnotationComponent = {
  key: "component-8a1b2c3d4e5f60718293a4b5c6d7e8f9",
  path: "apps/web/src/components/PlanCard.tsx",
  name: "PlanCard",
  producer: "orkestrator-vite",
  line: 9,
};

function page(route: string, title: string) {
  return { ...fixturePage, route, displayUrl: `http://localhost:5173${route}`, title };
}

const notes = new Map<string, WebAnnotation>();
function note(
  id: string,
  title: string,
  route: string,
  pageTitle: string,
  minutesAgo: number,
  component?: WebAnnotationComponent,
  extra: Partial<WebAnnotation> = {},
) {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  notes.set(
    id,
    fixtureAnnotation({
      id,
      environmentId: ENVIRONMENT,
      title,
      targetLabel: title,
      latestIntent: title,
      currentCaptureId: `capture-${id}`,
      page: page(route, pageTitle),
      lastActivityAt: at,
      updatedAt: at,
      createdAt: at,
      ...(component && !legacy ? { component } : {}),
      ...extra,
    }),
  );
}
note("save-settings", "Save button is cramped", "/settings", "Settings", 4, BUTTON);
note("header-gap", "Header gap is too large", "/settings", "Settings", 9);
note("save-profile", "Save sits too close to the field", "/profile", "Profile", 12, BUTTON);
note("pay-billing", "Pay button padding is uneven", "/billing", "Billing", 30, BUTTON);
note("plan-pricing", "Plan card shadow is heavy", "/pricing", "Pricing", 45, CARD);
note("plan-billing", "Current plan card border", "/billing", "Billing", 60, CARD);

const sharedRequest: WebAnnotationRequest = fixtureRequest("awaiting-review", {
  id: "request-shared",
  environmentId: ENVIRONMENT,
  resultIds: ["result-shared"],
  sharedComponent: { source: "source-hint", key: BUTTON.key },
  selections: ["save-settings", "save-profile", "pay-billing"].map((annotationId, index) => ({
    annotationId,
    reference: index + 1,
    contentRevision: 1,
    captureId: `capture-${annotationId}`,
    captureRevision: 1,
    entryIds: [],
    desiredOutcome: null,
    historicalEvidence: false,
  })),
});
const requestsById = new Map([[sharedRequest.id, sharedRequest]]);

const afterCaptures = new Map([
  [
    "after-settings",
    fixtureCapture("element", {
      id: "after-settings",
      annotationId: "save-settings",
      page: notes.get("save-settings")!.page,
    }),
  ],
  [
    "after-profile",
    fixtureCapture("element", {
      id: "after-profile",
      annotationId: "save-profile",
      page: page("/settings", "Settings"),
    }),
  ],
]);
const reviewObservations: WebAnnotationResultObservation[] = Array.from(
  afterCaptures.values(),
  (capture) => ({
    captureId: capture.id,
    annotationId: capture.annotationId,
    capturedAt: capture.capturedAt,
    provenance: "app-observed",
    assetIds: [],
    comparison: {
      comparedCaptureId: `capture-${capture.annotationId}`,
      contentRevision: 1,
      captureRevision: 1,
      differences: capture.id === "after-profile" ? ["route"] : [],
      targetMatch: "same-target",
      stability: "stable",
      zoomFactor: 1,
      deviceScaleFactor: 1,
      scroll: { x: 0, y: 0 },
      masks: [],
    },
  }),
);

const sharedResult: WebAnnotationResult = {
  id: "result-shared",
  requestId: sharedRequest.id,
  bodyHash: "0".repeat(64),
  revision: 1,
  provenance: "agent-reported",
  provisional: false,
  outcomes: [
    { annotationId: "save-settings", outcome: "addressed", note: null },
    { annotationId: "save-profile", outcome: "addressed", note: null },
    { annotationId: "pay-billing", outcome: "partly-addressed", note: "Billing overrides it" },
  ],
  summary: "Raised the Button's horizontal padding to 16px; billing keeps a page override.",
  files: [BUTTON.path],
  checks: [],
  evidenceAssetIds: [],
  captureIds: Array.from(afterCaptures.keys()),
  limitations: [],
  questions: [],
  supersedes: null,
  createdAt: new Date().toISOString(),
  reportedRevision: 1,
  observations: reviewObservations,
};
if (view === "review") {
  for (const id of ["save-settings", "save-profile", "pay-billing"]) {
    const current = notes.get(id)!;
    notes.set(id, { ...current, requestIds: [sharedRequest.id] });
  }
}

const capabilities: WebAnnotationCapabilities = {
  contractVersion: WEB_ANNOTATION_CONTRACT_VERSION,
  storage: "ready",
  operations: {
    read: true,
    author: true,
    captureAccept: true,
    dispatch: true,
    batch: true,
    comparison: true,
    migration: false,
    resultTools: false,
    ...(legacy ? {} : { componentGroups: true }),
  },
  targets: ["element", "text-range", "region", "page"],
  maxRequestAnnotations: 20,
  limits: WEB_ANNOTATION_LIMITS,
};

const snapshot = { generation: "gen-1", revision: 1 };
const summary = (annotation: WebAnnotation) => ({ ...annotation, activeRequest: null });

function handle(command: string, args: Record<string, any>): unknown {
  switch (command) {
    case "web_annotations_capabilities":
      return capabilities;
    case "web_annotations_list": {
      const filter = args.filter ?? {};
      const state = filter.state ?? "open";
      const items = Array.from(notes.values())
        .filter(
          (annotation) =>
            (state === "all" || annotation.state === state) &&
            (!filter.pageKey || webAnnotationPageKey(annotation.page) === filter.pageKey) &&
            (!filter.componentKey || annotation.component?.key === filter.componentKey) &&
            (filter.includeArchived || !annotation.archivedAt),
        )
        .sort((a, b) => (a.lastActivityAt < b.lastActivityAt ? 1 : -1));
      return {
        ...snapshot,
        items: items.map(summary),
        nextCursor: null,
        total: items.length,
        ...(filter.pageKey ? { openOnPage: items.length } : {}),
      };
    }
    case "web_annotations_changes":
      return { ...snapshot, resetRequired: false, changes: [] };
    case "web_annotation_component_groups":
      return fakeComponentGroups(
        notes.values(),
        args as never,
        snapshot,
        summary,
        20,
        requestsById,
      );
    case "web_annotation_get": {
      const annotation = notes.get(args.annotationId)!;
      const requests = annotation.requestIds.includes(sharedRequest.id) ? [sharedRequest] : [];
      return {
        ...snapshot,
        annotation,
        capture: fixtureCapture("element", {
          id: annotation.currentCaptureId,
          annotationId: annotation.id,
          page: annotation.page,
          assetIds: [],
        }),
        entries: [
          fixtureEntry({
            id: `entry-${annotation.id}`,
            annotationId: annotation.id,
            captureId: annotation.currentCaptureId,
            body: annotation.latestIntent,
          }),
        ],
        nextEntrySequence: null,
        requests,
        results: requests.length > 0 ? [sharedResult] : [],
      };
    }
    case "web_annotation_capture":
      if (afterCaptures.has(args.captureId)) return { capture: afterCaptures.get(args.captureId) };
      if (view === "review" && args.captureId === "capture-pay-billing") {
        throw new Error("Capture not found");
      }
      return {
        capture: fixtureCapture("element", {
          id: args.captureId,
          annotationId: args.captureId.replace(/^capture-/, ""),
          page: notes.get(args.captureId.replace(/^capture-/, ""))?.page ?? fixturePage,
          assetIds: [],
        }),
      };
    case "web_annotation_draft_get":
      return { draft: null };
    case "web_annotation_requests":
      return { requests: view === "review" ? [sharedRequest] : [] };
    case "web_annotation_destinations":
      return {
        options: [
          {
            destination: fixtureDestination,
            title: "Claude Code · Annotations",
            model: "opus",
            activity: "idle",
            images: true,
            planMode: true,
            resultTools: true,
            holds: [],
            isDefault: true,
          },
        ],
      };
    case "web_annotation_request_prepare":
      return {
        preparationId: "prep-1",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        operation: args.operation,
        destination: args.destination,
        selections: args.annotations.map((item: any, index: number) => ({
          annotationId: item.annotationId,
          reference: index + 1,
          contentRevision: item.expectedContentRevision,
          captureId: item.expectedCaptureId,
          captureRevision: 1,
          entryIds: [],
          desiredOutcome: null,
          historicalEvidence: false,
        })),
        instruction: args.instruction,
        briefPreview: "",
        briefBytes: 3120,
        bodyHash: "0".repeat(64),
        evidence: {
          items: args.annotations.map((item: any, index: number) => ({
            annotationId: item.annotationId,
            reference: index + 1,
            included: ["intent", "target", "page", "text"],
            omitted: [],
            unavailable: [],
            captureState: "complete",
            targetKind: "element",
          })),
          textBytes: 3120,
          imageCount: 0,
          imageBytes: 0,
        },
        attachments: [],
        textOnly: false,
        readOnly: "not-applicable",
        issues: [],
        sendable: true,
        ...(args.sharedComponent ? { sharedComponent: args.sharedComponent } : {}),
      };
    default:
      throw new Error(`Unexpected annotation fixture command: ${command}`);
  }
}

/** Called by `main.tsx` for this path only, before the first render. */
export function installAnnotationComponentGroupsFixture() {
  window.orkestrator = {
    invoke: async (command: string, args: Record<string, unknown> = {}) => handle(command, args),
    listen: () => () => {},
  } as unknown as Window["orkestrator"];

  const panel: BrowserAnnotationPanelState =
    view === "review"
      ? {
          open: true,
          selectedAnnotationId: "save-settings",
          filter: { scope: "all", state: "open" },
        }
      : view === "all"
        ? { open: true, filter: { scope: "all", state: "open" } }
        : { open: true, filter: { scope: legacy ? "page" : "component", state: "open" } };

  const tabs: TabInfo[] = [
    { id: TAB, type: "browser", browserData: { url: PAGE_URL, annotationPanel: panel } },
  ];
  getWindowScope()
    .commandScope()
    .store(paneLayoutStore)
    .setState({
      activeEnvironmentId: ENVIRONMENT,
      environments: new Map([
        [
          ENVIRONMENT,
          {
            root: { kind: "leaf", id: "pane-1", tabs, activeTabId: TAB },
            activePaneId: "pane-1",
            containerId: null,
          },
        ],
      ]),
    });
}

function currentPage(url: string): CurrentAnnotationPage {
  const parsed = new URL(url);
  const service = { kind: "port" as const, port: Number(parsed.port) };
  const { route } = sanitizeWebAnnotationUrl(url);
  return {
    service,
    route,
    pageKey: webAnnotationPageKey({ service, route }),
    label: `${parsed.host}${route}`,
  };
}

export function AnnotationComponentGroupsFixture() {
  const data = usePaneLayoutStore((state) => {
    const root = state.environments.get(ENVIRONMENT)?.root;
    return root?.kind === "leaf"
      ? (root as { tabs: TabInfo[] }).tabs.find((tab) => tab.id === TAB)?.browserData
      : undefined;
  }) ?? { url: PAGE_URL };
  const annotations = useBrowserAnnotations({
    tabId: TAB,
    environmentId: ENVIRONMENT,
    isActive: true,
    data,
    currentPage: currentPage(data.url),
    previewAttached: true,
    navigateToPage: () => ({ ok: true }),
  });
  return (
    <main className="dark bg-background text-foreground" data-testid="groups-fixture">
      <div className="@container/browser flex h-screen w-full flex-col">
        <AnnotationsButton annotations={annotations} />
        <AnnotatedPreviewArea annotations={annotations}>
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
            Preview
          </div>
        </AnnotatedPreviewArea>
      </div>
    </main>
  );
}
