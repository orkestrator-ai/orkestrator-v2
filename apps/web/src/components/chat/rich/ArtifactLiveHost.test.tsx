import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { lazy, Suspense } from "react";
import { TRANSCRIPT_ARTIFACT_COMMANDS } from "@orkestrator/protocol/transcript-artifact-commands";
import { ARTIFACT_FRAME_CHANNEL } from "@orkestrator/protocol/artifact-frame-channel";
import { FRONTEND_RENDER_POLICY } from "@orkestrator/protocol/rich-content-policy";
import type { ArtifactHostApi, ArtifactHostEvent } from "@orkestrator/protocol/artifact-host-ipc";
import { invoke } from "@/lib/native/backend";
import { resetTranscriptArtifactCapabilities } from "@/hooks/useTranscriptArtifactCapabilities";
import {
  LIVE_HOST_INVALIDATION_REASONS,
  LIVE_HOSTS_PER_WINDOW,
  LIVE_SESSION_MAX_WAIT_MS,
  liveHostScopeInvalidation,
  useArtifactLiveHostStore,
  type LiveArtifactRequest,
} from "@/stores/artifactLiveHostStore";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import type { BackendId } from "@orkestrator/protocol/federation";
import { environmentStore } from "@/stores/environmentStore";
import { uiStore } from "@/stores/uiStore";
import type { Environment } from "@/types";
import { LazyArtifactLiveHost } from "./LazyArtifactLiveHost";
import { ArtifactLiveHost, ArtifactLivePlaceholder } from "./ArtifactLiveHost";
import { loadArtifactLiveHost } from "@/lib/window-view-loaders";
import { appCommandStore } from "@/test/app-command-store";

import { resetArtifactNetworkBlock } from "@/lib/chat/artifact-network-block";
import { latestArtifactResultCandidate } from "@/lib/chat/artifact-result-candidates";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;

/** The scope every request here comes from: the app's command scope. */
const owner = () => getWindowScope().commandScope();

function target(id: string, overrides: Partial<LiveArtifactRequest> = {}): LiveArtifactRequest {
  return {
    occurrenceKey: `occurrence-${id}`,
    publicationId: `pub_${id}abcdefgh`,
    artifactId: `art_${id}abcdefgh`,
    revision: 1,
    title: `Calculator ${id}`,
    scope: {
      backendId: "backend-1",
      environmentId: "env-1",
      logicalSessionKey: "s1",
      generation: "g1",
    },
    ...overrides,
  };
}

const CONTENT_ORIGIN = "http://127.0.0.1:9999";

let sessionCounter = 0;
function liveSessionFor(args: Record<string, unknown>) {
  sessionCounter += 1;
  const id = String(args.publicationId).slice(4, 5);
  return {
    contentUrl: `http://127.0.0.1:9999/artifact/${id}?cap=${sessionCounter}`,
    shellUrl: `${CONTENT_ORIGIN}/shell/${id}?cap=${sessionCounter}`,
    expiresAt: "2026-10-20T11:00:00.000Z",
    preparedSha256: "e".repeat(64),
    artifactId: `art_${id}abcdefgh`,
    revision: 1,
    generation: `live-gen-${sessionCounter}`,
    readinessNonce: "nonce-12345678",
  };
}

function calls(command: string): Array<Record<string, unknown>> {
  return invokeMock.mock.calls
    .filter((call) => call[0] === command)
    .map((call) => call[1] as Record<string, unknown>);
}

beforeEach(() => {
  sessionCounter = 0;
  resetArtifactNetworkBlock({ [CONTENT_ORIGIN]: "enforced" });
  resetTranscriptArtifactCapabilities();
  useArtifactLiveHostStore.getState().resetForTests();
  invokeMock.mockReset();
  invokeMock.mockImplementation((command: string, args: Record<string, unknown>) => {
    if (command === TRANSCRIPT_ARTIFACT_COMMANDS.capabilities) {
      return Promise.resolve({
        backendId: "backend-1",
        liveInteractive: true,
        rolloutFlags: { liveInteractive: true },
      });
    }
    if (command === TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession)
      return Promise.resolve(liveSessionFor(args));
    return Promise.resolve(undefined);
  });
});

afterEach(() => {
  cleanup();
  delete (window as { orkestrator?: unknown }).orkestrator;
});

/** The inline surface has no layout in happy-dom, so it is off-screen; query its chrome directly. */
function button(label: string): HTMLButtonElement {
  const element = document.querySelector(`[data-artifact-live-host] button[aria-label="${label}"]`);
  if (!element) throw new Error(`no button ${label}`);
  return element as HTMLButtonElement;
}

function buttonWithText(text: string): HTMLButtonElement {
  const element = Array.from(document.querySelectorAll("[data-artifact-live-host] button")).find(
    (candidate) => candidate.textContent?.includes(text),
  );
  if (!element) throw new Error(`no button with ${text}`);
  return element as HTMLButtonElement;
}

function frame(): HTMLIFrameElement {
  const element = document.querySelector("iframe[data-artifact-live-frame]");
  if (!element) throw new Error("no live frame");
  return element as HTMLIFrameElement;
}

function post(source: unknown, data: unknown, origin = CONTENT_ORIGIN) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, origin, source: source as Window }));
  });
}

async function startA() {
  render(
    <>
      <ArtifactLivePlaceholder occurrenceKey="occurrence-a" />
      <ArtifactLiveHost />
    </>,
  );
  act(() => {
    useArtifactLiveHostStore.getState().request(owner(), target("a"));
  });
  await waitFor(() =>
    expect(document.querySelector("iframe[data-artifact-live-frame]")).not.toBeNull(),
  );
}

describe("ArtifactLiveHost (browser mode)", () => {
  test("without the network block the page loads only when the reader runs it", async () => {
    resetArtifactNetworkBlock({ [CONTENT_ORIGIN]: "not-enforced" });
    render(<ArtifactLiveHost />);
    act(() => {
      useArtifactLiveHostStore.getState().request(owner(), { ...target("a"), placement: "panel" });
    });
    const run = await screen.findByRole("button", { name: "Run page" });
    expect(screen.getByText(/This page can use the network if you run it/)).toBeTruthy();
    expect(screen.getByText(/Not running/)).toBeTruthy();
    expect(document.querySelector("iframe") === null).toBe(true);
    fireEvent.click(run);
    await waitFor(() =>
      expect(document.querySelector("iframe")?.getAttribute("src")).toBe(
        `${CONTENT_ORIGIN}/shell/a?cap=1`,
      ),
    );
    expect(screen.queryByText(/can use the network/) === null).toBe(true);
  });

  describe("a session that waited for the reader", () => {
    let now = 0;
    let clock: ReturnType<typeof spyOn>;
    beforeEach(() => {
      now = Date.now();
      clock = spyOn(Date, "now").mockImplementation(() => now);
      resetArtifactNetworkBlock({ [CONTENT_ORIGIN]: "not-enforced" });
    });
    afterEach(() => clock.mockRestore());
    const waiting = async () => {
      render(<ArtifactLiveHost />);
      act(() => {
        useArtifactLiveHostStore
          .getState()
          .request(owner(), { ...target("a"), placement: "panel" });
      });
      return screen.findByRole("button", { name: "Run page" });
    };
    const src = () =>
      document.querySelector("iframe[data-artifact-live-frame]")?.getAttribute("src");

    test("is loaded while it is surely valid", async () => {
      const run = await waiting();
      now += LIVE_SESSION_MAX_WAIT_MS;
      fireEvent.click(run);
      await waitFor(() => expect(src()).toBe(`${CONTENT_ORIGIN}/shell/a?cap=1`));
      expect(calls(TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession)).toHaveLength(1);
    });

    test.each([
      ["waited too long", LIVE_SESSION_MAX_WAIT_MS + 1],
      ["the clock was set back", -1],
    ])("is replaced when %s, and the reader is not asked twice", async (_case, wait) => {
      const run = await waiting();
      now += wait;
      fireEvent.click(run);
      await waitFor(() => expect(src()).toBe(`${CONTENT_ORIGIN}/shell/a?cap=2`));
      expect(calls(TRANSCRIPT_ARTIFACT_COMMANDS.closeLiveSession)).toEqual([
        { generation: "live-gen-1" },
      ]);
      expect(screen.queryByText(/can use the network/) === null).toBe(true);
      expect(useArtifactLiveHostStore.getState().active).toMatchObject({
        placement: "panel",
        sessionNumber: 1,
      });
    });

    test("from another content origin, its replacement asks again", async () => {
      const moved = "http://127.0.0.1:7777";
      resetArtifactNetworkBlock({ [CONTENT_ORIGIN]: "not-enforced", [moved]: "not-enforced" });
      const run = await waiting();
      now += LIVE_SESSION_MAX_WAIT_MS + 1;
      const before = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command: string, args: Record<string, unknown>) =>
        command === TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession
          ? Promise.resolve({
              ...liveSessionFor(args),
              contentUrl: `${moved}/artifact/a?cap=2`,
              shellUrl: `${moved}/shell/a?cap=2`,
            })
          : before(command, args),
      );
      fireEvent.click(run);
      await waitFor(() =>
        expect(calls(TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession)).toHaveLength(2),
      );
      const again = await screen.findByRole("button", { name: "Run page" });
      expect(src()).toBeUndefined();
      fireEvent.click(again);
      await waitFor(() => expect(src()).toBe(`${moved}/shell/a?cap=2`));
    });
  });

  test("each session is checked for itself: an answer for an earlier one starts nothing", async () => {
    await startA();
    resetArtifactNetworkBlock({ [CONTENT_ORIGIN]: "not-enforced" });
    act(() => useArtifactLiveHostStore.getState().reset());
    await screen.findByText(/This page can use the network if you run it/);
    expect(document.querySelector("iframe[data-artifact-live-frame]") === null).toBe(true);
  });

  test("releases an artifact session that arrives after switching away before the first host mount", async () => {
    const opening = Promise.withResolvers<ReturnType<typeof liveSessionFor>>();
    invokeMock.mockImplementation(async (command: string) =>
      command === TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession ? opening.promise : undefined,
    );
    render(<LazyArtifactLiveHost />);
    const store = useArtifactLiveHostStore.getState();
    act(() => {
      appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });
      store.request(owner(), target("a"));
    });
    expect(useArtifactLiveHostStore.getState().active?.phase).toBe("opening");
    expect(document.querySelectorAll("[data-artifact-live-host]")).toHaveLength(0);

    act(() => {
      appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-2" });
    });
    expect(useArtifactLiveHostStore.getState().ended?.reason).toBe(
      LIVE_HOST_INVALIDATION_REASONS.environmentChanged,
    );

    await act(async () => {
      opening.resolve(liveSessionFor({ publicationId: "pub_aabcdefgh" }));
      await import("./ArtifactLiveHost");
    });
    await waitFor(() =>
      expect(calls(TRANSCRIPT_ARTIFACT_COMMANDS.closeLiveSession)).toContainEqual({
        generation: "live-gen-1",
      }),
    );
    expect(useArtifactLiveHostStore.getState().active).toBeNull();
    expect(document.querySelectorAll("[data-artifact-live-host]")).toHaveLength(0);
  });

  test("mounts for an active request and shows a switch queued before the host commits", async () => {
    render(<LazyArtifactLiveHost />);
    const store = useArtifactLiveHostStore.getState();
    act(() => {
      store.request(owner(), target("a"));
      store.request(owner(), target("b"));
    });
    expect(
      await screen.findByRole("dialog", { name: "Switch interactive artifact?" }),
    ).toBeTruthy();
    await waitFor(() => expect(frame().getAttribute("src")).toContain("/shell/a"));
    fireEvent.click(screen.getByRole("button", { name: "Keep current" }));
    expect(useArtifactLiveHostStore.getState().pendingSwitch).toBeNull();
  });

  test("an artifact opened before the window loaded its host is shown once it has", async () => {
    const arrived = Promise.withResolvers<void>();
    const Host = lazy(() => arrived.promise.then(loadArtifactLiveHost));
    render(
      <Suspense fallback={null}>
        <Host />
      </Suspense>,
    );
    act(() => {
      useArtifactLiveHostStore.getState().request(owner(), target("a"));
    });
    expect(document.querySelectorAll("[data-artifact-live-host]")).toHaveLength(0);
    arrived.resolve();
    await waitFor(() => expect(frame().getAttribute("src")).toContain("/shell/a"));
  });

  test("loads the trusted viewer shell, never the document, sandboxed with no referrer", async () => {
    await startA();
    const iframe = frame();
    // The shell keeps its own (content, cross-site) origin and nothing else.
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe.getAttribute("src")).toBe(`${CONTENT_ORIGIN}/shell/a?cap=1`);
    for (const forbidden of [
      "allow-forms",
      "allow-popups",
      "allow-downloads",
      "allow-modals",
      "allow-top-navigation",
    ]) {
      expect(iframe.getAttribute("sandbox")).not.toContain(forbidden);
    }
    expect(LIVE_HOSTS_PER_WINDOW).toBe(FRONTEND_RENDER_POLICY.liveExecutableHostsPerWindow);
    expect(document.querySelectorAll("[data-artifact-live-host]")).toHaveLength(1);
  });

  test("starting another artifact offers a clear switch and keeps one host per window", async () => {
    await startA();
    let result: string | undefined;
    act(() => {
      result = useArtifactLiveHostStore.getState().request(owner(), target("b"));
    });
    expect(result).toBe("switch-pending");
    expect(useArtifactLiveHostStore.getState().active?.target.title).toBe("Calculator a");
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(
      "One interactive artifact can be open outside the conversation at a time",
    );
    fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    await waitFor(() =>
      expect(frame().getAttribute("src")).toBe(`${CONTENT_ORIGIN}/shell/b?cap=2`),
    );
    expect(document.querySelectorAll("iframe[data-artifact-live-frame]")).toHaveLength(1);
    expect(calls(TRANSCRIPT_ARTIFACT_COMMANDS.closeLiveSession)).toContainEqual({
      generation: "live-gen-1",
    });
  });

  test("a leaf node's view runs on that node and reads that node's capabilities", async () => {
    const leafClient = new FakeNodeClient({
      nodeId: "bk_live-leaf" as BackendId,
      invoke: {
        [TRANSCRIPT_ARTIFACT_COMMANDS.capabilities]: {
          backendId: "backend-leaf",
          liveInteractive: true,
          rolloutFlags: { liveInteractive: true },
        },
        [TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession]: liveSessionFor,
        [TRANSCRIPT_ARTIFACT_COMMANDS.closeLiveSession]: undefined,
      },
    });
    const leaf = getWindowScope().open({ role: "leaf", client: leafClient });
    try {
      render(<ArtifactLiveHost />);
      act(() => {
        useArtifactLiveHostStore.getState().request(
          leaf,
          target("a", {
            scope: {
              backendId: "backend-leaf",
              environmentId: "env-1",
              logicalSessionKey: "s1",
              generation: "g1",
            },
          }),
        );
      });
      await waitFor(() =>
        expect(frame().getAttribute("src")).toBe(`${CONTENT_ORIGIN}/shell/a?cap=1`),
      );
      expect(leafClient.calls(TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession)).toHaveLength(1);
      expect(calls(TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession)).toHaveLength(0);
      // The command node reports backend-1; the leaf's own answer keeps the view.
      await waitFor(() =>
        expect(leafClient.calls(TRANSCRIPT_ARTIFACT_COMMANDS.capabilities)).toHaveLength(1),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(useArtifactLiveHostStore.getState().active?.target.nodeId).toBe(leaf.nodeId);
      expect(useArtifactLiveHostStore.getState().ended).toBeNull();

      act(() => leaf.dispose());
      expect(useArtifactLiveHostStore.getState().active).toBeNull();
      expect(document.querySelector("[data-artifact-live-host]") === null).toBe(true);
      expect(leafClient.calls(TRANSCRIPT_ARTIFACT_COMMANDS.closeLiveSession)).toHaveLength(1);
    } finally {
      leaf.dispose();
    }
  });

  test("cancelling the switch keeps the running view", async () => {
    await startA();
    act(() => {
      useArtifactLiveHostStore.getState().request(owner(), target("b"));
    });
    fireEvent.click(await screen.findByRole("button", { name: "Keep current" }));
    expect(useArtifactLiveHostStore.getState().pendingSwitch).toBeNull();
    expect(frame().getAttribute("src")).toBe(`${CONTENT_ORIGIN}/shell/a?cap=1`);
  });

  test("placement changes keep the same document instance", async () => {
    await startA();
    const original = frame();
    fireEvent.click(button("Show in panel"));
    expect(
      document.querySelector("[data-artifact-live-host]")?.getAttribute("data-placement"),
    ).toBe("panel");
    expect(frame()).toBe(original);
    fireEvent.click(button("Full screen"));
    expect(frame()).toBe(original);
    fireEvent.click(button("Show inline"));
    expect(frame()).toBe(original);
  });

  test("only ready messages from the captured shell with the nonce open the channel; link requests need a click", async () => {
    await startA();
    const iframe = frame();
    // happy-dom does not load cross-origin frames; stand in for the shell's window.
    const source = { postMessage: mock((_message: unknown, _origin: string) => {}) };
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: source });
    const ready = {
      channel: ARTIFACT_FRAME_CHANNEL,
      v: 1,
      type: "ready",
      protocolVersion: 1,
      nonce: "nonce-12345678",
    };
    // Wrong source, or the right window from another origin: ignored.
    post(window, ready);
    post(source, ready, "http://localhost:9999");
    post(source, ready, "null");
    expect(useArtifactLiveHostStore.getState().active?.phase).toBe("loading");
    post(source, ready);
    await waitFor(() => expect(useArtifactLiveHostStore.getState().active?.phase).toBe("ready"));
    // The theme goes only to the captured shell window at its exact origin, after ready.
    expect(source.postMessage).toHaveBeenCalledTimes(1);
    const [theme, origin] = source.postMessage.mock.calls[0]!;
    expect(origin).toBe(CONTENT_ORIGIN);
    expect(theme).toMatchObject({
      channel: ARTIFACT_FRAME_CHANNEL,
      type: "theme",
      generation: "live-gen-1",
    });
    const identity = { artifactId: "art_aabcdefgh", revision: 1, generation: "live-gen-1" };
    // Wrong generation: ignored.
    post(source, {
      channel: ARTIFACT_FRAME_CHANNEL,
      v: 1,
      type: "link-request",
      url: "https://example.com/x",
      label: "Docs",
      ...identity,
      generation: "old",
    });
    expect(document.querySelector('[data-artifact-link-request="true"]') === null).toBe(true);
    post(source, { channel: ARTIFACT_FRAME_CHANNEL, v: 1, type: "size", height: 900, ...identity });
    await waitFor(() => expect(useArtifactLiveHostStore.getState().active?.frameHeight).toBe(900));
    post(source, {
      channel: ARTIFACT_FRAME_CHANNEL,
      v: 1,
      type: "link-request",
      url: "https://example.com/docs",
      label: "Docs",
      ...identity,
    });
    await waitFor(() => expect(buttonWithText("Open example.com")).toBeTruthy());
    const open = buttonWithText("Open example.com");
    expect(calls("open_in_browser")).toHaveLength(0);
    fireEvent.click(open);
    await waitFor(() =>
      expect(calls("open_in_browser")).toEqual([{ url: "https://example.com/docs" }]),
    );
  });

  test("browser teardown removes the current generation's proposed values", async () => {
    await startA();
    const source = { postMessage: mock(() => {}) };
    Object.defineProperty(frame(), "contentWindow", { configurable: true, value: source });
    post(source, {
      channel: ARTIFACT_FRAME_CHANNEL,
      v: 1,
      type: "ready",
      protocolVersion: 1,
      nonce: "nonce-12345678",
    });
    post(source, {
      channel: ARTIFACT_FRAME_CHANNEL,
      v: 1,
      type: "result-candidate",
      protocolVersion: 2,
      artifactId: "art_aabcdefgh",
      revision: 1,
      generation: "live-gen-1",
      candidateId: "answer-1",
      value: { group: { value: 12 } },
    });
    expect(latestArtifactResultCandidate("art_aabcdefgh", 1)?.candidateId).toBe("answer-1");
    act(() => useArtifactLiveHostStore.getState().stop());
    expect(latestArtifactResultCandidate("art_aabcdefgh", 1)).toBeNull();
  });

  test("an unexpected reload invalidates the channel and shows the saved preview with Reset", async () => {
    await startA();
    act(() => {
      useArtifactLiveHostStore.setState((state) => ({
        active: state.active
          ? {
              ...state.active,
              target: {
                ...state.active.target,
                previewDataUrl: "data:image/png;base64,iVBORw0KGgo=",
              },
            }
          : null,
      }));
    });
    const iframe = frame();
    fireEvent.load(iframe);
    fireEvent.load(iframe);
    await waitFor(() =>
      expect(useArtifactLiveHostStore.getState().active?.phase).toBe("navigation-blocked"),
    );
    expect(document.querySelector("iframe[data-artifact-live-frame]") === null).toBe(true);
    expect(document.querySelector('img[alt="Saved preview of Calculator a"]')).not.toBeNull();
    fireEvent.click(buttonWithText("Reset (new interaction session)"));
    await waitFor(() =>
      expect(frame().getAttribute("src")).toBe(`${CONTENT_ORIGIN}/shell/a?cap=2`),
    );
    expect(document.querySelector("[data-artifact-live-host]")?.textContent).toContain(
      "new interaction session 2",
    );
  });

  test("the shell's dispose notice ends the channel and shows the saved preview", async () => {
    await startA();
    act(() => {
      useArtifactLiveHostStore.setState((state) => ({
        active: state.active
          ? {
              ...state.active,
              target: {
                ...state.active.target,
                previewDataUrl: "data:image/png;base64,iVBORw0KGgo=",
              },
            }
          : null,
      }));
    });
    const source = { postMessage: mock((_message: unknown, _origin: string) => {}) };
    Object.defineProperty(frame(), "contentWindow", { configurable: true, value: source });
    const disposed = { channel: ARTIFACT_FRAME_CHANNEL, v: 1, type: "shell-disposed" };
    // Malformed, from another window, or from another origin: ignored.
    post(source, { ...disposed, reason: "bored" });
    post(window, { ...disposed, reason: "blocked-navigation" });
    post(source, { ...disposed, reason: "blocked-navigation" }, "http://evil.example");
    expect(useArtifactLiveHostStore.getState().active?.phase).toBe("loading");
    post(source, { ...disposed, reason: "blocked-navigation" });
    await waitFor(() =>
      expect(useArtifactLiveHostStore.getState().active?.phase).toBe("navigation-blocked"),
    );
    expect(document.querySelector("iframe[data-artifact-live-frame]") === null).toBe(true);
    expect(document.querySelector('img[alt="Saved preview of Calculator a"]')).not.toBeNull();
    expect(buttonWithText("Reset (new interaction session)")).toBeTruthy();
  });

  test("without a usable shell URL nothing is framed and the view fails closed", async () => {
    const cases: Array<Record<string, unknown>> = [
      { shellUrl: undefined },
      // On another origin than the document.
      { shellUrl: "http://localhost:9999/shell/a" },
      { shellUrl: "javascript:alert(1)" },
      // Never the application's own origin (the shell iframe keeps its origin).
      {
        contentUrl: `${window.location.origin}/a/x`,
        shellUrl: `${window.location.origin}/s/x`,
      },
    ];
    for (const overrides of cases) {
      cleanup();
      useArtifactLiveHostStore.getState().resetForTests();
      invokeMock.mockImplementation((command: string, args: Record<string, unknown>) => {
        if (command === TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession)
          return Promise.resolve({ ...liveSessionFor(args), ...overrides });
        return Promise.resolve(undefined);
      });
      render(<ArtifactLiveHost />);
      act(() => {
        useArtifactLiveHostStore.getState().request(owner(), target("a"));
      });
      await waitFor(() => expect(useArtifactLiveHostStore.getState().active?.phase).toBe("error"));
      expect(useArtifactLiveHostStore.getState().active?.message).toContain("viewer shell");
      expect(document.querySelector("iframe") === null).toBe(true);
    }
  });

  test("Stop ends only this view and releases its live capability", async () => {
    await startA();
    fireEvent.click(button("Stop interactive view"));
    expect(useArtifactLiveHostStore.getState().active).toBeNull();
    expect(document.querySelector("[data-artifact-live-host]") === null).toBe(true);
    expect(calls(TRANSCRIPT_ARTIFACT_COMMANDS.closeLiveSession)).toEqual([
      { generation: "live-gen-1" },
    ]);
  });

  test("a live session that arrives after Stop is released, never attached", async () => {
    let resolveOpen: (value: unknown) => void = () => {};
    invokeMock.mockImplementation((command: string, args: Record<string, unknown>) => {
      if (command === TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession) {
        return new Promise((resolve) => {
          resolveOpen = () => resolve(liveSessionFor(args));
        });
      }
      return Promise.resolve(undefined);
    });
    render(<ArtifactLiveHost />);
    act(() => {
      useArtifactLiveHostStore.getState().request(owner(), target("a"));
    });
    act(() => useArtifactLiveHostStore.getState().stop());
    await act(async () => resolveOpen(undefined));
    expect(useArtifactLiveHostStore.getState().active).toBeNull();
    await waitFor(() =>
      expect(calls(TRANSCRIPT_ARTIFACT_COMMANDS.closeLiveSession)).toEqual([
        { generation: "live-gen-1" },
      ]),
    );
  });
});

describe("ArtifactLiveHost (desktop host)", () => {
  test("uses the main-process host instead of an iframe and relays presentation events", async () => {
    const listeners = new Set<(event: ArtifactHostEvent) => void>();
    const api: ArtifactHostApi = {
      open: mock(async () => ({ ok: true as const })),
      setBounds: mock(async () => {}),
      setVisible: mock(async () => {}),
      postTheme: mock(async () => {}),
      close: mock(async () => {}),
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    (window as { orkestrator?: unknown }).orkestrator = { artifactHost: api };
    render(<ArtifactLiveHost />);
    act(() => {
      useArtifactLiveHostStore.getState().request(owner(), target("a"));
    });
    await waitFor(() => expect(api.open).toHaveBeenCalled());
    expect(document.querySelector("iframe") === null).toBe(true);
    const hostId = useArtifactLiveHostStore.getState().active!.hostId;
    const opened = (api.open as ReturnType<typeof mock>).mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(opened).toMatchObject({
      hostId,
      contentUrl: "http://127.0.0.1:9999/artifact/a?cap=1",
      generation: "live-gen-1",
      readinessNonce: "nonce-12345678",
    });
    act(() => listeners.forEach((listener) => listener({ hostId, type: "ready" })));
    await waitFor(() => expect(api.postTheme).toHaveBeenCalled());
    const theme = (api.postTheme as ReturnType<typeof mock>).mock.calls[0]![1] as Record<
      string,
      unknown
    >;
    expect(theme).toMatchObject({
      type: "theme",
      generation: "live-gen-1",
      artifactId: "art_aabcdefgh",
    });
    // Events for another host id are ignored.
    act(() =>
      listeners.forEach((listener) => listener({ hostId: "other", type: "crashed", reason: "x" })),
    );
    expect(useArtifactLiveHostStore.getState().active?.phase).toBe("ready");
    act(() =>
      listeners.forEach((listener) =>
        listener({
          hostId,
          type: "result-candidate",
          candidateId: "native-answer",
          value: { value: 12 },
        }),
      ),
    );
    expect(latestArtifactResultCandidate("art_aabcdefgh", 1)?.candidateId).toBe("native-answer");
    act(() => listeners.forEach((listener) => listener({ hostId, type: "unresponsive" })));
    await waitFor(() =>
      expect(useArtifactLiveHostStore.getState().active?.phase).toBe("unresponsive"),
    );
    expect(latestArtifactResultCandidate("art_aabcdefgh", 1)).toBeNull();
    await waitFor(() =>
      expect(calls(TRANSCRIPT_ARTIFACT_COMMANDS.closeLiveSession)).toContainEqual({
        generation: "live-gen-1",
      }),
    );
    await waitFor(() => expect(api.close).toHaveBeenCalledWith(hostId));
    expect(buttonWithText("Reset (new interaction session)")).toBeTruthy();
  });
});

describe("ArtifactLiveHost (desktop host) overlays", () => {
  const rect = (left: number, top: number, width: number, height: number) => () =>
    ({
      x: left,
      y: top,
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      toJSON: () => ({}),
    }) as DOMRect;

  test("hides the view for a modal anywhere, and for a listbox only over its frame area", async () => {
    const api: ArtifactHostApi = {
      open: mock(async () => ({ ok: true as const })),
      setBounds: mock(async () => {}),
      setVisible: mock(async () => {}),
      postTheme: mock(async () => {}),
      close: mock(async () => {}),
      onEvent: () => () => undefined,
    };
    (window as { orkestrator?: unknown }).orkestrator = { artifactHost: api };
    render(<ArtifactLiveHost />);
    act(() => {
      useArtifactLiveHostStore.getState().request(owner(), target("a"));
    });
    await waitFor(() => expect(api.open).toHaveBeenCalled());
    const hostId = useArtifactLiveHostStore.getState().active!.hostId;
    const area = document.querySelector<HTMLElement>('[data-artifact-live-frame-area="true"]')!;
    area.getBoundingClientRect = rect(700, 140, 800, 900);
    const setVisible = api.setVisible as ReturnType<typeof mock>;
    const lastVisible = () => setVisible.mock.calls.at(-1)?.[1];
    // In the panel the view is shown whenever nothing blocks it.
    act(() => useArtifactLiveHostStore.getState().setPlacement("panel"));
    await waitFor(() => expect(setVisible).toHaveBeenLastCalledWith(hostId, true));

    const listbox = document.createElement("div");
    listbox.setAttribute("role", "listbox");
    listbox.getBoundingClientRect = rect(320, 860, 340, 160);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.getBoundingClientRect = rect(100, 300, 400, 300);
    try {
      // A listbox beside the frame area leaves the view showing.
      const callsBefore = setVisible.mock.calls.length;
      document.body.append(listbox);
      fireEvent.transitionRun(listbox);
      await act(async () => undefined);
      expect(setVisible.mock.calls.length).toBe(callsBefore);
      expect(lastVisible()).toBe(true);

      // Over it, it hides the view.
      listbox.getBoundingClientRect = rect(900, 860, 340, 160);
      fireEvent.transitionEnd(listbox);
      await waitFor(() => expect(setVisible).toHaveBeenLastCalledWith(hostId, false));
      listbox.remove();
      await waitFor(() => expect(setVisible).toHaveBeenLastCalledWith(hostId, true));

      // A modal dialog hides it even though its content box misses the area.
      document.body.append(dialog);
      await waitFor(() => expect(setVisible).toHaveBeenLastCalledWith(hostId, false));
    } finally {
      listbox.remove();
      dialog.remove();
    }
  });
});

describe("ArtifactLiveHost scope invalidation", () => {
  const environment = (id: string) => ({ id, projectId: "p1", order: 0 }) as unknown as Environment;

  afterEach(() => {
    act(() => {
      appCommandStore(environmentStore).setState({
        environments: [],
        deletingEnvironments: new Set(),
      });
      appCommandStore(uiStore).setState({
        selectedEnvironmentId: null,
        selectedEnvironmentIds: [],
      });
    });
  });

  test("deleting the conversation's environment disposes the live view with a reason", async () => {
    act(() => {
      appCommandStore(environmentStore).setState({
        environments: [environment("env-1"), environment("env-2")],
      });
      appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });
    });
    await startA();
    act(() => appCommandStore(environmentStore).getState().removeEnvironment("env-1"));
    expect(useArtifactLiveHostStore.getState().active).toBeNull();
    expect(useArtifactLiveHostStore.getState().ended).toEqual({
      nodeId: owner().nodeId,
      occurrenceKey: "occurrence-a",
      environmentId: "env-1",
      reason: LIVE_HOST_INVALIDATION_REASONS.environmentDeleted,
    });
    expect(document.querySelector("[data-artifact-live-host]") === null).toBe(true);
    await waitFor(() =>
      expect(calls(TRANSCRIPT_ARTIFACT_COMMANDS.closeLiveSession)).toEqual([
        { generation: "live-gen-1" },
      ]),
    );
  });

  test("switching the active environment disposes it; unrelated changes do not", async () => {
    act(() => {
      appCommandStore(environmentStore).setState({
        environments: [environment("env-1"), environment("env-2")],
      });
      appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });
    });
    await startA();
    // An unrelated environment update keeps the view.
    act(() =>
      appCommandStore(environmentStore).getState().updateEnvironment("env-2", { name: "renamed" }),
    );
    expect(useArtifactLiveHostStore.getState().active).not.toBeNull();
    act(() => appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-2" }));
    expect(useArtifactLiveHostStore.getState().active).toBeNull();
    expect(useArtifactLiveHostStore.getState().ended?.reason).toBe(
      LIVE_HOST_INVALIDATION_REASONS.environmentChanged,
    );
    // Running again clears the recorded reason.
    act(() => {
      useArtifactLiveHostStore.getState().request(owner(), target("a"));
    });
    expect(useArtifactLiveHostStore.getState().ended).toBeNull();
  });

  test("a backend change disposes the view with a reason", async () => {
    await startA();
    invokeMock.mockImplementation((command: string, args: Record<string, unknown>) => {
      if (command === TRANSCRIPT_ARTIFACT_COMMANDS.capabilities) {
        return Promise.resolve({
          backendId: "backend-2",
          liveInteractive: true,
          rolloutFlags: { liveInteractive: true },
        });
      }
      if (command === TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession)
        return Promise.resolve(liveSessionFor(args));
      return Promise.resolve(undefined);
    });
    cleanup();
    resetTranscriptArtifactCapabilities();
    render(<ArtifactLiveHost />);
    await waitFor(() =>
      expect(useArtifactLiveHostStore.getState().ended?.reason).toBe(
        LIVE_HOST_INVALIDATION_REASONS.backendChanged,
      ),
    );
    expect(useArtifactLiveHostStore.getState().active).toBeNull();
  });

  test("liveHostScopeInvalidation is pure and conservative", () => {
    const snapshot = (
      overrides: Partial<Parameters<typeof liveHostScopeInvalidation>[1]> = {},
    ) => ({
      environmentIds: new Set(["env-1", "env-2"]),
      deletingIds: new Set<string>(),
      selectedEnvironmentId: "env-1",
      selectedEnvironmentIds: [] as string[],
      ...overrides,
    });
    expect(liveHostScopeInvalidation("env-1", snapshot(), snapshot())).toBeNull();
    expect(
      liveHostScopeInvalidation("env-1", snapshot(), snapshot({ deletingIds: new Set(["env-1"]) })),
    ).toBe(LIVE_HOST_INVALIDATION_REASONS.environmentDeleted);
    // A list that never contained the environment (still loading) is not a deletion.
    expect(
      liveHostScopeInvalidation(
        "env-1",
        snapshot({ environmentIds: new Set() }),
        snapshot({ environmentIds: new Set() }),
      ),
    ).toBeNull();
    // Deselecting (null) or multi-selecting with the environment kept is not a switch.
    expect(
      liveHostScopeInvalidation("env-1", snapshot(), snapshot({ selectedEnvironmentId: null })),
    ).toBeNull();
    expect(
      liveHostScopeInvalidation(
        "env-1",
        snapshot(),
        snapshot({ selectedEnvironmentId: "env-2", selectedEnvironmentIds: ["env-1", "env-2"] }),
      ),
    ).toBeNull();
  });
});

test.each(["logout", "credentials", "conversation"])(
  "%s clears active and pending views even with no mounted host",
  async (reason) => {
    const { clearProtectedRichContent, clearRichConversationContent } =
      await import("@/lib/chat/rich-content-reset");
    const store = useArtifactLiveHostStore.getState();
    store.request(owner(), target("a", { previewDataUrl: "data:image/png;base64,old" }));
    await waitFor(() => expect(useArtifactLiveHostStore.getState().active?.session).not.toBeNull());
    store.request(owner(), target("b", { previewDataUrl: "data:image/png;base64,also-old" }));
    if (reason === "conversation") clearRichConversationContent(target("a").scope);
    else clearProtectedRichContent(reason);
    expect(useArtifactLiveHostStore.getState().active).toBeNull();
    expect(useArtifactLiveHostStore.getState().pendingSwitch).toBeNull();
    expect(calls(TRANSCRIPT_ARTIFACT_COMMANDS.closeLiveSession)).toHaveLength(1);
  },
);

test("a session opened after credentials reset is released without being attached", async () => {
  const { clearProtectedRichContent } = await import("@/lib/chat/rich-content-reset");
  let finish!: (value: unknown) => void;
  invokeMock.mockImplementation((command: string) =>
    command === TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(),
  );
  useArtifactLiveHostStore
    .getState()
    .request(owner(), target("a", { previewDataUrl: "data:image/png;base64,old" }));
  clearProtectedRichContent("credentials");
  await act(async () => {
    finish(liveSessionFor({ publicationId: target("a").publicationId }));
    await Promise.resolve();
  });
  expect(useArtifactLiveHostStore.getState().active).toBeNull();
  expect(calls(TRANSCRIPT_ARTIFACT_COMMANDS.closeLiveSession)).toHaveLength(1);
});
