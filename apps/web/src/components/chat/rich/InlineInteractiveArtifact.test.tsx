import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import {
  ARTIFACT_FRAME_CHANNEL,
  ARTIFACT_LIVENESS_INTERVAL_MS,
  ARTIFACT_LIVENESS_MISSES,
  ARTIFACT_NETWORK_BLOCK,
  ARTIFACT_SHELL_ALIVE,
  ARTIFACT_SHELL_WATCHING,
} from "@orkestrator/protocol/artifact-frame-channel";
import {
  FRAME_CHANNEL_POLICY,
  FRONTEND_RENDER_POLICY,
} from "@orkestrator/protocol/rich-content-policy";
import { TRANSCRIPT_ARTIFACT_COMMANDS } from "@orkestrator/protocol/transcript-artifact-commands";
import type { TranscriptArtifactRef } from "@orkestrator/protocol/transcript-artifacts";
import { invoke } from "@/lib/native/backend";
import {
  artifactConversationStatus,
  noteArtifactConversationContent,
  resetArtifactConversationRevocations,
  revokeArtifactConversation,
} from "@/lib/chat/artifact-requests";
import {
  resetArtifactNetworkBlock,
  useArtifactNetworkBlock,
} from "@/lib/chat/artifact-network-block";
import {
  resetTranscriptArtifactCapabilities,
  useTranscriptArtifactCapabilities,
} from "@/hooks/useTranscriptArtifactCapabilities";
import { RichRowVisibilityContext, type RichRowVisibility } from "@/lib/chat/rich-render-priority";
import { HOST_DETACHING_EVENT } from "@/lib/stable-host";
import {
  interactiveFrameSlotStats,
  nextInteractiveFrameRequest,
  resetInteractiveFrameSlots,
} from "@/stores/interactiveFrameSlots";
import { useRichContentViewStore } from "@/stores/richContentViewStore";
import { InlineInteractiveArtifact } from "./InlineInteractiveArtifact";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const CONTENT_ORIGIN = "http://127.0.0.1:9999";
const NONCE = "nonce-12345678";
const LIMIT = FRONTEND_RENDER_POLICY.inlineInteractiveFramesPerWindow;
const SCOPE = {
  backendId: "backend-1",
  environmentId: "env-1",
  logicalSessionKey: "session-1",
  generation: "g1",
};

const refOf = (id: string): TranscriptArtifactRef => ({
  schemaVersion: 1,
  artifactId: `art_${id}abcdefgh`,
  revision: 1,
  publicationId: `pub_${id}abcdefgh`,
  kind: "html-interactive",
  title: `Explorer ${id}`,
  summary: "",
  provenance: { backendId: "backend-1", origin: "agent" },
});

const READY = { type: "ready", protocolVersion: 1, nonce: NONCE };

let sessions = 0;
let open: (publicationId: string) => unknown;
let ledger: () => unknown;
/** Where the backend says it serves pages. */
let servedFrom: string;

function sessionFor(publicationId: string, origin = CONTENT_ORIGIN) {
  sessions += 1;
  const id = publicationId.slice(4);
  return {
    contentUrl: `${origin}/artifact/${id}?cap=${sessions}`,
    shellUrl: `${origin}/shell/${id}?cap=${sessions}`,
    expiresAt: "2026-10-20T11:00:00.000Z",
    preparedSha256: "e".repeat(64),
    artifactId: `art_${id}`,
    revision: 1,
    generation: `live-gen-${sessions}`,
    readinessNonce: NONCE,
  };
}

function closed(): unknown[] {
  return invokeMock.mock.calls
    .filter((call) => call[0] === TRANSCRIPT_ARTIFACT_COMMANDS.closeLiveSession)
    .map((call) => (call[1] as { generation: string }).generation);
}

/** A transcript row whose visibility the test controls. */
function row(initial = true) {
  let visible = initial;
  const listeners = new Set<() => void>();
  const value: RichRowVisibility = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    visible: () => visible,
  };
  return {
    value,
    show(next: boolean) {
      visible = next;
      act(() => {
        for (const listener of Array.from(listeners)) listener();
      });
    },
  };
}

const onExpand = mock(() => {});

function Row({ id, visibility = row().value }: { id: string; visibility?: RichRowVisibility }) {
  // As its owner (HtmlArtifactBody) does: the address and the last answer come from outside.
  const contentOrigin = useTranscriptArtifactCapabilities()?.contentOrigin ?? CONTENT_ORIGIN;
  const networkBlock = useArtifactNetworkBlock(contentOrigin);
  const [accepted, setAccepted] = useState({ origin: "", at: 0 });
  const [confirmed, setConfirmed] = useState(false);
  return (
    <RichRowVisibilityContext.Provider value={visibility}>
      <div data-testid={`row-${id}`}>
        <InlineInteractiveArtifact
          artifactRef={refOf(id)}
          scope={SCOPE}
          occurrenceKey={`occurrence-${id}`}
          preview={<p>Preview {id}</p>}
          captureHeight={300}
          contentOrigin={contentOrigin}
          networkBlock={networkBlock}
          acceptedAt={accepted.origin === contentOrigin ? accepted.at : 0}
          onAccept={() => setAccepted({ origin: contentOrigin, at: nextInteractiveFrameRequest() })}
          confirmed={confirmed}
          onConfirmed={setConfirmed}
          onExpand={onExpand}
        />
      </div>
    </RichRowVisibilityContext.Provider>
  );
}

const state = (id: string) =>
  screen
    .getByTestId(`row-${id}`)
    .querySelector("[data-artifact-interactive-state]")
    ?.getAttribute("data-artifact-interactive-state");
const frameOf = (id: string) =>
  screen.getByTestId(`row-${id}`).querySelector<HTMLIFrameElement>("iframe");

const probes = () => Array.from(document.querySelectorAll<HTMLIFrameElement>("body > iframe"));

/** The oldest probe still loading answers, as the browser would for its origin. */
async function answerProbe(enforced: boolean): Promise<string> {
  await waitFor(() => expect(probes().length).toBeGreaterThan(0));
  const probe = probes()[0]!;
  Object.defineProperty(probe, "contentWindow", { configurable: true, value: {} });
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: probe.contentWindow,
        origin: "null",
        data: { channel: ARTIFACT_FRAME_CHANNEL, v: 1, type: ARTIFACT_NETWORK_BLOCK, enforced },
      }),
    );
  });
  return new URL(probe.src).origin;
}

async function mountedFrame(id: string): Promise<HTMLIFrameElement> {
  await waitFor(() => expect(frameOf(id)).not.toBeNull());
  const frame = frameOf(id)!;
  // happy-dom loads no cross-origin frame; stand in for the shell's window.
  Object.defineProperty(frame, "contentWindow", {
    configurable: true,
    value: { postMessage: () => {} },
  });
  return frame;
}

/** What the viewer shell relays from the document it frames. */
function say(id: string, frame: HTMLIFrameElement, body: Record<string, unknown>) {
  const generation = frame.getAttribute("data-artifact-live-frame");
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        origin: CONTENT_ORIGIN,
        data: {
          channel: ARTIFACT_FRAME_CHANNEL,
          v: 1,
          // Only messages after the handshake name the artifact they come from.
          ...(body.type === "ready"
            ? {}
            : { artifactId: refOf(id).artifactId, revision: 1, generation }),
          ...body,
        },
      }),
    );
  });
}

beforeEach(() => {
  sessions = 0;
  open = (publicationId) => sessionFor(publicationId);
  servedFrom = CONTENT_ORIGIN;
  resetTranscriptArtifactCapabilities();
  resetArtifactNetworkBlock({ [CONTENT_ORIGIN]: "enforced" });
  ledger = () => ({ publications: [], nextSequence: null });
  onExpand.mockClear();
  resetInteractiveFrameSlots();
  resetArtifactConversationRevocations();
  useRichContentViewStore.getState().reset();
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (command: string, args: { publicationId: string }) =>
    command === TRANSCRIPT_ARTIFACT_COMMANDS.openLiveSession
      ? open(args.publicationId)
      : command === TRANSCRIPT_ARTIFACT_COMMANDS.listPublications
        ? ledger()
        : command === TRANSCRIPT_ARTIFACT_COMMANDS.capabilities
          ? { backendId: "backend-1", contentOrigin: servedFrom, rolloutFlags: {} }
          : undefined,
  );
});

afterEach(() => {
  cleanup();
  resetArtifactConversationRevocations();
  resetArtifactNetworkBlock();
});

describe("InlineInteractiveArtifact", () => {
  test("shows the saved preview until the page is ready, then grows to its height", async () => {
    render(<Row id="a" />);
    const frame = await mountedFrame("a");
    expect(state("a")).toBe("starting");
    expect(screen.getByText("Preview a")).toBeTruthy();
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
    say("a", frame, READY);
    expect(state("a")).toBe("running");
    expect(screen.queryByText("Preview a") === null).toBe(true);
    say("a", frame, { type: "size", height: 512 });
    expect(frame.parentElement!.style.height).toBe("512px");
    // The frame that became ready is the one still mounted: nothing reloaded.
    expect(frameOf("a")).toBe(frame);
  });

  test("a development double mount still ends in one running page", async () => {
    render(
      <StrictMode>
        <Row id="a" />
      </StrictMode>,
    );
    const frame = await mountedFrame("a");
    say("a", frame, READY);
    expect(state("a")).toBe("running");
    // The first mount's session was closed; only the shown one stays open.
    expect(closed()).toHaveLength(sessions - 1);
    expect(closed()).not.toContain(frame.getAttribute("data-artifact-live-frame"));
  });

  test("a page taller than the inline limit says so and offers full screen", async () => {
    render(<Row id="a" />);
    const frame = await mountedFrame("a");
    say("a", frame, READY);
    say("a", frame, { type: "size", height: FRAME_CHANNEL_POLICY.maxInlineHeight + 400 });
    fireEvent.click(await screen.findByRole("button", { name: "Full screen" }));
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(frame.parentElement!.style.height).toBe(`${FRAME_CHANNEL_POLICY.maxInlineHeight}px`);
  });

  test("without the network block, the page starts only when the reader runs it, and says why", async () => {
    resetArtifactNetworkBlock({ [CONTENT_ORIGIN]: "not-enforced" });
    render(<Row id="a" />);
    expect(state("a")).toBe("needs-click");
    expect(screen.getByText("Preview a")).toBeTruthy();
    expect(screen.getByText(/This page can use the network if you run it/)).toBeTruthy();
    // A page that may run asks for its session in the effects of its first render.
    await act(async () => undefined);
    expect(sessions).toBe(0);
    expect(interactiveFrameSlotStats().granted).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Run page" }));
    const frame = await mountedFrame("a");
    say("a", frame, READY);
    expect(state("a")).toBe("running");
    expect(screen.queryByText(/can use the network/) === null).toBe(true);
  });

  test("while the browser is being asked, nothing starts; once it enforces the block, the page does", async () => {
    resetArtifactNetworkBlock();
    render(<Row id="a" />);
    expect(state("a")).toBe("checking");
    expect(screen.queryByRole("button", { name: "Run page" }) === null).toBe(true);
    // A page that may run asks for its session in the effects of its first render.
    await act(async () => undefined);
    expect(sessions).toBe(0);
    await answerProbe(true);
    // Once for the row, and once more for the session it then opened.
    await waitFor(() => expect(sessions).toBe(1));
    expect(frameOf("a") === null).toBe(true);
    await answerProbe(true);
    await mountedFrame("a");
    expect(probes()).toEqual([]);
  });

  /** Every later question is put to the browser; what was answered before stands. */
  async function onceRunning(id: string) {
    resetArtifactNetworkBlock();
    const view = render(<Row id={id} />);
    await answerProbe(true);
    await answerProbe(true);
    say(id, await mountedFrame(id), READY);
    return view;
  }

  test("an earlier answer does not start a page from a backend replaced at the same address", async () => {
    const view = await onceRunning("a");
    // The new backend sends no such header (or a proxy now drops it): same origin, new session.
    view.rerender(<Row key="again" id="a" />);
    await waitFor(() => expect(sessions).toBe(2));
    expect(state("a")).toBe("starting");
    expect(frameOf("a") === null).toBe(true);
    expect(await answerProbe(false)).toBe(CONTENT_ORIGIN);
    await waitFor(() => expect(state("a")).toBe("needs-click"));
    expect(frameOf("a") === null).toBe(true);
    expect(closed()).toEqual(["live-gen-1", "live-gen-2"]);
    fireEvent.click(screen.getByRole("button", { name: "Run page" }));
    await mountedFrame("a");
  });

  test("another page's later answer does not stop one that is running", async () => {
    resetArtifactNetworkBlock();
    const view = render([<Row key="a" id="a" />]);
    await answerProbe(true);
    await answerProbe(true);
    const frame = await mountedFrame("a");
    say("a", frame, READY);
    view.rerender([<Row key="a" id="a" />, <Row key="b" id="b" />]);
    await answerProbe(false);
    await waitFor(() => expect(state("b")).toBe("needs-click"));
    expect(state("a")).toBe("running");
    expect(frameOf("a")).toBe(frame);
    // Once it ends, it starts again only by the latest answer.
    fireEvent.load(frame);
    fireEvent.load(frame);
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(state("a")).toBe("needs-click");
  });

  describe("a backend that now serves pages from another address", () => {
    const MOVED_TO = "http://127.0.0.1:7777";
    beforeEach(() => {
      open = (publicationId) => sessionFor(publicationId, MOVED_TO);
      servedFrom = CONTENT_ORIGIN;
    });
    const restarted = async () => {
      render(<Row id="a" />);
      // The row read the old address before the restart.
      await waitFor(() => expect(sessions).toBe(1));
      servedFrom = MOVED_TO;
    };

    test("its page is checked there, starts, and the window learns the address", async () => {
      await restarted();
      expect(frameOf("a") === null).toBe(true);
      expect(await answerProbe(true)).toBe(MOVED_TO);
      const frame = await mountedFrame("a");
      expect(new URL(frame.src).origin).toBe(MOVED_TO);
      // Learning the address does not restart the page.
      await act(async () => undefined);
      expect(frameOf("a")).toBe(frame);
      expect(sessions).toBe(1);
      expect(probes()).toEqual([]);
    });

    test("without the block there it asks the reader, and their choice is for that address", async () => {
      await restarted();
      await answerProbe(false);
      await waitFor(() => expect(state("a")).toBe("needs-click"));
      expect(frameOf("a") === null).toBe(true);
      expect(closed()).toEqual(["live-gen-1"]);
      fireEvent.click(screen.getByRole("button", { name: "Run page" }));
      expect(new URL((await mountedFrame("a")).src).origin).toBe(MOVED_TO);
      expect(probes()).toEqual([]);
    });

    test("a choice made for the old address does not cover the new one", async () => {
      resetArtifactNetworkBlock({ [CONTENT_ORIGIN]: "not-enforced" });
      render(<Row id="a" />);
      await act(async () => undefined);
      servedFrom = MOVED_TO;
      fireEvent.click(screen.getByRole("button", { name: "Run page" }));
      await waitFor(() => expect(sessions).toBe(1));
      expect(await answerProbe(false)).toBe(MOVED_TO);
      await waitFor(() => expect(state("a")).toBe("needs-click"));
      expect(frameOf("a") === null).toBe(true);
    });

    test("while the address cannot be confirmed, the row fails and can be retried", async () => {
      render(<Row id="a" />);
      await waitFor(() => expect(sessions).toBe(1));
      await answerProbe(false);
      await waitFor(() => expect(state("a")).toBe("failed"));
      expect(screen.getByText(/The page moved while it was starting\./)).toBeTruthy();
      expect(frameOf("a") === null).toBe(true);
    });
  });

  describe("a page that stops responding", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => {
      jest.useRealTimers();
      Reflect.deleteProperty(document, "hidden");
    });
    const pass = (intervals: number) =>
      act(() => {
        jest.advanceTimersByTime(intervals * ARTIFACT_LIVENESS_INTERVAL_MS);
      });
    /** The shell's own messages name no artifact. */
    const alive = (frame: HTMLIFrameElement, type = ARTIFACT_SHELL_ALIVE as string) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: frame.contentWindow,
            origin: CONTENT_ORIGIN,
            data: { channel: ARTIFACT_FRAME_CHANNEL, v: 1, type },
          }),
        );
      });
    async function started(id: string): Promise<HTMLIFrameElement> {
      for (let turn = 0; turn < 20 && !frameOf(id); turn += 1) await act(async () => {});
      const frame = await mountedFrame(id);
      say(id, frame, READY);
      return frame;
    }

    test("shows the saved preview with Retry, and so does every other page that went with it", async () => {
      render(
        <>
          <Row id="a" />
          <Row id="b" />
          <Row id="c" />
        </>,
      );
      const [a, b, c] = [await started("a"), await started("b"), await started("c")];
      for (const frame of [a, b, c]) alive(frame);
      // The browser ended the process of a and b; c ran elsewhere and still answers.
      for (let interval = 0; interval <= ARTIFACT_LIVENESS_MISSES; interval += 1) {
        expect(["a", "b", "c"].map(state)).toEqual(["running", "running", "running"]);
        pass(1);
        alive(c);
      }
      expect(["a", "b", "c"].map(state)).toEqual(["failed", "failed", "running"]);
      expect(
        screen.getAllByText(/The page stopped responding\. Showing the saved preview\./),
      ).toHaveLength(2);
      expect(screen.getByText("Preview a")).toBeTruthy();
      expect(frameOf("a") === null).toBe(true);
      expect(closed()).toHaveLength(2);
      fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]!);
      await started("a");
      expect(state("a")).toBe("running");
    });

    test("a page that hangs before its first answer is noticed, once its shell said it would ping", async () => {
      render(
        <>
          <Row id="a" />
          <Row id="b" />
        </>,
      );
      for (let turn = 0; turn < 20 && !(frameOf("a") && frameOf("b")); turn += 1)
        await act(async () => {});
      const frames = [await mountedFrame("a"), await mountedFrame("b")] as const;
      alive(frames[0], ARTIFACT_SHELL_WATCHING);
      // Until `ready` a slow page is only slow: the readiness limit covers it.
      pass(2);
      say("a", frames[0], READY);
      // b's shell comes from a backend that predates liveness and says nothing.
      say("b", frames[1], READY);
      pass(ARTIFACT_LIVENESS_MISSES);
      expect(["a", "b"].map(state)).toEqual(["running", "running"]);
      pass(1);
      expect(["a", "b"].map(state)).toEqual(["failed", "running"]);
      expect(screen.getByText(/The page stopped responding\./)).toBeTruthy();
      pass(100);
      expect(state("b")).toBe("running");
    });

    test("an answer in time, a hidden window and a shell that never pings are not a stopped page", async () => {
      render(
        <>
          <Row id="a" />
          <Row id="b" />
        </>,
      );
      const a = await started("a");
      // b's shell comes from a backend that predates liveness.
      await started("b");
      alive(a);
      for (let round = 0; round < 3; round += 1) {
        pass(ARTIFACT_LIVENESS_MISSES);
        alive(a);
      }
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      pass(100);
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      pass(ARTIFACT_LIVENESS_MISSES);
      expect(["a", "b"].map(state)).toEqual(["running", "running"]);
      pass(1);
      expect(["a", "b"].map(state)).toEqual(["failed", "running"]);
    });
  });

  test("nothing starts before its row has been on screen", async () => {
    const visibility = row(false);
    render(<Row id="a" visibility={visibility.value} />);
    expect(state("a")).toBe("waiting");
    expect(sessions).toBe(0);
    visibility.show(true);
    await mountedFrame("a");
    // Scrolled just out of view, a running page keeps running while nobody needs its slot.
    visibility.show(false);
    expect(frameOf("a")).not.toBeNull();
    expect(closed()).toEqual([]);
  });

  test("only a few pages run at once; the reader can start another", async () => {
    const ids = Array.from({ length: LIMIT + 1 }, (_, index) => String.fromCharCode(97 + index));
    const last = ids[LIMIT]!;
    const rows = ids.map(() => row());
    render(
      <>
        {ids.map((id, index) => (
          <Row key={id} id={id} visibility={rows[index]!.value} />
        ))}
      </>,
    );
    await mountedFrame("a");
    expect(interactiveFrameSlotStats().granted).toBe(LIMIT);
    expect(state(last)).toBe("deferred");
    expect(screen.getByText(`Preview ${last}`)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Run this one" }));
    await mountedFrame(last);
    expect(interactiveFrameSlotStats().granted).toBe(LIMIT);
    expect(ids.filter((id) => state(id) === "deferred")).toHaveLength(1);
    expect(closed()).toHaveLength(1);
  });

  test("the latest 'Run this one' wins, however many rows asked before it", async () => {
    const ids = Array.from({ length: LIMIT + 1 }, (_, index) => String.fromCharCode(97 + index));
    render(
      <>
        {ids.map((id) => (
          <Row key={id} id={id} />
        ))}
      </>,
    );
    await mountedFrame("a");
    // Past the first round every running row was asked for by name too.
    for (let press = 0; press < 2 * (LIMIT + 1); press++) {
      const id = ids.find((candidate) => state(candidate) === "deferred")!;
      fireEvent.click(screen.getByRole("button", { name: "Run this one" }));
      expect(state(id)).toBe("starting");
      expect(interactiveFrameSlotStats().granted).toBe(LIMIT);
      expect(ids.filter((other) => state(other) === "deferred")).toHaveLength(1);
    }
  });

  test("a page that cannot start keeps the saved preview, frees its slot and can be retried", async () => {
    open = () => {
      throw Object.assign(new Error("The viewer is not available."), { code: "unavailable" });
    };
    render(<Row id="a" />);
    await waitFor(() => expect(state("a")).toBe("failed"));
    expect(screen.getByText(/The viewer is not available\./)).toBeTruthy();
    expect(screen.getByText("Preview a")).toBeTruthy();
    expect(interactiveFrameSlotStats().claims).toBe(0);
    open = (publicationId) => sessionFor(publicationId);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await mountedFrame("a");
    expect(state("a")).toBe("starting");
  });

  test("a page that navigates its frame is stopped and its session closed", async () => {
    render(<Row id="a" />);
    const frame = await mountedFrame("a");
    say("a", frame, READY);
    fireEvent.load(frame);
    fireEvent.load(frame);
    await waitFor(() => expect(state("a")).toBe("failed"));
    expect(screen.getByText(/tried to navigate or reload and was stopped/)).toBeTruthy();
    expect(closed()).toEqual(["live-gen-1"]);
  });

  test("a layout move that reloads the frame starts a new session, not a failure", async () => {
    render(<Row id="a" />);
    const frame = await mountedFrame("a");
    say("a", frame, READY);
    act(() => {
      frame.dispatchEvent(new Event(HOST_DETACHING_EVENT));
    });
    await waitFor(() => expect(sessions).toBe(2));
    await waitFor(() => expect(closed()).toEqual(["live-gen-1"]));
    const fresh = await mountedFrame("a");
    expect(fresh).not.toBe(frame);
    expect(state("a")).toBe("starting");
  });

  test("a session that opens after its row has gone is closed, not leaked", async () => {
    const opening = Promise.withResolvers<unknown>();
    open = () => opening.promise;
    const view = render(<Row id="a" />);
    view.unmount();
    await act(async () => opening.resolve(sessionFor("pub_aabcdefgh")));
    expect(closed()).toEqual(["live-gen-1"]);
    expect(interactiveFrameSlotStats().claims).toBe(0);
  });

  test("the owning conversation losing access removes the page and its preview", () => {
    revokeArtifactConversation(SCOPE, "permission");
    render(<Row id="a" />);
    expect(state("a")).toBe("revoked");
    expect(screen.queryByText("Preview a") === null).toBe(true);
    expect(sessions).toBe(0);
  });

  const refusal = (code: string) => () => {
    throw new Error(JSON.stringify({ code, message: "You cannot open this." }));
  };

  test.each(["forbidden", "not_found"])(
    "access lost after the preview was cached (%s) removes the preview once confirmed",
    async (code) => {
      noteArtifactConversationContent(SCOPE, "read");
      open = refusal(code);
      const answer = Promise.withResolvers<void>();
      ledger = () => answer.promise.then(refusal(code));
      render(<Row id="a" />);
      expect(screen.getByText("Preview a")).toBeTruthy();
      await act(async () => answer.resolve());
      await waitFor(() => expect(state("a")).toBe("revoked"));
      expect(screen.queryByText("Preview a") === null).toBe(true);
      expect(interactiveFrameSlotStats().claims).toBe(0);
    },
  );

  test("a refused page in a conversation that can still be read keeps its preview", async () => {
    noteArtifactConversationContent(SCOPE, "read");
    open = refusal("forbidden");
    ledger = () => ({ publications: [{}], nextSequence: null });
    render(<Row id="a" />);
    await waitFor(() => expect(state("a")).toBe("failed"));
    expect(screen.getByText("Preview a")).toBeTruthy();
    expect(screen.getByText(/You cannot open this\./)).toBeTruthy();
    expect(artifactConversationStatus(SCOPE)).toBe("seen");
  });

  test("an ordinary failure asks nothing about the conversation", async () => {
    open = refusal("unavailable");
    ledger = mock(() => ({ publications: [], nextSequence: null }));
    render(<Row id="a" />);
    await waitFor(() => expect(state("a")).toBe("failed"));
    expect(ledger).not.toHaveBeenCalled();
  });

  test("focus inside the frame keeps the row: the list hears a focusin", async () => {
    const heard = mock(() => {});
    document.addEventListener("focusin", heard);
    try {
      render(<Row id="a" />);
      const frame = await mountedFrame("a");
      heard.mockClear();
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => frame });
      window.dispatchEvent(new Event("blur"));
      await waitFor(() => expect(heard).toHaveBeenCalled());
    } finally {
      delete (document as { activeElement?: unknown }).activeElement;
      document.removeEventListener("focusin", heard);
    }
  });
});
