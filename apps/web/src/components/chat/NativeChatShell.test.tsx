import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { TranscriptScrollController } from "@/lib/transcript-scroll/transcript-scroll-controller";
import { createRef } from "react";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import {
  cleanupNodeScopes,
  FakeNodeClient,
  renderInAppCommandScope,
  renderInNodeScope,
} from "@/test/render-in-node-scope";
import { COORDINATOR_ACTION_MARK_LIMITS } from "@orkestrator/protocol/coordinator-action-marks";
import { useCoordinatorActionMarking } from "@/components/projects/useCoordinatorActionMarking";
import { mockToastError } from "../../../../../tests/mocks/sonner";
import type { VirtuosoHandle } from "react-virtuoso";
import type {
  NativeAgentActivityPart,
  NativeMessage,
  NativeMessagePart,
} from "@/lib/chat/native-message-types";
import { pinNativeAgentParts } from "@/lib/chat/native-agent-pinning";
import { findPreviousNativeMessage } from "@/lib/chat/native-message-adapters";
import { useVirtuosoScrollState } from "@/hooks/useVirtuosoScrollState";
import * as realVirtualizedMessageList from "./VirtualizedMessageList";
import { useCallback, useState } from "react";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import {
  resetConversationScrollTargets,
  useConversationScrollTargetStore,
} from "@/stores/conversationScrollTargetStore";
import { useConversationScrollTarget } from "@/components/native-agent/useConversationScrollTarget";

const realVirtualizedMessageListSnapshot = { ...realVirtualizedMessageList };
let lastVirtualizedMessageListProps: Record<string, any> | null = null;

mock.module("./VirtualizedMessageList", () => ({
  VirtualizedMessageList: (props: any) => {
    lastVirtualizedMessageListProps = props;
    return (
      <div>
        {props.emptyState}
        {props.messages.map((message: any, index: number) => (
          <div key={props.computeItemKey(index, message)}>
            {props.renderMessage(
              index,
              message,
              // Mirror the real list: honour the caller's resolver when it
              // supplies one, so these tests exercise the predecessor the shell
              // actually renders with rather than the raw neighbour.
              props.resolvePreviousMessage
                ? props.resolvePreviousMessage(props.messages, index)
                : index > 0
                  ? props.messages[index - 1]
                  : null,
            )}
          </div>
        ))}
        {props.footer}
      </div>
    );
  },
}));

import { NativeChatShell } from "./NativeChatShell";

let resizeCallback: ResizeObserverCallback | null = null;
let resizeObserver: ResizeObserver | null = null;
const originalResizeObserver = globalThis.ResizeObserver;

function shellProps() {
  return {
    agentLabel: "Test",
    platform: "codex" as const,
    agentExpansionScope: "environment-test",
    isActive: true,
    connectionState: "connected" as const,
    onRetry: () => {},
    messages: [],
    isLoading: false,
    elapsedSeconds: null,
    finalElapsedSeconds: null,
    centerCompose: false,
    composer: <textarea aria-label="Prompt" />,
    isAtBottom: true,
    scrollToBottom: () => {},
    scrollProps: {
      followOutput: () => false as const,
      atBottomStateChange: () => {},
      atBottomThreshold: 100,
      restoreStateFrom: undefined,
    },
    virtuosoRef: createRef<VirtuosoHandle>(),
  };
}

describe("NativeChatShell", () => {
  beforeEach(() => {
    lastVirtualizedMessageListProps = null;
    resizeCallback = null;
    resizeObserver = null;
    globalThis.ResizeObserver = class ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
        // Publishes the instance to the test; not an alias to dodge binding.
        // oxlint-disable-next-line typescript/no-this-alias
        resizeObserver = this;
      }

      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => cleanup());

  afterAll(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    mock.module("./VirtualizedMessageList", () => realVirtualizedMessageListSnapshot);
  });

  test("coordinator gate, history evidence, viewport cutoff and navigation use the shell wiring", () => {
    const props = shellProps();
    const messages: NativeMessage[] = [0, 1].map((i) => ({
      id: `row-${i}`,
      role: "assistant",
      content: "",
      createdAt: "2026-11-09",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "orkestrator_mark_question",
          toolState: "success",
          toolArgs: { title: `Question ${i}` },
        },
      ],
    }));
    let target = "";
    const view = renderInAppCommandScope(<NativeChatShell {...props} messages={messages} />);
    expect(screen.queryByRole("region", { name: "Actions" }) === null).toBe(true);
    view.rerender(
      <NativeChatShell
        {...props}
        messages={messages}
        coordinatorNavigate={(id) => {
          target = id;
        }}
      />,
    );
    act(() => lastVirtualizedMessageListProps!.onVisibleEnd(0));
    fireEvent.focus(screen.getByRole("button", { name: "Actions, 1 waiting" }));
    fireEvent.click(screen.getByRole("button", { name: "Question 0" }));
    expect(target).toBe("row-0");
    expect(lastVirtualizedMessageListProps!.onVisibleEnd).toBeFunction();
    cleanup();
  });

  test("action search lists history and loaded actions beyond the visible ten and navigates to an unloaded one", async () => {
    const props = shellProps();
    const mark = (id: string, title: string): NativeMessage => ({
      id,
      role: "assistant",
      content: "",
      createdAt: "2026-11-09",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "orkestrator_mark_question",
          toolState: "success",
          toolArgs: { title },
        },
      ],
    });
    const history = [mark("old-row", "Archived decision")];
    const messages = Array.from({ length: 12 }, (_, i) => mark(`row-${i}`, `Loaded ${i}`));
    const targets: string[] = [];
    renderInAppCommandScope(
      <NativeChatShell
        {...props}
        messages={messages}
        coordinatorActionHistory={history}
        coordinatorNavigate={(id) => {
          targets.push(id);
        }}
      />,
    );
    // The narrow overlay offers search once it is expanded.
    fireEvent.focus(screen.getByRole("button", { name: /Actions, \d+ waiting/ }));
    fireEvent.click(screen.getByRole("button", { name: "Search actions" }));
    const listbox = await screen.findByRole("listbox", { name: "Actions" });
    const names = within(listbox)
      .getAllByRole("option")
      .map((option) => option.getAttribute("aria-label"));
    // Thirteen actions, newest first: the panel's ten plus older loaded and history-only ones.
    expect(names).toHaveLength(13);
    expect(names[0]).toBe("Loaded 11");
    expect(names.at(-1)).toBe("Archived decision");
    fireEvent.change(screen.getByRole("combobox", { name: "Search actions" }), {
      target: { value: "archived" },
    });
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Search actions" }), { key: "Enter" });
    // The tab's navigation requests this id; its scroll target pages earlier history to reach it.
    expect(targets).toEqual(["old-row"]);
    cleanup();
  });

  test("choosing an unloaded action from search pages its history in and scrolls to it", async () => {
    resetConversationScrollTargets();
    const props = shellProps();
    const mark = (id: string, title: string): NativeMessage => ({
      id,
      role: "assistant",
      content: "",
      createdAt: "2026-11-09",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "orkestrator_mark_question",
          toolState: "success",
          toolArgs: { title },
        },
      ],
    });
    // Oldest first: the chosen action is two history pages away.
    const history = [mark("old-row", "Archived decision"), mark("newer-row", "Newer note")];
    const loaded = Array.from({ length: 12 }, (_, i) => mark(`row-${i}`, `Loaded ${i}`));
    const scrollToIndex = mock(
      (_index: number, _anchor?: { rowKey?: string }, _owner?: "message-link") => true,
    );
    const loadEarlier = mock(async () => {});

    // The tab's wiring, as AgentNativeTab.controller does it: navigation parks
    // a scroll target in the store, and the scroll-target hook pages earlier
    // history (one page per read) until the anchor renders, then scrolls to it.
    function CoordinatorTab() {
      const nodeId = useScopesWithCommandFallback().scope.nodeId;
      const [messages, setMessages] = useState<NativeMessage[]>(loaded);
      const navigate = useCallback(
        (messageId: string) => {
          useConversationScrollTargetStore
            .getState()
            .request({ nodeId, environmentId: "env-search", tabId: "tab-search" }, { messageId });
        },
        [nodeId],
      );
      const earlier = useCallback(async () => {
        await loadEarlier();
        setMessages((current) => {
          const missing = history.filter((row) => !current.some((m) => m.id === row.id));
          // One page per read: the newest history row first.
          const page = missing.slice(-1);
          return [...page, ...current];
        });
      }, []);
      useConversationScrollTarget({
        environmentId: "env-search",
        tabId: "tab-search",
        isActive: true,
        messages,
        transcriptSettled: true,
        scrollToIndex,
        loadEarlier: earlier,
      });
      return (
        <NativeChatShell
          {...props}
          messages={messages}
          coordinatorActionHistory={history}
          coordinatorNavigate={navigate}
        />
      );
    }

    renderInAppCommandScope(<CoordinatorTab />);
    fireEvent.focus(screen.getByRole("button", { name: /Actions, \d+ waiting/ }));
    fireEvent.click(screen.getByRole("button", { name: "Search actions" }));
    const input = await screen.findByRole("combobox", { name: "Search actions" });
    fireEvent.change(input, { target: { value: "archived" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // The anchor was not loaded: the hook reads pages until the row renders,
    // then the list scrolls to it under the message-link owner.
    await waitFor(() =>
      expect(scrollToIndex).toHaveBeenCalledWith(0, { rowKey: "old-row" }, "message-link"),
    );
    expect(loadEarlier).toHaveBeenCalledTimes(2);
    expect(
      lastVirtualizedMessageListProps!.messages.slice(0, 3).map((m: NativeMessage) => m.id),
    ).toEqual(["old-row", "newer-row", "row-0"]);
    // The request is consumed once placed.
    expect(useConversationScrollTargetStore.getState().targets.size).toBe(0);
    resetConversationScrollTargets();
    cleanup();
  });

  describe("manual action marks", () => {
    const question = (id: string, title: string): NativeMessage => ({
      id,
      role: "assistant",
      content: "",
      createdAt: "2026-11-09",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "orkestrator_mark_question",
          toolState: "success",
          toolArgs: { title },
        },
      ],
    });
    // "Answered" is finished by the user's reply; "Waiting" is still open.
    const messages: NativeMessage[] = [
      question("row-0", "Answered"),
      { id: "reply", role: "user", content: "Yes", createdAt: "2026-11-09", parts: [] },
      question("row-1", "Waiting"),
    ];

    /** The shell as the coordinator tab's controller wires it. */
    function CoordinatorShell() {
      const marking = useCoordinatorActionMarking("p", "c1");
      return (
        <NativeChatShell
          {...shellProps()}
          messages={messages}
          coordinatorNavigate={() => {}}
          coordinatorMarkedActions={marking.marked}
          onMarkCoordinatorAction={marking.onMark}
        />
      );
    }

    function marksBackend(initial: string[]) {
      let cardIds = initial;
      let revision = 1;
      let refuse = false;
      const answer = () => ({ projectId: "p", conversationId: "c1", revision, cardIds });
      const client = new FakeNodeClient({
        invoke: {
          get_coordinator_action_marks: answer,
          set_coordinator_action_mark: (args: Readonly<Record<string, unknown>>) => {
            const cardId = String(args.cardId);
            if (refuse) throw new Error("Storage is read-only");
            if (
              args.done &&
              cardIds.length >= COORDINATOR_ACTION_MARK_LIMITS.marksPerConversation
            ) {
              throw new Error("This conversation has too many actions marked done");
            }
            cardIds = args.done
              ? [...cardIds.filter((id) => id !== cardId), cardId]
              : cardIds.filter((id) => id !== cardId);
            revision += 1;
            return answer();
          },
        },
      });
      return {
        client,
        cardIds: () => cardIds,
        refuseWrites: () => {
          refuse = true;
        },
      };
    }

    const openMenu = async (name: string) => {
      fireEvent.focus(screen.getByRole("button", { name: /Actions, \d+ waiting/ }));
      // The menu appears once the stored marks have been read.
      await waitFor(() => {
        fireEvent.contextMenu(screen.getByRole("button", { name }));
        expect(screen.getByRole("menuitem", { name: "Mark done" })).toBeTruthy();
      });
    };

    afterEach(() => cleanupNodeScopes());

    test("a mark chosen in the panel is saved for the conversation and shown", async () => {
      const backend = marksBackend([]);
      renderInNodeScope(<CoordinatorShell />, { client: backend.client });
      await openMenu("Waiting");
      fireEvent.click(screen.getByRole("menuitem", { name: "Mark done" }));
      await waitFor(() => expect(backend.cardIds()).toEqual(["row-1:0"]));
      expect(await screen.findByRole("button", { name: "Done: Waiting" })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Actions, 0 waiting/ })).toBeTruthy();
    });

    test("a full conversation clears marks the transcript made redundant to fit a new one", async () => {
      const limit = COORDINATOR_ACTION_MARK_LIMITS.marksPerConversation;
      // "Answered" was marked by hand before the user replied; the rest are other cards.
      const stored = ["row-0:0", ...Array.from({ length: limit - 1 }, (_, i) => `other-${i}`)];
      const backend = marksBackend(stored);
      renderInNodeScope(<CoordinatorShell />, { client: backend.client });
      await openMenu("Waiting");
      fireEvent.click(screen.getByRole("menuitem", { name: "Mark done" }));
      await waitFor(() => expect(backend.cardIds().at(-1)).toBe("row-1:0"));
      expect(backend.cardIds()).not.toContain("row-0:0");
      expect(backend.cardIds()).toHaveLength(limit);
      expect(mockToastError).not.toHaveBeenCalled();
      // The finished card stays done without its mark.
      expect(screen.getByRole("button", { name: "Done: Answered" })).toBeTruthy();
    });

    test("a save the backend refuses is undone and reported", async () => {
      const backend = marksBackend([]);
      renderInNodeScope(<CoordinatorShell />, { client: backend.client });
      await openMenu("Waiting");
      backend.refuseWrites();
      fireEvent.click(screen.getByRole("menuitem", { name: "Mark done" }));
      await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
      expect(String(mockToastError.mock.calls[0]?.[0])).toContain("Storage is read-only");
      expect(await screen.findByRole("button", { name: "Waiting" })).toBeTruthy();
    });
  });

  test("mounts the prompt rail only with a controller and an uncentered composer, using dock measurements", () => {
    const props = shellProps();
    const controller = new TranscriptScrollController({ current: null });
    const messages: NativeMessage[] = [
      { id: "prompt", role: "user", content: "Hello", parts: [], createdAt: "2026-11-05" },
    ];
    const { rerender } = renderInAppCommandScope(
      <NativeChatShell {...props} messages={messages} />,
    );
    expect(screen.queryByTestId("transcript-prompt-navigator") === null).toBe(true);
    rerender(
      <NativeChatShell
        {...props}
        messages={messages}
        scrollProps={{ ...props.scrollProps, controller }}
      />,
    );
    expect(screen.getByTestId("transcript-prompt-navigator")).toBeTruthy();
    screen.getByTestId("compose-dock").getBoundingClientRect = () => ({ height: 173 }) as DOMRect;
    act(() => resizeCallback?.([], resizeObserver!));
    expect(screen.getByTestId("transcript-prompt-navigator").style.bottom).toBe("173px");
    rerender(
      <NativeChatShell
        {...props}
        centerCompose
        messages={messages}
        scrollProps={{ ...props.scrollProps, controller }}
      />,
    );
    expect(screen.queryByTestId("transcript-prompt-navigator") === null).toBe(true);
    controller.dispose();
  });

  test("reserves the measured dock height for pinned content and tracks growth", () => {
    renderInAppCommandScope(
      <NativeChatShell
        {...shellProps()}
        blockingCards={<div>Approval with a long explanation</div>}
      />,
    );

    const dock = screen.getByTestId("compose-dock");
    const spacer = screen.getByTestId("transcript-bottom-spacer");
    dock.getBoundingClientRect = () => ({ height: 640 }) as DOMRect;

    act(() => {
      resizeCallback?.([], resizeObserver!);
    });
    expect(spacer.style.height).toBe("640px");
    expect(spacer.className).not.toContain("h-80");

    dock.getBoundingClientRect = () => ({ height: 735 }) as DOMRect;
    act(() => {
      resizeCallback?.([], resizeObserver!);
    });
    expect(spacer.style.height).toBe("735px");
  });

  test("tracks composer growth even when the dock has no pinned content", () => {
    renderInAppCommandScope(<NativeChatShell {...shellProps()} />);

    const dock = screen.getByTestId("compose-dock");
    const spacer = screen.getByTestId("transcript-bottom-spacer");
    dock.getBoundingClientRect = () => ({ height: 148 }) as DOMRect;

    act(() => {
      resizeCallback?.([], resizeObserver!);
    });
    expect(spacer.style.height).toBe("148px");
    expect(spacer.className).not.toContain("h-32");

    // A multiline draft makes the dock taller. The transcript must gain the
    // same clearance so its last line can still scroll above the composer.
    dock.getBoundingClientRect = () => ({ height: 336 }) as DOMRect;
    act(() => {
      resizeCallback?.([], resizeObserver!);
    });
    expect(spacer.style.height).toBe("336px");
  });

  test("a dock notice pushes the transcript above the dock instead of overlaying it", () => {
    const { rerender } = renderInAppCommandScope(
      <NativeChatShell {...shellProps()} connectionState="error" displayAvailable />,
    );

    const dock = screen.getByTestId("compose-dock");
    const region = screen.getByTestId("transcript-region");
    const spacer = screen.getByTestId("transcript-bottom-spacer");
    dock.getBoundingClientRect = () => ({ height: 210 }) as DOMRect;
    act(() => {
      resizeCallback?.([], resizeObserver!);
    });

    expect(screen.getByTestId("compose-dock-notice")).toBeTruthy();
    // The scroll area ends at the dock's top edge, so nothing runs under the
    // notice, and there is no overlay left for the spacer to clear.
    expect(region.style.paddingBottom).toBe("210px");
    expect(spacer.style.height).toBe("0px");

    // Once the notice clears, the transcript scrolls behind the dock again.
    rerender(<NativeChatShell {...shellProps()} connectionState="connected" displayAvailable />);
    expect(region.style.paddingBottom).toBe("");
    expect(spacer.style.height).toBe("210px");
  });

  test.each([
    { label: "reconnect error", connectionState: "error" as const },
    { label: "desync", desynced: true },
    { label: "pinned refresh", transcriptRefreshing: true, isAtBottom: false },
  ])("notice inset follows measurement, growth and centered exclusion: $label", (notice) => {
    const props = { ...shellProps(), displayAvailable: true, ...notice };
    const { rerender } = renderInAppCommandScope(<NativeChatShell {...props} />);
    const dock = screen.getByTestId("compose-dock");
    const region = screen.getByTestId("transcript-region");
    const spacer = screen.getByTestId("transcript-bottom-spacer");
    expect(screen.getByTestId("compose-dock-notice")).toBeTruthy();
    // A zero measurement cannot replace the conservative overlay clearance.
    expect(region.style.paddingBottom).toBe("");
    expect(spacer.style.height).toBe("");
    expect(spacer.className).toContain("h-32");
    for (const height of [210, 340]) {
      dock.getBoundingClientRect = () => ({ height }) as DOMRect;
      act(() => resizeCallback?.([], resizeObserver!));
      expect(region.style.paddingBottom).toBe(`${height}px`);
      expect(spacer.style.height).toBe("0px");
    }
    rerender(<NativeChatShell {...props} centerCompose />);
    expect(screen.getByTestId("compose-dock-notice")).toBeTruthy();
    expect(region.style.paddingBottom).toBe("");
    expect(spacer.style.height).toBe("340px");

    // A transcript card ends centering, even with centerCompose requested.
    rerender(<NativeChatShell {...props} centerCompose transcriptCards={<div>Question</div>} />);
    expect(region.style.paddingBottom).toBe("340px");
    expect(spacer.style.height).toBe("0px");

    dock.getBoundingClientRect = () => ({ height: 0 }) as DOMRect;
    act(() => resizeCallback?.([], resizeObserver!));
    expect(region.style.paddingBottom).toBe("");
    expect(spacer.style.height).toBe("");
    expect(spacer.className).toContain("h-32");
  });

  test("refresh inset follows the reader and settlement, retaining a remaining desync notice", () => {
    const props = { ...shellProps(), displayAvailable: true, transcriptRefreshing: true };
    const { rerender } = renderInAppCommandScope(<NativeChatShell {...props} />);
    const region = screen.getByTestId("transcript-region");
    const spacer = screen.getByTestId("transcript-bottom-spacer");
    screen.getByTestId("compose-dock").getBoundingClientRect = () => ({ height: 200 }) as DOMRect;
    act(() => resizeCallback?.([], resizeObserver!));
    expect(region.style.paddingBottom).toBe("");
    expect(spacer.style.height).toBe("200px");
    expect(screen.queryByTestId("compose-dock-notice") === null).toBe(true);

    rerender(<NativeChatShell {...props} isAtBottom={false} desynced />);
    expect(screen.getByTestId("session-refresh-shimmer-pinned")).toBeTruthy();
    expect(screen.queryByText(/Live updates disconnected/) === null).toBe(true);
    expect(region.style.paddingBottom).toBe("200px");
    expect(spacer.style.height).toBe("0px");

    rerender(<NativeChatShell {...props} />);
    expect(region.style.paddingBottom).toBe("");
    expect(spacer.style.height).toBe("200px");
    expect(screen.queryByTestId("compose-dock-notice") === null).toBe(true);

    rerender(<NativeChatShell {...props} isAtBottom={false} transcriptSettled desynced />);
    expect(screen.queryByTestId("session-refresh-shimmer-pinned") === null).toBe(true);
    expect(screen.getByText(/Live updates disconnected/)).toBeTruthy();
    expect(region.style.paddingBottom).toBe("200px");
    rerender(<NativeChatShell {...props} isAtBottom={false} transcriptSettled />);
    expect(region.style.paddingBottom).toBe("");
    expect(spacer.style.height).toBe("200px");
  });

  test.each([
    { label: "no saved display", displayAvailable: false },
    { label: "unestablished session", sessionEstablished: false },
    { label: "settled transcript", transcriptSettled: true },
  ])("does not inset an ineligible refresh: $label", (eligibility) => {
    renderInAppCommandScope(
      <NativeChatShell
        {...shellProps()}
        displayAvailable
        transcriptRefreshing
        isAtBottom={false}
        {...eligibility}
      />,
    );
    screen.getByTestId("compose-dock").getBoundingClientRect = () => ({ height: 210 }) as DOMRect;
    act(() => resizeCallback?.([], resizeObserver!));
    expect(screen.queryByTestId("compose-dock-notice") === null).toBe(true);
    expect(screen.getByTestId("transcript-region").style.paddingBottom).toBe("");
    expect(screen.getByTestId("transcript-bottom-spacer").style.height).toBe("210px");
  });

  test("enables live arrivals on the production transcript", () => {
    renderInAppCommandScope(<NativeChatShell {...shellProps()} />);
    expect(lastVirtualizedMessageListProps?.animateArrivals).toBe(true);
  });

  test("keeps the list's inputs across a render that changes nothing they show", () => {
    const props = shellProps();
    const { rerender } = renderInAppCommandScope(<NativeChatShell {...props} />);
    const first = lastVirtualizedMessageListProps!;

    rerender(<NativeChatShell {...props} isAtBottom={false} composer={<textarea />} />);

    const second = lastVirtualizedMessageListProps!;
    expect(second).not.toBe(first);
    for (const input of ["computeItemKey", "renderMessage", "emptyState", "footer"]) {
      expect(second[input], input).toBe(first[input]);
    }
  });

  test("the footer shows a turn running on its own, with no clock or status label", () => {
    const props = shellProps();
    const { rerender } = renderInAppCommandScope(<NativeChatShell {...props} />);
    expect(screen.queryByText(/is thinking/) === null).toBe(true);

    rerender(<NativeChatShell {...props} isLoading />);
    expect(screen.getByText(/is thinking/)).toBeTruthy();

    rerender(<NativeChatShell {...props} />);
    expect(screen.queryByText(/is thinking/) === null).toBe(true);
  });

  test("shows a desync warning while already at the bottom without another accessory", () => {
    renderInAppCommandScope(<NativeChatShell {...shellProps()} desynced />);

    expect(screen.getByText(/Live updates disconnected/)).toBeTruthy();
  });

  test("exposes agent lifecycle announcements outside interactive transcript cards", () => {
    renderInAppCommandScope(
      <NativeChatShell
        {...shellProps()}
        agentActivityAnnouncement={{ text: "1 sub-agent working: Reviewer.", seq: 1 }}
      />,
    );

    const status = screen.getByRole("status", {
      name: "1 sub-agent working: Reviewer.",
    });
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.getAttribute("aria-atomic")).toBe("true");
    expect(status.closest("button") === null).toBe(true);
  });

  test("replaces the announced text node when the same message repeats", () => {
    /**
     * Two children can share a label, so "Sub-agent finished." can legitimately
     * be announced twice in a row. An unchanged text node is not a mutation, so
     * the region must be re-created from `seq` or the second one is never spoken.
     */
    const announcement = { text: "Sub-agent finished.", seq: 4 };
    const view = renderInAppCommandScope(
      <NativeChatShell {...shellProps()} agentActivityAnnouncement={announcement} />,
    );

    const region = screen.getByRole("status", { name: "Sub-agent finished." });
    const firstNode = region.firstElementChild;
    expect(firstNode?.textContent).toBe("Sub-agent finished.");

    view.rerender(
      <NativeChatShell {...shellProps()} agentActivityAnnouncement={{ ...announcement, seq: 5 }} />,
    );

    const repeated = screen.getByRole("status", { name: "Sub-agent finished." });
    // The live region itself must survive; only its content is replaced.
    expect(repeated).toBe(region);
    expect(repeated.firstElementChild === firstNode).toBe(false);
    expect(repeated.firstElementChild?.textContent).toBe("Sub-agent finished.");
  });

  test("stays a silent live region until an announcement arrives", () => {
    // The region must already be in the accessibility tree before the first
    // message: a live region created at the same moment its text appears is
    // unreliable across screen readers.
    const { container } = renderInAppCommandScope(<NativeChatShell {...shellProps()} />);

    const region = container.firstElementChild?.firstElementChild;
    expect(region?.getAttribute("aria-live")).toBe("polite");
    expect(region?.getAttribute("aria-atomic")).toBe("true");
    expect(region?.textContent).toBe("");
    expect(region?.getAttribute("role") === null).toBe(true);
  });

  test("shows the desync warning while the composer is centered", () => {
    /**
     * `centerCompose` is true exactly when the transcript is empty, which is
     * the state a tab sits in when it never received a message — the state the
     * banner exists for. Routing it through `topAccessory` hid it here, because
     * the dock suppresses that strip while centered.
     */
    renderInAppCommandScope(<NativeChatShell {...shellProps()} centerCompose desynced />);

    expect(screen.getByText(/Live updates disconnected/)).toBeTruthy();
  });

  test("keeps the scroll affordance out of the centered layout while desynced", () => {
    // The banner is unconditional; the scroll-down button still belongs only to
    // a scrolled transcript, so the two must not have been merged into one row.
    renderInAppCommandScope(
      <NativeChatShell {...shellProps()} centerCompose desynced isAtBottom={false} />,
    );

    expect(screen.getByText(/Live updates disconnected/)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Scroll to bottom of conversation" }) === null,
    ).toBe(true);
  });

  test("a broken live message leaves its neighbours and the draft mounted until a new version heals it", () => {
    const message: NativeMessage = {
      id: "bad",
      role: "assistant",
      content: "First",
      parts: [],
      createdAt: "2026-12-21",
      modelId: "broken",
    };
    const view = (row: NativeMessage) => (
      <NativeChatShell
        {...shellProps()}
        messages={[{ ...message, id: "good", modelId: "ok", content: "Still here" }, row]}
        resolveModelLabel={(id) => {
          if (id === "broken") throw new Error("failed to render");
          return id;
        }}
      />
    );
    const { rerender } = renderInAppCommandScope(view({ ...message, modelId: "ok" }));
    const draft = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(draft, { target: { value: "Unsent" } });
    rerender(view(message));
    expect(screen.getByText(/One message could not be displayed/)).toBeTruthy();
    expect(screen.getByText("Still here")).toBeTruthy();
    expect(screen.getByRole("textbox")).toBe(draft);
    expect(draft.value).toBe("Unsent");
    rerender(view({ ...message, modelId: "ok" }));
    expect(screen.getByText("First")).toBeTruthy();
  });

  test("a throwing action builder fails only its own row and keeps the draft", () => {
    const good: NativeMessage = {
      id: "good",
      role: "assistant",
      content: "Still here",
      parts: [],
      createdAt: "2026-12-21",
    };
    const bad: NativeMessage = { ...good, id: "bad", content: "Broken actions" };
    let failing = false;
    const messageActions = (message: NativeMessage) => {
      if (failing && message.id === "bad") throw new Error("failed to build actions");
      return <button type="button">{`Fork ${message.id}`}</button>;
    };
    const view = (row: NativeMessage) => (
      <NativeChatShell {...shellProps()} messages={[good, row]} messageActions={messageActions} />
    );
    const { rerender } = renderInAppCommandScope(view(bad));
    const draft = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(draft, { target: { value: "Unsent" } });
    failing = true;
    rerender(view({ ...bad }));
    expect(screen.getByText(/One message could not be displayed/)).toBeTruthy();
    expect(screen.queryByText("Broken actions") === null).toBe(true);
    expect(screen.getByText("Still here")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fork good" })).toBeTruthy();
    expect(screen.getByRole("textbox")).toBe(draft);
    expect(draft.value).toBe("Unsent");
    failing = false;
    rerender(view({ ...bad }));
    expect(screen.getByText("Broken actions")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fork bad" })).toBeTruthy();
  });

  test("a failing saved-transcript preview row retries only when its content changes", () => {
    const resolveModelLabel = mock((id: string) => {
      if (id === "broken") throw new Error("failed to render");
      return id;
    });
    const brokenAttempts = () =>
      resolveModelLabel.mock.calls.filter(([id]) => id === "broken").length;
    const good: NativeMessage = {
      id: "good",
      role: "assistant",
      content: "Still here",
      parts: [],
      createdAt: "2026-12-21",
      modelId: "ok",
    };
    // A preview is decoded afresh on every read, so each row is a new object.
    const bad = (content: string, modelId = "broken"): NativeMessage => ({
      ...good,
      id: "bad",
      content,
      modelId,
    });
    const view = (row: NativeMessage) => (
      <NativeChatShell
        {...shellProps()}
        previewingTranscript
        messages={[{ ...good }, row]}
        resolveModelLabel={resolveModelLabel}
      />
    );
    const { rerender } = renderInAppCommandScope(view(bad("First")));
    expect(screen.getByText(/One message could not be displayed/)).toBeTruthy();
    expect(screen.getByText("Still here")).toBeTruthy();
    const attempts = brokenAttempts();
    expect(attempts).toBeGreaterThan(0);
    rerender(view(bad("First")));
    rerender(view(bad("First")));
    expect(brokenAttempts()).toBe(attempts);
    expect(screen.getByText(/One message could not be displayed/)).toBeTruthy();
    rerender(view(bad("First, revised", "ok")));
    expect(screen.getByText("First, revised")).toBeTruthy();
    expect(screen.queryByText(/One message could not be displayed/) === null).toBe(true);
  });

  test("forwards the model-label resolver to each rendered message", () => {
    const resolveModelLabel = mock(() => "Friendly Model");
    const message = {
      id: "assistant-1",
      role: "assistant" as const,
      content: "Done",
      parts: [{ type: "text" as const, content: "Done" }],
      createdAt: "2026-07-28T12:00:00.000Z",
      modelId: "provider/model-id",
    };

    renderInAppCommandScope(
      <NativeChatShell
        {...shellProps()}
        messages={[message]}
        resolveModelLabel={resolveModelLabel}
      />,
    );

    expect(screen.getByText("Friendly Model")).toBeTruthy();
    expect(resolveModelLabel).toHaveBeenCalledWith("provider/model-id");
  });

  test("preserves expanded agent state as a pinned row changes membership", () => {
    const firstAgent: NativeMessagePart = {
      type: "subagent",
      content: "Reviewer",
      subagentId: "agent-1",
      subagentName: "Reviewer",
      subagentPrompt: "Inspect the original task details",
      toolState: "pending",
      subagentActions: [],
    };
    const secondAgent: NativeMessagePart = {
      type: "subagent",
      content: "Tester",
      subagentId: "agent-2",
      subagentName: "Tester",
      toolState: "pending",
      subagentActions: [],
    };
    const source: NativeMessage = {
      id: "assistant-agent-group",
      role: "assistant",
      content: "",
      parts: [firstAgent],
      createdAt: "2026-07-28T12:00:00.000Z",
    };
    const pinnedMessages = (parts: NativeMessagePart[]) =>
      pinNativeAgentParts([{ ...source, parts }]);

    const view = renderInAppCommandScope(
      <NativeChatShell {...shellProps()} messages={pinnedMessages([firstAgent])} />,
    );

    const initialCard = screen.getByRole("button", { name: /reviewer/i });
    expect(within(initialCard).getByText("Active")).toBeTruthy();
    expect(within(initialCard).getByText("Inspect the original task details")).toBeTruthy();
    expect(initialCard.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(initialCard);
    expect(screen.getAllByText("Inspect the original task details")).toHaveLength(2);

    view.rerender(
      <NativeChatShell {...shellProps()} messages={pinnedMessages([firstAgent, secondAgent])} />,
    );

    expect(screen.getByRole("region", { name: "2 agents" })).toBeTruthy();
    expect(screen.getAllByText("Inspect the original task details")).toHaveLength(2);
    expect(screen.getByRole("button", { name: /reviewer/i }).getAttribute("aria-expanded")).toBe(
      "true",
    );

    view.rerender(
      <NativeChatShell
        {...shellProps()}
        messages={pinnedMessages([firstAgent, { ...secondAgent, toolState: "success" }])}
      />,
    );

    expect(screen.queryByRole("region", { name: "2 agents" }) === null).toBe(true);
    expect(screen.getAllByText("Inspect the original task details")).toHaveLength(2);
    expect(screen.getByRole("button", { name: /reviewer/i }).getAttribute("aria-expanded")).toBe(
      "true",
    );
  });

  test.each(["subagent", "task-group", "background-task"] as const)(
    "keeps %s disclosures and task-specific stops through cross-launch membership changes",
    async (kind) => {
      const worker = (id: string, label: string, settledAt?: string): NativeAgentActivityPart => {
        const backgroundTask = {
          id: `bg-${id}`,
          description: label,
          status: settledAt ? ("completed" as const) : ("running" as const),
          ...(settledAt ? { settledAt } : {}),
        };
        return kind === "subagent"
          ? {
              type: "subagent",
              content: label,
              subagentId: id,
              subagentName: label,
              subagentPrompt: `Details for ${label}`,
              toolState: settledAt ? "success" : "pending",
              backgroundTask,
            }
          : {
              type: "task-group",
              content: label,
              task: {
                type: "tool-invocation",
                content: label,
                toolName: kind === "background-task" ? "BackgroundTask" : "Agent",
                ...(kind === "background-task" ? {} : { toolUseId: id }),
                sourceMessageId: `provider-launch-${id}`,
                toolArgs: { name: label, prompt: `Details for ${label}` },
                toolState: "success",
                agentState: settledAt ? "finished" : "active",
                backgroundTask,
              },
              childTools: [],
            };
      };
      const transcript = (firstSettled?: string, secondSettled?: string, append = false) => [
        {
          id: "first-launch",
          role: "assistant" as const,
          content: "",
          createdAt: "2026-07-28T12:00:00.000Z",
          parts: [
            { type: "text" as const, content: "Delegating" },
            worker("first", "Reviewer", firstSettled),
          ],
        },
        {
          id: "second-launch",
          role: "assistant" as const,
          content: "",
          createdAt: "2026-07-28T12:01:00.000Z",
          parts: [worker("second", "Tester", secondSettled)],
        },
        ...(append
          ? [
              {
                id: "later-transcript",
                role: "assistant" as const,
                content: "",
                createdAt: "2026-07-28T12:03:00.000Z",
                parts: [{ type: "text" as const, content: "Still working" }],
              },
            ]
          : []),
      ];
      const props = { ...shellProps(), agentExpansionScope: `cross-launch-${kind}` };
      const stopBackgroundTask = mock(async () => false);
      const content = (
        messages: NativeMessage[],
        isActive = true,
        expansionScope = props.agentExpansionScope,
      ) => (
        <NativeChatShell
          {...props}
          isActive={isActive}
          agentExpansionScope={expansionScope}
          messages={pinNativeAgentParts(messages)}
          stopBackgroundTask={stopBackgroundTask}
        />
      );
      const view = renderInAppCommandScope(content(transcript()));
      fireEvent.click(screen.getByRole("button", { name: /^(agent|task).*tester/i }));
      const expectExpanded = (label: string) => {
        expect(
          screen
            .getByRole("button", { name: new RegExp(`^(agent|task).*${label}`, "i") })
            .getAttribute("aria-expanded"),
        ).toBe("true");
        const trigger = screen.getByRole("button", {
          name: new RegExp(`^(agent|task).*${label}`, "i"),
        });
        const body = document.getElementById(trigger.getAttribute("aria-controls")!);
        expect(body).toBeTruthy();
        expect(within(body!).getByText(`Details for ${label}`)).toBeTruthy();
      };
      const stop = async (label: string, id: string) => {
        if (kind === "subagent") return;
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: `Stop ${label}` }));
        });
        expect(stopBackgroundTask).toHaveBeenLastCalledWith(id);
      };
      expectExpanded("Tester");
      await stop("Reviewer", "bg-first");
      await stop("Tester", "bg-second");

      // An earlier launch finishes while the later child is being read.
      const firstSettled = "2026-07-28T12:02:00.000Z";
      view.rerender(content(transcript(firstSettled)));
      expectExpanded("Tester");
      expect(screen.queryByRole("button", { name: "Stop Reviewer" }) === null).toBe(true);
      await stop("Tester", "bg-second");
      fireEvent.click(screen.getByRole("button", { name: /^(agent|task).*reviewer/i }));
      expectExpanded("Reviewer");

      // New parent output separates the settled card from the running row.
      view.rerender(content(transcript(firstSettled, undefined, true)));
      expectExpanded("Reviewer");
      expectExpanded("Tester");
      expect(screen.queryByRole("button", { name: "Stop Reviewer" }) === null).toBe(true);
      await stop("Tester", "bg-second");

      // A delayed authoritative terminal edge joins the cards again, under a
      // settled row id rather than active-agents. Both disclosures survive.
      const finished = transcript(firstSettled, "2026-07-28T12:02:30.000Z", true);
      view.rerender(content(finished, false));
      expectExpanded("Reviewer");
      expectExpanded("Tester");
      expect(screen.queryAllByRole("button", { name: /^Stop / })).toHaveLength(0);
      expect(screen.getByRole("region", { name: "2 agents" })).toBeTruthy();

      view.unmount();
      const remounted = renderInAppCommandScope(content(finished));
      expectExpanded("Reviewer");
      expectExpanded("Tester");
      expect(screen.queryAllByRole("button", { name: /^Stop / })).toHaveLength(0);

      remounted.unmount();
      renderInAppCommandScope(content(finished, true, `other-transcript-${kind}`));
      for (const label of ["Reviewer", "Tester"]) {
        expect(
          screen
            .getByRole("button", { name: new RegExp(`^(agent|task).*${label}`, "i") })
            .getAttribute("aria-expanded"),
        ).toBe("false");
      }
    },
  );

  test("remeasures pinned clearance when the viewport changes", () => {
    renderInAppCommandScope(
      <NativeChatShell {...shellProps()} pinnedAccessory={<div>Plan details</div>} />,
    );

    const dock = screen.getByTestId("compose-dock");
    const spacer = screen.getByTestId("transcript-bottom-spacer");
    dock.getBoundingClientRect = () => ({ height: 420 }) as DOMRect;

    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(spacer.style.height).toBe("420px");
  });

  test("uses the configured spacer before an unpinned dock can be measured", () => {
    renderInAppCommandScope(<NativeChatShell {...shellProps()} bottomSpacerClassName="h-48" />);

    const spacer = screen.getByTestId("transcript-bottom-spacer");
    expect(spacer.className).toContain("h-48");
    expect(spacer.style.height).toBe("");
  });

  test("treats an empty blockingCards array as no pinned content", () => {
    /**
     * `blockingCards` is a ReactNode and the natural thing to pass is a
     * `.map()` — Codex passes `pendingApprovals.map(...)`. An empty array is
     * truthy, so a `Boolean()` check would render the empty pinned wrapper and
     * permanently switch the spacer to dock-height mode on a tab with no
     * blocking prompt at all.
     */
    renderInAppCommandScope(<NativeChatShell {...shellProps()} blockingCards={[]} />);

    const dock = screen.getByTestId("compose-dock");
    const spacer = screen.getByTestId("transcript-bottom-spacer");
    dock.getBoundingClientRect = () => ({ height: 500 }) as DOMRect;
    act(() => {
      resizeCallback?.([], resizeObserver!);
    });

    expect(spacer.className).not.toContain("h-32");
    expect(spacer.style.height).toBe("500px");
    expect(dock.querySelector(".max-h-\\[60vh\\]") === null).toBe(true);
  });

  test("reserves a conservative spacer for pinned content before the dock is measured", () => {
    // The dock has no laid-out height yet, so reserving its measurement would
    // clear nothing and the prompt would sit on top of the transcript.
    renderInAppCommandScope(
      <NativeChatShell {...shellProps()} blockingCards={<div>Approve this command</div>} />,
    );

    const spacer = screen.getByTestId("transcript-bottom-spacer");
    expect(spacer.className).toContain("h-80");
    expect(spacer.style.height).toBe("");
  });

  test("measures the dock without a ResizeObserver", () => {
    // Older webviews have no ResizeObserver; the window resize listener alone
    // still has to keep the pinned clearance correct.
    const stub = globalThis.ResizeObserver;
    // @ts-expect-error - deliberately removing the global for this test.
    delete globalThis.ResizeObserver;

    try {
      renderInAppCommandScope(
        <NativeChatShell {...shellProps()} blockingCards={<div>Approve this command</div>} />,
      );

      const dock = screen.getByTestId("compose-dock");
      const spacer = screen.getByTestId("transcript-bottom-spacer");
      dock.getBoundingClientRect = () => ({ height: 360 }) as DOMRect;

      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(spacer.style.height).toBe("360px");
    } finally {
      globalThis.ResizeObserver = stub;
    }
  });

  test("renders blocking cards before the pinned accessory in one pinned region", () => {
    renderInAppCommandScope(
      <NativeChatShell
        {...shellProps()}
        blockingCards={<div>Answer the blocking question</div>}
        pinnedAccessory={<div>Review the current plan</div>}
      />,
    );

    const blockingCard = screen.getByText("Answer the blocking question");
    const accessory = screen.getByText("Review the current plan");
    expect(blockingCard.parentElement).toBe(accessory.parentElement);
    expect(blockingCard.compareDocumentPosition(accessory) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  test("renders transcript cards inside the transcript, not the pinned dock", () => {
    renderInAppCommandScope(
      <NativeChatShell {...shellProps()} transcriptCards={<div>Which approach?</div>} />,
    );

    const card = screen.getByText("Which approach?");
    expect(screen.getByTestId("compose-dock").contains(card)).toBe(false);
    // Above the spacer, so the dock's reserved height still clears it.
    expect(
      card.compareDocumentPosition(screen.getByTestId("transcript-bottom-spacer")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  test("leaves the spacer alone for transcript cards, which take their own space", () => {
    // Unlike a pinned card, a transcript card is part of the scrolled content.
    // Widening the spacer for it would open a gap below the conversation.
    renderInAppCommandScope(
      <NativeChatShell {...shellProps()} transcriptCards={<div>Which approach?</div>} />,
    );

    expect(screen.getByTestId("transcript-bottom-spacer").className).toContain("h-32");
  });

  test("treats an empty transcriptCards array as no transcript card", () => {
    renderInAppCommandScope(
      <NativeChatShell {...shellProps()} transcriptCards={[]} centerCompose />,
    );

    expect(screen.queryByTestId("transcript-cards") === null).toBe(true);
    expect(screen.getByTestId("compose-dock").className).toContain("top-1/2");
  });

  test("un-centers the composer so a question before the first message is visible", () => {
    /**
     * The centered layout hides the transcript entirely. A question that
     * arrives with no messages yet would otherwise block the turn behind an
     * invisible card the user cannot answer.
     */
    renderInAppCommandScope(
      <NativeChatShell
        {...shellProps()}
        centerCompose
        transcriptCards={<div>Which approach?</div>}
      />,
    );

    expect(screen.getByText("Which approach?")).toBeTruthy();
    expect(screen.getByTestId("compose-dock").className).not.toContain("top-1/2");
  });

  test("forwards shortcut ownership and canonical searchable message text", () => {
    const message = {
      id: "assistant-1",
      role: "assistant" as const,
      content: "provider aggregate",
      createdAt: "2025-01-01T00:00:00.000Z",
      parts: [
        { type: "text" as const, content: "A **visible** answer" },
        { type: "thinking" as const, content: "hidden thought" },
      ],
    };
    const previousMessage = {
      id: "user-1",
      role: "user" as const,
      content: "Earlier prompt",
      createdAt: "2025-01-01T00:00:00.000Z",
      parts: [{ type: "text" as const, content: "Earlier prompt" }],
    };
    const messageActions = mock(() => <button type="button">Fork</button>);

    const view = renderInAppCommandScope(
      <NativeChatShell
        {...shellProps()}
        isActive={false}
        agentLabel="Claude"
        containerId="container-1"
        messages={[previousMessage, message]}
        messageActions={messageActions}
      />,
    );

    expect(lastVirtualizedMessageListProps?.find.isActive).toBe(false);
    expect(lastVirtualizedMessageListProps?.find.getSearchText(message)).toBe("A visible answer");
    expect(messageActions).toHaveBeenCalledWith(previousMessage);
    expect(messageActions).toHaveBeenCalledWith(message);
    expect(screen.getByText("Earlier prompt")).toBeTruthy();
    expect(
      Array.from(view.container.querySelectorAll("[data-agent-chat-search-content]")).map(
        (element) => element.textContent,
      ),
    ).toEqual(["Earlier prompt", "A visible answer"]);
    expect(screen.getAllByRole("button", { name: "Fork" })).toHaveLength(2);
  });

  test("a saved preview renders its rows without actions, tool details, answers or annotation", () => {
    const message = {
      id: "assistant-1",
      role: "assistant" as const,
      content: "Saved answer",
      createdAt: "2025-01-01T00:00:00.000Z",
      parts: [{ type: "text" as const, content: "Saved answer" }],
    };
    const messageActions = mock(() => <button type="button">Fork</button>);
    const loadToolDetails = mock(async () => ({}) as never);
    const respondToAsyncQuestion = mock(async () => {});
    const props = {
      ...shellProps(),
      messages: [message],
      messageActions,
      loadToolDetails,
      respondToAsyncQuestion,
      onAddAnnotation: () => null,
      onUpdateAnnotationComment: () => {},
      annotationInteractionEnabled: true,
    };
    const view = renderInAppCommandScope(<NativeChatShell {...props} previewingTranscript />);
    expect(screen.getByText("Saved answer")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Fork" }) === null).toBe(true);
    expect(messageActions).not.toHaveBeenCalled();
    expect(lastVirtualizedMessageListProps?.inertRows).toBe(true);
    expect(lastVirtualizedMessageListProps?.annotation.enabled).toBe(false);
    // The list reads each inert row's text for assistive technology from here.
    expect(lastVirtualizedMessageListProps?.find.getSearchText(message)).toBe("Saved answer");

    view.rerender(<NativeChatShell {...props} />);
    expect(screen.getByRole("button", { name: "Fork" })).toBeTruthy();
    expect(lastVirtualizedMessageListProps?.inertRows).toBe(false);
    expect(lastVirtualizedMessageListProps?.annotation.enabled).toBe(true);
  });

  describe("connection states", () => {
    test("keeps cached transcript and composer visible while reconnecting", () => {
      renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Codex"
          connectionState="connecting"
          displayAvailable
          transcriptRefreshing
          messages={[
            {
              id: "assistant-1",
              role: "assistant",
              content: "Previously visible answer",
              createdAt: "2026-09-09T00:00:00.000Z",
              parts: [{ type: "text", content: "Previously visible answer" }],
            },
          ]}
        />,
      );

      expect(screen.getByText("Previously visible answer")).toBeTruthy();
      expect(screen.getByRole("textbox", { name: "Prompt" })).toBeTruthy();
      expect(screen.getByText("Refreshing Codex session…")).toBeTruthy();
      // The reconnect reads as a skeleton, not as a banner with a spinner.
      expect(
        screen.getByTestId("session-refresh-shimmer-transcript").getAttribute("data-active"),
      ).toBe("true");
      expect(screen.queryByTestId("compose-dock-notice") === null).toBe(true);
    });

    test("does not shimmer for an empty session whose transcript is already current", () => {
      // Session state may still be reconnecting after the transcript read has
      // authoritatively returned empty. That is a brand-new conversation, not
      // missing transcript history, so the dock must stay clean even though the
      // refresh flag is set.
      const { rerender } = renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Codex"
          centerCompose
          connectionState="connecting"
          displayAvailable
          transcriptRefreshing
          transcriptSettled
          onResumeClick={() => {}}
        />,
      );

      const dock = screen.getByTestId("compose-dock");
      expect(dock.className).toContain("top-1/2");
      expect(screen.queryByTestId("session-refresh-shimmer-pinned") === null).toBe(true);
      expect(screen.queryByText("Refreshing Codex session…") === null).toBe(true);
      // Exactly one reachable entry point, the centered one, throughout.
      expect(screen.getAllByRole("button", { name: /Resume session/ })).toHaveLength(1);

      rerender(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Codex"
          centerCompose
          connectionState="connecting"
          displayAvailable
          transcriptRefreshing
          onResumeClick={() => {}}
        />,
      );

      // A refresh with no settled transcript is exactly what the shimmer is
      // for, so the same flag stays visible until the read proves otherwise.
      expect(screen.getByTestId("session-refresh-shimmer-pinned")).toBeTruthy();
      expect(screen.getByText("Refreshing Codex session…")).toBeTruthy();
      expect(screen.getByTestId("compose-dock").className).toContain("top-1/2");
      expect(screen.getAllByRole("button", { name: /Resume session/ })).toHaveLength(1);

      rerender(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Codex"
          centerCompose
          connectionState="connected"
          displayAvailable
          transcriptSettled
          onResumeClick={() => {}}
        />,
      );

      expect(screen.getByTestId("compose-dock").className).toContain("top-1/2");
      expect(screen.getAllByRole("button", { name: /Resume session/ })).toHaveLength(1);
      expect(screen.queryByTestId("session-refresh-shimmer-pinned") === null).toBe(true);
      expect(screen.queryByText("Refreshing Codex session…") === null).toBe(true);
    });

    test("does not add and remove the refresh live region across successive background refreshes", () => {
      const { rerender, container } = renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Codex"
          connectionState="connected"
          displayAvailable
          messages={[
            {
              id: "assistant-1",
              role: "assistant",
              content: "Previously visible answer",
              createdAt: "2026-09-09T00:00:00.000Z",
              parts: [{ type: "text", content: "Previously visible answer" }],
            },
          ]}
        />,
      );

      const liveRegionCount = () =>
        container.querySelectorAll("span.sr-only[aria-live='polite']").length;
      const initialRegions = liveRegionCount();
      expect(screen.queryByRole("status") === null).toBe(true);

      for (let index = 0; index < 3; index += 1) {
        rerender(
          <NativeChatShell
            {...shellProps()}
            agentLabel="Codex"
            connectionState="connected"
            displayAvailable
            messages={[
              {
                id: "assistant-1",
                role: "assistant",
                content: "Previously visible answer",
                createdAt: "2026-09-09T00:00:00.000Z",
                parts: [{ type: "text", content: "Previously visible answer" }],
              },
            ]}
          />,
        );
        expect(liveRegionCount()).toBe(initialRegions);
        expect(screen.queryByRole("status") === null).toBe(true);
        expect(screen.queryByText("Refreshing Codex session…") === null).toBe(true);
      }
    });

    test("pins the shimmer to the dock when the centered layout hides the transcript", () => {
      renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Codex"
          centerCompose
          connectionState="connecting"
          displayAvailable
          transcriptRefreshing
        />,
      );

      // The centered layout fades the transcript to `opacity-0`, so the
      // transcript-end skeleton has nowhere to be seen.
      expect(
        screen.getByTestId("session-refresh-shimmer-transcript").getAttribute("data-active"),
      ).toBe("false");
      expect(screen.getByTestId("session-refresh-shimmer-pinned")).toBeTruthy();
      expect(screen.getByText("Refreshing Codex session…")).toBeTruthy();
    });

    test("pins the shimmer to the dock when the reader has scrolled away from the bottom", () => {
      const { rerender } = renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Codex"
          connectionState="connecting"
          displayAvailable
          transcriptRefreshing
          isAtBottom={false}
        />,
      );

      // The transcript footer is off screen, so the only visible indicator has
      // to be the one that travels with the dock.
      expect(screen.getByTestId("session-refresh-shimmer-pinned")).toBeTruthy();
      expect(
        screen.getByTestId("session-refresh-shimmer-transcript").getAttribute("data-active"),
      ).toBe("true");

      rerender(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Codex"
          connectionState="connecting"
          displayAvailable
          transcriptRefreshing
          isAtBottom
        />,
      );

      expect(screen.queryByTestId("session-refresh-shimmer-pinned") === null).toBe(true);
    });

    test("prefers the refresh shimmer over the desync banner it is already resolving", () => {
      const { rerender } = renderInAppCommandScope(
        <NativeChatShell {...shellProps()} agentLabel="Codex" centerCompose desynced />,
      );

      expect(screen.getByText(/Live updates disconnected/)).toBeTruthy();

      rerender(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Codex"
          centerCompose
          connectionState="connecting"
          displayAvailable
          transcriptRefreshing
          desynced
        />,
      );

      expect(screen.getByTestId("session-refresh-shimmer-pinned")).toBeTruthy();
      expect(screen.queryByText(/Live updates disconnected/) === null).toBe(true);
    });

    test("keeps the refresh live region mounted before the refresh begins", () => {
      const { container, rerender } = renderInAppCommandScope(
        <NativeChatShell {...shellProps()} agentLabel="Codex" displayAvailable />,
      );

      // An `aria-live` node created in the same commit as its text is usually
      // too late to be announced, so the region has to outlive the refresh.
      const regions = container.querySelectorAll("span.sr-only[aria-live='polite']");
      expect(regions.length).toBeGreaterThan(1);
      expect(screen.queryByRole("status") === null).toBe(true);

      rerender(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Codex"
          connectionState="connecting"
          displayAvailable
          transcriptRefreshing
        />,
      );

      expect(container.querySelectorAll("span.sr-only[aria-live='polite']")).toHaveLength(
        regions.length,
      );
      expect(screen.getByRole("status").textContent).toBe("Refreshing Codex session…");
    });

    test("waits on the connecting logo while a first session is created", () => {
      // `displayAvailable` is set, but there is nothing established behind it.
      // A composer that cannot send yet would present the tab as idle and
      // ready, and reconnect copy would name a session that never existed.
      const { container } = renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Cursor Agent"
          platform="cursor"
          connectionState="connecting"
          displayAvailable
          sessionEstablished={false}
        />,
      );

      expect(screen.getByRole("status").textContent).toBe("Connecting to Cursor Agent...");
      expect(container.querySelector("svg.agent-connecting-logo")).toBeTruthy();
      expect(screen.queryByTestId("compose-dock") === null).toBe(true);
      expect(screen.queryByText("Refreshing Cursor Agent session…") === null).toBe(true);
    });

    test("shows an establishing tab's own messages instead of the connecting logo", () => {
      renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Cursor Agent"
          platform="cursor"
          connectionState="connecting"
          displayAvailable
          sessionEstablished={false}
          messages={[
            {
              id: "optimistic-1",
              role: "user",
              content: "Review the current changes",
              createdAt: "2026-09-09T00:00:00.000Z",
              parts: [{ type: "text", content: "Review the current changes" }],
            },
          ]}
        />,
      );

      // Replacing conversation that is already on screen with a logo would be
      // a regression in the other direction.
      expect(screen.getByText("Review the current changes")).toBeTruthy();
      expect(screen.queryByText("Connecting to Cursor Agent...") === null).toBe(true);
      // Still no refresh copy: this session is being created, not refreshed.
      expect(screen.queryByText("Refreshing Cursor Agent session…") === null).toBe(true);
    });

    test("keeps cached transcript readable and exposes compact retry after an error", () => {
      const onRetry = mock(() => {});
      const { container } = renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          connectionState="error"
          displayAvailable
          errorMessage="bridge unavailable"
          onRetry={onRetry}
        />,
      );

      expect(screen.getByTestId("compose-dock")).toBeTruthy();
      expect(screen.getByText("bridge unavailable")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(onRetry).toHaveBeenCalledTimes(1);
      // The notice carries the failure alone now. A spinner here would claim a
      // reconnect is running when the only way forward is the Retry button.
      expect(container.querySelector(".animate-spin") === null).toBe(true);
      expect(screen.getByRole("alert")).toBeTruthy();
      expect(screen.queryByTestId("session-refresh-shimmer-pinned") === null).toBe(true);
    });

    test("shows a connecting screen instead of the transcript", () => {
      const { container } = renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Codex"
          platform="codex"
          connectionState="connecting"
        />,
      );

      const status = screen.getByRole("status");
      expect(status.textContent).toBe("Connecting to Codex...");
      expect(screen.queryByTestId("compose-dock") === null).toBe(true);
      expect(screen.queryByTestId("transcript-bottom-spacer") === null).toBe(true);
      const logo = container.querySelector("svg.agent-connecting-logo");
      expect(logo).toBeTruthy();
      expect(logo?.getAttribute("class")).toContain("h-16");
      expect(logo?.closest("[aria-hidden='true']")).toBeTruthy();
      expect(container.querySelector(".animate-spin") === null).toBe(true);
    });

    test("uses the selected platform logo while connecting", () => {
      const { container, rerender } = renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Grok Build"
          platform="grok"
          connectionState="connecting"
        />,
      );

      expect(container.querySelector("svg.agent-connecting-logo")?.getAttribute("viewBox")).toBe(
        "0 0 33 32",
      );

      rerender(
        <NativeChatShell
          {...shellProps()}
          agentLabel="Cursor Agent"
          platform="cursor"
          connectionState="connecting"
        />,
      );
      expect(container.querySelector("svg.agent-connecting-logo")?.getAttribute("viewBox")).toBe(
        "0 0 49 56",
      );
    });

    test("reports the failure reason and retries on demand", () => {
      const onRetry = mock(() => {});
      renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          connectionState="error"
          errorMessage="spawn ENOENT"
          onRetry={onRetry}
        />,
      );

      expect(screen.getByText("Connection failed")).toBeTruthy();
      expect(screen.getByText("spawn ENOENT")).toBeTruthy();
      expect(screen.queryByTestId("compose-dock") === null).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(onRetry).toHaveBeenCalledTimes(1);
    });

    test("falls back to a generic message when the error has no detail", () => {
      renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          agentLabel="OpenCode"
          connectionState="error"
          errorMessage={null}
        />,
      );

      expect(screen.getByText("Unable to connect to OpenCode")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Log/ }) === null).toBe(true);
    });

    test("toggles the server log on and off", () => {
      renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          connectionState="error"
          serverLog={"listening on 4242\nEADDRINUSE"}
        />,
      );

      expect(screen.queryByText(/EADDRINUSE/) === null).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Show log" }));
      expect(screen.getByText(/EADDRINUSE/)).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Hide log" }));
      expect(screen.queryByText(/EADDRINUSE/) === null).toBe(true);
    });

    test("says so rather than opening an empty log box", () => {
      // A whitespace-only log is truthy, so the toggle is offered; showing a
      // blank pane would read as a broken UI rather than an empty log.
      renderInAppCommandScope(
        <NativeChatShell {...shellProps()} connectionState="error" serverLog={"   \n  "} />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Show log" }));
      expect(screen.getByText("(empty log)")).toBeTruthy();
    });
  });

  describe("empty state", () => {
    test("uses the agent-specific default copy", () => {
      renderInAppCommandScope(<NativeChatShell {...shellProps()} agentLabel="Claude" />);
      expect(screen.getByText("No messages yet. Start a conversation with Claude!")).toBeTruthy();
    });

    test("prefers an explicit empty-state message", () => {
      renderInAppCommandScope(
        <NativeChatShell {...shellProps()} emptyStateMessage="Pick a session to get going." />,
      );

      expect(screen.getByText("Pick a session to get going.")).toBeTruthy();
      expect(screen.queryByText(/No messages yet/) === null).toBe(true);
    });

    test("suppresses the empty state while the composer is centered", () => {
      // The centered composer already is the empty state; a second one below it
      // would be duplicate copy.
      renderInAppCommandScope(<NativeChatShell {...shellProps()} centerCompose />);
      expect(screen.queryByText(/No messages yet/) === null).toBe(true);
    });

    test("offers Resume session from the empty transcript", () => {
      const onResumeClick = mock(() => {});
      renderInAppCommandScope(<NativeChatShell {...shellProps()} onResumeClick={onResumeClick} />);

      // The dock's copy is aria-hidden while docked, so this is the empty
      // state's button.
      fireEvent.click(screen.getByRole("button", { name: /Resume session/ }));
      expect(onResumeClick).toHaveBeenCalledTimes(1);
    });

    test("omits Resume session when there is nothing to resume", () => {
      renderInAppCommandScope(<NativeChatShell {...shellProps()} />);
      expect(screen.queryByText("Resume session") === null).toBe(true);
    });
  });

  describe("dock actions", () => {
    test("exposes Resume session only while the composer is centered", () => {
      const onResumeClick = mock(() => {});
      const { rerender } = renderInAppCommandScope(
        <NativeChatShell {...shellProps()} centerCompose onResumeClick={onResumeClick} />,
      );

      const dockButton = screen
        .getByTestId("compose-dock")
        .querySelector("button") as HTMLButtonElement;
      expect(dockButton.getAttribute("aria-hidden")).toBe("false");
      expect(dockButton.getAttribute("tabindex")).toBe("0");

      fireEvent.click(dockButton);
      expect(onResumeClick).toHaveBeenCalledTimes(1);

      rerender(
        <NativeChatShell {...shellProps()} centerCompose={false} onResumeClick={onResumeClick} />,
      );

      // Collapsed out of the docked layout, so it must leave the tab order too.
      expect(dockButton.getAttribute("aria-hidden")).toBe("true");
      expect(dockButton.getAttribute("tabindex")).toBe("-1");
    });

    test("renders the resume dialog outside the dock so its portal is not clipped", () => {
      renderInAppCommandScope(
        <NativeChatShell {...shellProps()} resumeDialog={<div data-testid="resume-dialog" />} />,
      );

      const dialog = screen.getByTestId("resume-dialog");
      expect(screen.getByTestId("compose-dock").contains(dialog)).toBe(false);
    });
  });

  describe("transcript footer", () => {
    test("shows the thinking indicator and the running elapsed time", () => {
      renderInAppCommandScope(
        <NativeChatShell {...shellProps()} agentLabel="Codex" isLoading elapsedSeconds={95} />,
      );

      expect(screen.getByRole("status").textContent).toBe("Codex is thinking...");
      expect(screen.getByText("1m 35s")).toBeTruthy();
    });

    test("prefers an explicit status label over the thinking indicator", () => {
      renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          isLoading
          statusLabel={<span>Stopping…</span>}
          elapsedSeconds={0}
        />,
      );

      expect(screen.getByText("Stopping…")).toBeTruthy();
      expect(screen.queryByRole("status") === null).toBe(true);
      // A zero elapsed reads as noise next to a status that just started.
      expect(screen.queryByText("0s") === null).toBe(true);
    });

    test("reports the completed duration once the turn ends", () => {
      const { rerender } = renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          isLoading
          elapsedSeconds={12}
          finalElapsedSeconds={12}
        />,
      );

      expect(screen.queryByText(/Completed in/) === null).toBe(true);

      rerender(
        <NativeChatShell
          {...shellProps()}
          isLoading={false}
          elapsedSeconds={null}
          finalElapsedSeconds={12}
        />,
      );

      expect(screen.getByText("Completed in 12s")).toBeTruthy();

      rerender(
        <NativeChatShell
          {...shellProps()}
          isLoading={false}
          elapsedSeconds={null}
          finalElapsedSeconds={4_200}
        />,
      );
      expect(screen.getByText("Completed in 1h 10m")).toBeTruthy();
      expect(screen.queryByRole("status") === null).toBe(true);
    });
  });

  describe("scroll affordance", () => {
    test("shows the shortcut after a one-pixel follow release inside Virtuoso's bottom band", () => {
      function FollowingShell() {
        const { isAtBottom, scrollToBottom, scrollProps, virtuosoRef } = useVirtuosoScrollState();
        return (
          <>
            <div data-testid="follow-scroller" ref={(el) => scrollProps.scrollerRef(el)} />
            <NativeChatShell
              {...shellProps()}
              isAtBottom={isAtBottom}
              scrollToBottom={scrollToBottom}
              scrollProps={scrollProps}
              virtuosoRef={virtuosoRef}
            />
          </>
        );
      }

      renderInAppCommandScope(<FollowingShell />);
      const scroller = screen.getByTestId("follow-scroller");
      Object.defineProperty(scroller, "scrollHeight", { value: 1000 });
      Object.defineProperty(scroller, "clientHeight", { value: 300 });
      scroller.scrollTop = 700;
      fireEvent.scroll(scroller);
      expect(
        screen.queryByRole("button", { name: "Scroll to bottom of conversation" }) === null,
      ).toBe(true);

      fireEvent.wheel(scroller, { deltaY: -1 });
      scroller.scrollTop = 699;
      fireEvent.scroll(scroller);
      expect(screen.getByRole("button", { name: "Scroll to bottom of conversation" })).toBeTruthy();

      scroller.scrollTop = 700;
      fireEvent.scroll(scroller);
      expect(
        screen.queryByRole("button", { name: "Scroll to bottom of conversation" }) === null,
      ).toBe(true);
    });

    test("offers a scroll-down shortcut only when scrolled away from the bottom", () => {
      const scrollToBottom = mock(() => {});
      const { rerender } = renderInAppCommandScope(
        <NativeChatShell {...shellProps()} isAtBottom scrollToBottom={scrollToBottom} />,
      );

      expect(screen.queryByText("Scroll down") === null).toBe(true);

      rerender(
        <NativeChatShell {...shellProps()} isAtBottom={false} scrollToBottom={scrollToBottom} />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Scroll to bottom of conversation" }));
      expect(scrollToBottom).toHaveBeenCalledTimes(1);
    });
  });

  describe("previous-message resolution", () => {
    const makeMessage = (
      id: string,
      role: "user" | "assistant",
      content: string,
    ): NativeMessage => ({
      id,
      role,
      content,
      createdAt: "2026-03-21T10:00:00.000Z",
      parts: role === "assistant" && content ? [{ type: "text", content }] : [],
    });

    test("renders attribution once and keeps the duration across an empty placeholder", () => {
      const messages: NativeMessage[] = [
        {
          ...makeMessage("user-1", "user", "Question"),
          createdAt: "2026-03-21T10:00:00.000Z",
        },
        {
          ...makeMessage("assistant-empty", "assistant", ""),
          createdAt: "2026-03-21T10:00:20.000Z",
          modelId: "gpt-5.6-sol",
        },
        {
          ...makeMessage("assistant-content", "assistant", "Answer"),
          createdAt: "2026-03-21T10:00:45.000Z",
          modelId: "gpt-5.6-sol",
        },
      ];
      renderInAppCommandScope(
        <NativeChatShell
          {...shellProps()}
          messages={messages}
          resolveModelLabel={() => "GPT 5.6 Sol"}
        />,
      );

      // Attribution lands once, on the content row, and the empty placeholder
      // has not swallowed the response duration.
      expect(screen.getAllByText("GPT 5.6 Sol")).toHaveLength(1);
      expect(screen.getByText(/responded in 45s/)).toBeTruthy();
    });

    test("forwards platform so Cursor agent rows hide reported tool counts", () => {
      const message: NativeMessage = {
        id: "assistant-cursor-task",
        role: "assistant",
        content: "",
        createdAt: "2026-03-21T10:00:00.000Z",
        parts: [
          {
            type: "task-group",
            content: "Task: Subagent task",
            task: {
              type: "tool-invocation",
              content: "Task: Subagent task",
              toolName: "task",
              toolTitle: "Task: Subagent task",
              toolState: "success",
              agentState: "finished",
              toolUseCount: 8,
              toolArgs: {
                description: "Summarize two docs",
                prompt: "Read the two docs.",
                subagent_type: "explore",
                durationMs: 1_240,
              },
            },
            childTools: [],
          },
        ],
      };

      const { rerender } = renderInAppCommandScope(
        <NativeChatShell {...shellProps()} platform="cursor" messages={[message]} />,
      );
      expect(screen.getByText("Summarize two docs (explore)")).toBeTruthy();
      expect(screen.getByText("1.2s")).toBeTruthy();
      expect(screen.queryByText("8 tool uses") === null).toBe(true);

      rerender(<NativeChatShell {...shellProps()} platform="claude" messages={[message]} />);
      expect(screen.getByText("8 tool uses")).toBeTruthy();
    });

    test("passes the resolver through to the list", () => {
      renderInAppCommandScope(<NativeChatShell {...shellProps()} messages={[]} />);

      expect(lastVirtualizedMessageListProps?.resolvePreviousMessage).toBe(
        findPreviousNativeMessage,
      );
    });
  });
});
