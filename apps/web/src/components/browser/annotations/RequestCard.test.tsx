import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useAnnotationUiTestBudget } from "@/test/web-annotation-harness";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  WEB_ANNOTATION_BLOCKED_REASON_LABELS,
  WEB_ANNOTATION_REQUEST_STATE_LABELS,
  type WebAnnotationRequestState,
} from "@orkestrator/protocol/web-annotations";
import { fixtureRequest } from "@orkestrator/protocol/testing/web-annotations-fixtures";
import { resetWebAnnotationAssetsForTests } from "@/lib/web-annotations/assets";
import { resetWebAnnotationSyncForTests } from "@/lib/web-annotations/sync";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import {
  createFakeCaptureApi,
  FakeWebAnnotationBackend,
  installFakeOrkestrator,
  invokeMock,
} from "@/test/web-annotation-fakes";
import {
  AnnotationHarness,
  navigateToPageMock,
  seedBrowserLayout,
} from "@/test/web-annotation-harness";
import { filesPanelTestState } from "@/test/files-panel-state";
import { appCommandStore } from "@/test/app-command-store";

let backend: FakeWebAnnotationBackend;
let bus: ReturnType<typeof installFakeOrkestrator>;

function seedWithRequest(state: WebAnnotationRequestState, overrides = {}) {
  const request = fixtureRequest(state, { id: `request-${state}`, ...overrides });
  backend.requests.set(request.id, request);
  backend.seed({
    id: "annotation-1",
    title: "Save button",
    currentCaptureId: "capture-element",
    requestIds: [request.id],
    activeRequestId: request.reservation ? request.id : null,
  });
  seedBrowserLayout({ open: true, selectedAnnotationId: "annotation-1" }, [
    {
      id: "tab-agent-1",
      type: "agent-native",
      nativeAgentData: { environmentId: "env-1", platform: "claude" },
    },
  ]);
  return request;
}

async function card() {
  return screen.findByRole("article", { name: /with Claude Code/ });
}

describe("request cards", () => {
  useAnnotationUiTestBudget();
  beforeEach(() => {
    resetWebAnnotationSyncForTests();
    resetWebAnnotationAssetsForTests();
    window.localStorage.clear();
    bus = installFakeOrkestrator({ capture: createFakeCaptureApi().api });
    backend = new FakeWebAnnotationBackend("env-1").install();
    navigateToPageMock.mockClear();
  });
  afterEach(() => {
    cleanup();
    resetWebAnnotationSyncForTests();
    bus.restore();
    invokeMock.mockImplementation(() => Promise.resolve());
  });

  test("a queued hold explains the draft and offers Open chat / Choose another session", async () => {
    seedWithRequest("queued");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    expect(
      within(article).getByText(WEB_ANNOTATION_BLOCKED_REASON_LABELS["compose-draft"]),
    ).toBeTruthy();
    fireEvent.click(within(article).getByRole("button", { name: "Open chat" }));
    const layout = appCommandStore(paneLayoutStore).getState().environments.get("env-1")!;
    expect((layout.root as { activeTabId: string }).activeTabId).toBe("tab-agent-1");

    fireEvent.click(within(article).getByRole("button", { name: "Choose another session" }));
    // Retargeting withdraws the old request only when the new one is sent.
    const composer = await screen.findByRole("region", { name: "Ask an agent" });
    expect(backend.callsOf("web_annotation_request_cancel")).toHaveLength(0);
    expect(composer.querySelector('[data-composer-reference="retarget"]')).toBeTruthy();
  });

  test("unconfirmed delivery retries with the same id and warns before discarding", async () => {
    seedWithRequest("unconfirmed");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    expect(within(article).getByText(WEB_ANNOTATION_REQUEST_STATE_LABELS.unconfirmed)).toBeTruthy();
    fireEvent.click(within(article).getByRole("button", { name: "Retry delivery" }));
    await waitFor(() =>
      expect(backend.callsOf("web_annotation_request_recover")[0]?.args).toMatchObject({
        requestId: "request-unconfirmed",
        action: "retry",
      }),
    );
  });

  test("canceling a queued request confirms it was never sent", async () => {
    seedWithRequest("queued");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    fireEvent.click(within(article).getByRole("button", { name: "Cancel request" }));
    expect(await within(article).findByText("Request canceled. It was never sent.")).toBeTruthy();
  });

  // The backend's observer revises a request for its own bookkeeping, at any
  // moment between the panel's last read and the click (flake 9805).
  test("a bookkeeping revision after the panel's read does not refuse Cancel", async () => {
    const request = seedWithRequest("queued", { blockedReason: "compose-draft" });
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    backend.requests.set(request.id, {
      ...request,
      blockedReason: null,
      revision: request.revision + 1,
    });
    fireEvent.click(within(article).getByRole("button", { name: "Cancel request" }));
    expect(await within(article).findByText("Request canceled. It was never sent.")).toBeTruthy();
    expect(
      backend.callsOf("web_annotation_request_cancel").map(({ args }) => args.expectedRevision),
    ).toEqual([request.revision, request.revision + 1]);
  });

  /** Revise the request again right after each of the next `times` reads of it. */
  function reviseAfterReads(requestId: string, times: number) {
    let left = times;
    backend.overrides.set("web_annotation_request_get", () => {
      const read = backend.requests.get(requestId)!;
      if (left > 0) {
        left -= 1;
        backend.requests.set(requestId, { ...read, revision: read.revision + 1 });
      }
      return { request: read, results: [] };
    });
  }

  test("a second bookkeeping revision before the retry does not refuse Cancel either", async () => {
    const request = seedWithRequest("queued");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    backend.requests.set(request.id, { ...request, revision: request.revision + 1 });
    reviseAfterReads(request.id, 1);
    fireEvent.click(within(article).getByRole("button", { name: "Cancel request" }));
    expect(await within(article).findByText("Request canceled. It was never sent.")).toBeTruthy();
    expect(
      backend.callsOf("web_annotation_request_cancel").map(({ args }) => args.expectedRevision),
    ).toEqual([request.revision, request.revision + 1, request.revision + 2]);
  });

  test("Cancel gives up on a request that is revised before every retry", async () => {
    const request = seedWithRequest("queued");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    backend.requests.set(request.id, { ...request, revision: request.revision + 1 });
    reviseAfterReads(request.id, Number.POSITIVE_INFINITY);
    fireEvent.click(within(article).getByRole("button", { name: "Cancel request" }));
    expect(await within(article).findByText(/^This changed elsewhere/)).toBeTruthy();
    expect(backend.callsOf("web_annotation_request_cancel")).toHaveLength(5);
    expect(backend.requests.get(request.id)?.state).toBe("queued");
  });

  test("a request whose delivery became uncertain is not canceled by a stale Cancel", async () => {
    const request = seedWithRequest("queued");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    backend.requests.set(request.id, {
      ...request,
      state: "unconfirmed",
      blockedReason: null,
      revision: request.revision + 1,
    });
    fireEvent.click(within(article).getByRole("button", { name: "Cancel request" }));
    expect(await within(article).findByText(/^This changed elsewhere/)).toBeTruthy();
    // The card now offers what fits an uncertain delivery instead of Cancel.
    expect(await within(article).findByRole("button", { name: "Retry delivery" })).toBeTruthy();
    expect(within(article).getByRole("button", { name: "Discard" })).toBeTruthy();
    expect(within(article).queryByRole("button", { name: "Cancel request" }) === null).toBe(true);
    expect(backend.callsOf("web_annotation_request_cancel")).toHaveLength(1);
    expect(backend.requests.get(request.id)?.state).toBe("unconfirmed");
  });

  test("a request that started after the panel's read is not stopped by Cancel", async () => {
    const request = seedWithRequest("queued");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    backend.requests.set(request.id, {
      ...request,
      state: "running",
      revision: request.revision + 1,
    });
    fireEvent.click(within(article).getByRole("button", { name: "Cancel request" }));
    expect(await within(article).findByText(/^This changed elsewhere/)).toBeTruthy();
    expect(backend.callsOf("web_annotation_request_cancel")).toHaveLength(1);
    expect(backend.requests.get(request.id)?.state).toBe("running");
  });

  test("shows American spelling for a stored canceled request", async () => {
    seedWithRequest("cancelled", {
      cancelSource: "user",
      stateReason: "Cancelled by the user",
    });
    renderInAppCommandScope(<AnnotationHarness />);
    const article = within(await card());
    expect(article.getByText("Canceled", { exact: true })).toBeTruthy();
    expect(article.getByText("Canceled by the user")).toBeTruthy();
    expect(article.getByText("Canceled from the note")).toBeTruthy();
  });

  test("discarding unconfirmed delivery requires acknowledging that work may have run", async () => {
    seedWithRequest("unconfirmed");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    fireEvent.click(within(article).getByRole("button", { name: "Discard" }));
    expect(within(article).getByText(/may already have run this request/)).toBeTruthy();
    expect(backend.callsOf("web_annotation_request_recover")).toHaveLength(0);
    fireEvent.click(within(article).getByRole("button", { name: "Discard anyway" }));
    await waitFor(() =>
      expect(backend.callsOf("web_annotation_request_recover")[0]?.args).toMatchObject({
        action: "discard",
      }),
    );
  });

  test("Stop is explicit and sends the expected request revision; closing the panel does not stop", async () => {
    const request = seedWithRequest("running");
    const revision = request.revision;
    renderInAppCommandScope(<AnnotationHarness />);
    await card();
    fireEvent.click(screen.getByRole("button", { name: "Close annotations" }));
    expect(backend.callsOf("web_annotation_request_cancel")).toHaveLength(0);
    cleanup();
    seedBrowserLayout({ open: true, selectedAnnotationId: "annotation-1" });
    renderInAppCommandScope(<AnnotationHarness />);
    const reopened = await card();
    fireEvent.click(within(reopened).getByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(backend.callsOf("web_annotation_request_cancel")[0]?.args).toMatchObject({
        requestId: request.id,
        expectedRevision: revision,
      }),
    );
    expect(
      await within(reopened).findByText(/Stopping\. The current turn may still finish/),
    ).toBeTruthy();
  });

  test("a response revision while the request runs does not refuse Stop", async () => {
    const request = seedWithRequest("running");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    // The agent streams: the backend stores its excerpt after the panel's read.
    backend.requests.set(request.id, {
      ...request,
      response: {
        text: "Adding the padding now.",
        capturedAt: request.updatedAt,
        provenance: "agent-reference",
        truncated: false,
      },
      revision: request.revision + 1,
    });
    fireEvent.click(within(article).getByRole("button", { name: "Stop" }));
    expect(
      await within(article).findByText(/Stopping\. The current turn may still finish/),
    ).toBeTruthy();
    expect(
      backend.callsOf("web_annotation_request_cancel").map(({ args }) => args.expectedRevision),
    ).toEqual([request.revision, request.revision + 1]);
    expect(backend.requests.get(request.id)?.state).toBe("cancelling");
  });

  test("a stale Stop joins a stop that another client already sent", async () => {
    const request = seedWithRequest("running");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    backend.requests.set(request.id, {
      ...request,
      state: "cancelling",
      cancelRequestedAt: request.updatedAt,
      revision: request.revision + 1,
    });
    fireEvent.click(within(article).getByRole("button", { name: "Stop" }));
    expect(
      await within(article).findByText(/Stopping\. The current turn may still finish/),
    ).toBeTruthy();
    expect(
      await within(article).findByText(WEB_ANNOTATION_REQUEST_STATE_LABELS.cancelling),
    ).toBeTruthy();
    // The card was read again: its Stop is now pending, not merely busy.
    expect(within(article).getByRole<HTMLButtonElement>("button", { name: "Stop" }).disabled).toBe(
      true,
    );
    // Only the refused cancel was sent, so the agent is not told to stop twice.
    expect(
      backend.callsOf("web_annotation_request_cancel").map(({ args }) => args.expectedRevision),
    ).toEqual([request.revision]);
    expect(backend.requests.get(request.id)?.revision).toBe(request.revision + 1);
  });

  test("a request that completed after the panel's read is not stopped by a stale Stop", async () => {
    const request = seedWithRequest("running");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    backend.requests.set(request.id, {
      ...request,
      state: "completed",
      reservation: false,
      settledAt: request.updatedAt,
      revision: request.revision + 1,
    });
    fireEvent.click(within(article).getByRole("button", { name: "Stop" }));
    expect(await within(article).findByText(/^This changed elsewhere/)).toBeTruthy();
    expect(
      await within(article).findByText(WEB_ANNOTATION_REQUEST_STATE_LABELS.completed),
    ).toBeTruthy();
    expect(within(article).queryByRole("button", { name: "Stop" }) === null).toBe(true);
    expect(backend.callsOf("web_annotation_request_cancel")).toHaveLength(1);
    expect(backend.requests.get(request.id)?.state).toBe("completed");
  });

  test("needs-input deep-links to the chat to answer", async () => {
    seedWithRequest("needs-input");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    fireEvent.click(within(article).getByRole("button", { name: "Answer in chat" }));
    const layout = appCommandStore(paneLayoutStore).getState().environments.get("env-1")!;
    expect((layout.root as { activeTabId: string }).activeTabId).toBe("tab-agent-1");
  });

  test("review shows the response and actions; accept resolves the reviewed revision", async () => {
    seedWithRequest("awaiting-review", {
      response: {
        text: "Added 8px padding to the Save button.",
        capturedAt: "2026-09-21T12:00:00.000Z",
        provenance: "agent-reference",
        truncated: false,
      },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    expect(await within(article).findByText("Added 8px padding to the Save button.")).toBeTruthy();
    expect(within(article).getByRole("button", { name: "Open full conversation" })).toBeTruthy();

    fireEvent.click(within(article).getByRole("button", { name: "Open updated page" }));
    expect(navigateToPageMock).toHaveBeenCalledTimes(1);
    fireEvent.click(
      within(article).getByRole("button", { name: "Open changes (current workspace diff)" }),
    );
    expect(filesPanelTestState()).toMatchObject({ isOpen: true, activeTab: "changes" });

    fireEvent.click(within(article).getByRole("button", { name: "Accept and resolve" }));
    await waitFor(() => expect(backend.annotations.get("annotation-1")!.state).toBe("resolved"));
    expect(backend.callsOf("web_annotation_resolve")[0]!.args).toMatchObject({
      annotationId: "annotation-1",
      expectedContentRevision: 1,
      expectedCaptureId: "capture-element",
      requestId: "request-awaiting-review",
    });
    expect(await screen.findByRole("button", { name: "Reopen" })).toBeTruthy();
  });

  test("accepting a result for older content explains the newer requirement", async () => {
    seedWithRequest("awaiting-review");
    // A new note was added after dispatch.
    backend.annotations.get("annotation-1")!.contentRevision = 2;
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    expect(within(article).getByText(/used an older version of the note/)).toBeTruthy();
    fireEvent.click(within(article).getByRole("button", { name: "Accept and resolve" }));
    expect(await within(article).findByText(/would hide those newer requirements/)).toBeTruthy();
    expect(backend.annotations.get("annotation-1")!.state).toBe("open");
    fireEvent.click(within(article).getByRole("button", { name: "Review older result" }));
    expect(within(article).getByText(/Historical result/)).toBeTruthy();
  });

  test("failed requests keep their reason and offer another attempt", async () => {
    seedWithRequest("failed");
    renderInAppCommandScope(<AnnotationHarness />);
    const article = await card();
    expect(within(article).getByText("The provider rejected the prompt.")).toBeTruthy();
    fireEvent.click(within(article).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("region", { name: "Ask an agent" })).toBeTruthy();
  });
});
