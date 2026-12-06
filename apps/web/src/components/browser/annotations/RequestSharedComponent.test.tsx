import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type {
  WebAnnotationComponent,
  WebAnnotationPageIdentity,
  WebAnnotationRequest,
  WebAnnotationResult,
} from "@orkestrator/protocol/web-annotations";
import {
  FIXTURE_TIME,
  fixtureCapture,
  fixtureDestination,
  fixturePage,
  fixtureRequest,
} from "@orkestrator/protocol/testing/web-annotations-fixtures";
import { resetWebAnnotationAssetsForTests } from "@/lib/web-annotations/assets";
import { resetComponentGroupReadsForTests } from "@/lib/web-annotations/component-groups";
import { resetWebAnnotationSyncForTests } from "@/lib/web-annotations/sync";
import {
  createFakeCaptureApi,
  FakeWebAnnotationBackend,
  fixtureCapabilities,
  installFakeOrkestrator,
  invokeMock,
} from "@/test/web-annotation-fakes";
import {
  AnnotationHarness,
  navigateToPageMock,
  panelState,
  seedBrowserLayout,
  useAnnotationUiTestBudget,
} from "@/test/web-annotation-harness";
import { retargetSharedOffer } from "./AnnotationThread";
import { coveredComponentNotes } from "./RequestSharedComponent";

let backend: FakeWebAnnotationBackend;
let bus: ReturnType<typeof installFakeOrkestrator>;

const BUTTON: WebAnnotationComponent = {
  key: "component-button",
  path: "src/components/Button.tsx",
  name: "Button",
  producer: "orkestrator-vite",
};

function page(route: string): WebAnnotationPageIdentity {
  return { ...fixturePage, route, displayUrl: `http://localhost:5173${route}`, title: route };
}

function selection(annotationId: string, reference: number) {
  return {
    annotationId,
    reference,
    contentRevision: 1,
    captureId: `capture-${annotationId}`,
    captureRevision: 1,
    entryIds: [],
    desiredOutcome: null,
    historicalEvidence: false,
  };
}

function seedSharedRequest(
  state: WebAnnotationRequest["state"],
  overrides: Partial<WebAnnotationRequest> = {},
) {
  const request = fixtureRequest(state, {
    id: "request-shared",
    selections: [selection("on-settings", 1), selection("on-profile", 2), selection("on-team", 3)],
    sharedComponent: { source: "source-hint", key: BUTTON.key },
    ...overrides,
  });
  backend.requests.set(request.id, request);
  for (const [id, route] of [
    ["on-settings", "/settings"],
    ["on-profile", "/profile"],
    ["on-team", "/team"],
  ] as const) {
    backend.seed({
      id,
      title: id,
      page: page(route),
      component: BUTTON,
      requestIds: [request.id],
      activeRequestId: null,
    });
  }
  return request;
}

function result(overrides: Partial<WebAnnotationResult> = {}): WebAnnotationResult {
  return {
    id: "result-1",
    requestId: "request-shared",
    bodyHash: "0".repeat(64),
    revision: 1,
    provenance: "agent-reported",
    provisional: false,
    outcomes: [
      { annotationId: "on-settings", outcome: "addressed", note: null },
      { annotationId: "on-profile", outcome: "partly-addressed", note: null },
    ],
    summary: "Shared padding fix in Button.",
    files: ["src/components/Button.tsx"],
    checks: [],
    evidenceAssetIds: [],
    captureIds: [],
    limitations: [],
    questions: [],
    supersedes: null,
    createdAt: FIXTURE_TIME,
    reportedRevision: 1,
    observations: [
      {
        captureId: "after-1",
        annotationId: "on-settings",
        capturedAt: FIXTURE_TIME,
        provenance: "app-observed",
        assetIds: [],
        comparison: {
          contentRevision: 1,
          captureRevision: 1,
          comparedCaptureId: "capture-on-settings",
          targetMatch: "same-target",
          differences: [],
          zoomFactor: 1,
          deviceScaleFactor: 2,
          scroll: { x: 0, y: 0 },
          stability: "stable",
          masks: [],
        },
      },
    ],
    ...overrides,
  };
}

describe("shared-component requests (to-do 8339, retired)", () => {
  useAnnotationUiTestBudget();
  beforeEach(() => {
    resetWebAnnotationSyncForTests();
    resetWebAnnotationAssetsForTests();
    resetComponentGroupReadsForTests();
    window.localStorage.clear();
    navigateToPageMock.mockClear();
    bus = installFakeOrkestrator({ capture: createFakeCaptureApi().api });
    backend = new FakeWebAnnotationBackend("env-1").install();
    backend.capabilities = fixtureCapabilities({ componentGroups: true });
  });
  afterEach(() => {
    cleanup();
    resetWebAnnotationSyncForTests();
    resetComponentGroupReadsForTests();
    bus.restore();
    invokeMock.mockImplementation(() => Promise.resolve());
  });

  test("the review lists every selected page with its outcome and capture", async () => {
    seedSharedRequest("awaiting-review", { resultIds: ["result-1"] });
    backend.results.set("result-1", result());
    backend.captures.set(
      "after-1",
      fixtureCapture("element", {
        id: "after-1",
        annotationId: "on-settings",
        page: page("/settings"),
      }),
    );
    seedBrowserLayout({
      open: true,
      selectedAnnotationId: "on-settings",
      filter: { scope: "all", state: "open" },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    const review = await screen.findByRole("region", { name: "Shared component review" });
    expect(review.getAttribute("data-shared-component-review")).toBe("source-hint");
    expect(within(review).getByText(/One change to a shared component \(Button\)/)).toBeTruthy();
    await waitFor(() =>
      expect(review.querySelector("[data-shared-capture-count]")?.textContent).toContain(
        "Captured on 1 of 3 selected pages",
      ),
    );
    const rows = within(review).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toContain("this note");
    expect(rows[0]!.textContent).toContain("Agent reports: addressed");
    expect(rows[0]!.textContent).toContain("result captured");
    expect(rows[1]!.textContent).toContain("Agent reports: partly addressed");
    expect(rows[1]!.textContent).toContain("not captured yet");
    expect(rows[2]!.textContent).toContain("No outcome reported");
    // Each page opens on its own; each note is accepted from its own thread.
    fireEvent.click(within(rows[1]!).getByRole("button", { name: "Open page" }));
    expect(navigateToPageMock).toHaveBeenCalledTimes(1);
    expect(within(review).queryByRole("button", { name: /Accept/ }) === null).toBe(true);
    fireEvent.click(within(rows[2]!).getByRole("button", { name: "Review note" }));
    await waitFor(() => expect(panelState()?.selectedAnnotationId).toBe("on-team"));
  });

  test("the original pages stay visible after reselection, and a wrong-service capture earns no credit", async () => {
    seedSharedRequest("awaiting-review", { resultIds: ["result-1"] });
    const current = backend.annotations.get("on-profile")!;
    current.page = page("/settings");
    current.currentCaptureId = "replacement";
    backend.captures.delete("capture-on-team");
    const after = result().observations![0]!;
    backend.results.set(
      "result-1",
      result({
        observations: [
          {
            ...after,
            annotationId: "on-profile",
            comparison: {
              ...after.comparison,
              comparedCaptureId: "capture-on-profile",
              differences: ["service"],
            },
          },
        ],
      }),
    );
    backend.captures.set(
      "after-1",
      fixtureCapture("element", {
        id: "after-1",
        annotationId: "on-profile",
        page: { ...page("/profile"), service: { kind: "port", port: 3456 } },
      }),
    );
    seedBrowserLayout({ open: true, selectedAnnotationId: "on-settings" });
    renderInAppCommandScope(<AnnotationHarness />);
    const review = await screen.findByRole("region", { name: "Shared component review" });
    await within(review).findByText(/Captured on 0 of 2 known selected pages/);
    expect(within(review).getByText(/Selected page unavailable for 1 note/)).toBeTruthy();
    const profile = within(review).getAllByRole("listitem")[1]!;
    expect(profile.textContent).toContain("/profile");
    expect(profile.textContent).toContain("capture does not verify this page");
    fireEvent.click(within(profile).getByRole("button", { name: "Open page" }));
    expect(navigateToPageMock).toHaveBeenCalledWith(page("/profile"));
  });

  test("a resolved note counts both other pages under the open filter", async () => {
    seedSharedRequest("awaiting-review");
    backend.annotations.get("on-settings")!.state = "resolved";
    seedBrowserLayout({
      open: true,
      selectedAnnotationId: "on-settings",
      filter: { scope: "all", state: "open" },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    expect(await screen.findByRole("button", { name: /also noted on 2 other pages/ })).toBeTruthy();
  });

  test("an open grouped note shows its chip in the thread", async () => {
    seedSharedRequest("awaiting-review");
    seedBrowserLayout({
      open: true,
      selectedAnnotationId: "on-profile",
      filter: { scope: "all", state: "open" },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    const chip = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(`[data-component-chip="${BUTTON.key}"]`);
      expect(found).toBeTruthy();
      return found!;
    });
    expect(chip.getAttribute("aria-label")).toContain("also noted on 2 other pages");
  });

  test("a retarget keeps the old request's shared-component framing", async () => {
    seedSharedRequest("queued", {
      blockedReason: "destination-unavailable",
      destinationMissingAt: "2026-09-21T12:00:00Z",
      destination: fixtureDestination,
    });
    backend.destinations = [
      {
        ...backend.destinations[0]!,
        destination: {
          ...fixtureDestination,
          tabId: "tab-agent-2",
          logicalSessionKey: "env-env-1:tab-agent-2",
          label: "Codex review",
          agent: "codex",
        },
        title: "Codex review",
      },
    ];
    seedBrowserLayout({ open: true, selectedAnnotationId: "on-settings" });
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await screen.findByRole("article", { name: /with Claude Code/ });
    fireEvent.click(within(article).getByRole("button", { name: "Send to another session…" }));
    const composer = await screen.findByRole("region", { name: "Ask an agent" });
    fireEvent.click(await within(composer).findByRole("radio", { name: /Codex review/ }));
    const option = composer.querySelector<HTMLInputElement>(
      "[data-shared-component-option] input",
    )!;
    expect(option.checked).toBe(true);
    fireEvent.click(within(composer).getByRole("button", { name: /Request changes from/ }));
    await waitFor(() => expect(backend.callsOf("web_annotation_request_prepare")).toHaveLength(1));
    expect(backend.callsOf("web_annotation_request_prepare")[0]!.args).toMatchObject({
      retargetOf: "request-shared",
      sharedComponent: { source: "source-hint", key: BUTTON.key },
    });
  });

  test("capture counts are per distinct page, and retarget offers keep the user's framing", () => {
    const pages = new Map<string, WebAnnotationPageIdentity | null>([
      ["a", page("/one")],
      ["b", page("/one")],
      ["c", page("/two")],
      ["d", null],
    ]);
    expect(coveredComponentNotes(pages, null, new Map()).size).toBe(0);
    expect(
      coveredComponentNotes(
        pages,
        result({
          observations: [
            { ...result().observations![0]!, captureId: "after-b", annotationId: "b" },
            { ...result().observations![0]!, captureId: "after-c", annotationId: "c" },
            { ...result().observations![0]!, captureId: "after-d", annotationId: "d" },
          ],
        }),
        new Map([
          ["after-b", page("/one#anchor")],
          ["after-c", page("/wrong")],
          ["after-d", page("/three")],
        ]),
      ),
    ).toEqual(new Set(["b"]));
    expect(retargetSharedOffer("r1", { source: "user" })).toEqual({
      automatic: null,
      name: null,
      resetKey: "retarget:r1",
      startChecked: true,
    });
    expect(retargetSharedOffer("r1", { source: "source-hint", key: "k" }).automatic).toEqual({
      source: "source-hint",
      key: "k",
    });
  });
});
