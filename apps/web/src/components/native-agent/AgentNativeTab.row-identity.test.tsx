/**
 * Transcript row identity while a turn streams (efficiency plan item 2004).
 *
 * The fixture transcript holds every derived row kind the tab builds: a peer
 * mail carrier, a goal turn, a `/subork` carrier, a Claude sub-agent launch
 * joined to a background task, an artifact, a settled sub-agent batch and the
 * goal's status. A streaming turn then changes
 * only its live row, batch by batch, while the session state is decoded fresh
 * each time (as a state poll does). Every row above the live one must keep the
 * object it had, so `memo(NativeMessage)` and the per-object caches below it
 * hold.
 *
 * Rows are counted the way `memo(NativeMessage)` decides to render: the list
 * stub calls the row renderer for every row on every render, as Virtuoso's
 * `itemContent` does, and counts a row only when the props its message card
 * receives differ shallowly from the ones that row last rendered with. The row
 * element is the shell's `MessageRenderBoundary`, whose child is a new element
 * on every call, so the probe looks inside it and resolves the row's actions
 * as the shell's renderer does before comparing. A React Profiler cannot
 * count this: it reports a commit for its subtree even when the memoised row
 * inside bails out.
 *
 * `ROW_IDENTITY_REPORT=1` prints the counters, the figures item 2004 records.
 */
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Profiler, type ComponentProps, type ReactNode } from "react";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { type AgentMailMessage } from "@orkestrator/protocol/agent-mail";
import { renderAgentMailCarrier } from "@orkestrator/protocol/agent-mail-carrier";
import { wrapSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
import { MailTile } from "@/components/chat/MailTile";
import { ArtifactPart } from "@/components/chat/rich/ArtifactPart";
import { renderGoalCarrier } from "@orkestrator/protocol/native-agent-goal";
import {
  renderSuborkRequestCarrier,
  type NativeAgentSuborkBatchView,
} from "@orkestrator/protocol/suborks";
import type { NativeAgentGoalView } from "@orkestrator/protocol/native-agent-goal";
import { artifactPartContent } from "@orkestrator/protocol/transcript-artifacts";
import type {
  NativeAgentSessionProjection,
  NativeAgentSessionStateUpdate,
  NativeAgentTabData,
} from "@orkestrator/protocol/native-agent";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { NativeMessage } from "@/lib/chat/native-message-types";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import { installFakeReadCoordinator, type FakeClock } from "@/lib/testing/read-coordinator";
import type { ClaudeBackgroundTask } from "@/lib/claude-types";
import { createNativeAgentSessionBackend } from "@/test/native-agent-session-backend";
import * as realBackend from "@/lib/backend";
import * as realPaneLayoutPersistence from "@/lib/pane-layout-persistence";
import * as realNativeComposeBarPaste from "@/hooks/useNativeComposeBarPaste";
import * as realVirtualizedMessageList from "@/components/chat/VirtualizedMessageList";
import { environmentStore } from "@/stores/environmentStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { nativeComposeStore } from "@/stores/nativeComposeStore";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { appCommandStore } from "@/test/app-command-store";
import { reportRenderCapture, resetRenderProbe } from "@/test/react-render-probe";
import { nativeChatRowMessage, resolveNativeChatRowProps } from "@/test/native-chat-row";
import {
  resetTranscriptPassCounters,
  transcriptPassCounters,
} from "@/lib/chat/transcript-pass-counters";

const realBackendSnapshot = { ...realBackend };
const realPaneLayoutPersistenceSnapshot = { ...realPaneLayoutPersistence };
const realNativeComposeBarPasteSnapshot = { ...realNativeComposeBarPaste };
const realVirtualizedMessageListSnapshot = { ...realVirtualizedMessageList };

const AT = "2026-12-05T10:00:00.000Z";
const LATER = "2026-12-05T10:05:00.000Z";

/** Renders per row key, and every row object each key was handed. */
const rowRenders = new Map<string, number>();
const rowObjects = new Map<string, NativeMessage[]>();
/** The props each row last rendered with: what `memo` compares against. */
const rowProps = new Map<string, Record<string, unknown>>();

type RenderMessage = (
  index: number,
  message: NativeMessage,
  previous: NativeMessage | null,
) => ReactNode;

function shallowEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) => Object.prototype.hasOwnProperty.call(b, key) && Object.is(a[key], b[key]),
  );
}

/** Records one row's render the way `memo(NativeMessage)` would decide it. */
function probeRow(rowKey: string, message: NativeMessage, element: ReactNode): void {
  const seen = rowObjects.get(rowKey) ?? [];
  if (seen.at(-1) !== message) seen.push(message);
  rowObjects.set(rowKey, seen);
  const row = nativeChatRowMessage(element);
  const props: Record<string, unknown> = row ? { ...resolveNativeChatRowProps(row.props) } : {};
  const previous = rowProps.get(rowKey);
  if (previous && shallowEqual(previous, props)) return;
  rowProps.set(rowKey, props);
  rowRenders.set(rowKey, (rowRenders.get(rowKey) ?? 0) + 1);
}

mock.module("@/hooks/useNativeComposeBarPaste", () => ({
  useNativeComposeBarPaste: () => {},
}));
mock.module("@/components/chat/VirtualizedMessageList", () => ({
  ...realVirtualizedMessageListSnapshot,
  // The real list renders only its viewport, which happy-dom does not have.
  VirtualizedMessageList: (props: {
    messages: NativeMessage[];
    computeItemKey: (index: number, message: NativeMessage) => string;
    renderMessage: RenderMessage;
    resolvePreviousMessage?: (
      messages: readonly NativeMessage[],
      index: number,
    ) => NativeMessage | null;
  }) => (
    <div data-testid="transcript">
      {props.messages.map((message, index) => {
        const rowKey = props.computeItemKey(index, message);
        const previous = props.resolvePreviousMessage
          ? props.resolvePreviousMessage(props.messages, index)
          : index > 0
            ? (props.messages[index - 1] ?? null)
            : null;
        const element = props.renderMessage(index, message, previous);
        probeRow(rowKey, message, element);
        return (
          <div key={rowKey} data-row-key={rowKey}>
            {element}
          </div>
        );
      })}
    </div>
  ),
}));

const MAIL = renderAgentMailCarrier({
  version: 1,
  id: "mail-1",
  threadId: "mail-1",
  requestId: "request-1",
  createdAt: AT,
  from: {
    kind: "node",
    nodeId: "node-1",
    nodeName: "mini",
    role: "coordinator",
    projectId: "project-1",
    environmentId: "coordinator:c:v",
    tabId: "coordinator-tab",
    title: "Project coordinator",
  },
  toEnvironmentId: "env-1",
  toTabId: "row-identity",
  toIncarnationId: "incarnation-1",
  subject: "Scope change",
  body: "Please also cover the parser.",
  bodyBytes: 29,
  trust: "same-project",
  injectDepth: 0,
  threadDepth: 0,
  placement: "injected",
  revision: 1,
} satisfies AgentMailMessage);

const GOAL = renderGoalCarrier({
  goalId: "goal-1",
  objective: "Make the build green",
  status: "active",
  providerSessionId: "claude-session",
  iterations: 2,
  maxIterations: 20,
  noProgressStreak: 0,
  setAt: AT,
  updatedAt: AT,
});

const ARTIFACT_REF = {
  schemaVersion: 1 as const,
  artifactId: "artifact-1",
  revision: 1,
  publicationId: "publication-1",
  kind: "mermaid" as const,
  title: "Flow",
  summary: "How a turn flows",
  provenance: { backendId: "backend-1", origin: "agent" as const },
};

function user(id: string, content: string): NativeMessage {
  return { id, role: "user", content, createdAt: AT, parts: [{ type: "text", content }] };
}

/** The settled rows, built once: the store keeps an unchanged row's object. */
const settledRows: NativeMessage[] = [
  user("row-start", "Start the review"),
  user("row-mail", MAIL),
  user("row-goal", GOAL),
  user("row-subork", renderSuborkRequestCarrier("check the parser")),
  {
    id: "row-agent",
    role: "assistant",
    content: "",
    createdAt: AT,
    parts: [
      {
        type: "tool-invocation",
        content: "",
        toolName: "Task",
        toolUseId: "toolu-agent",
        toolArgs: { description: "Review the parser", prompt: "Review it" },
        toolState: "success",
        createdAt: AT,
      },
    ],
  },
  {
    id: "row-artifact",
    role: "assistant",
    content: "",
    createdAt: AT,
    parts: [
      {
        type: "artifact",
        content: artifactPartContent(ARTIFACT_REF),
        artifact: ARTIFACT_REF,
        publishedAt: AT,
        conversationSequence: 1,
      },
    ],
  },
  user("row-prompt", "Now summarise it"),
];

const BACKGROUND_TASKS: ClaudeBackgroundTask[] = [
  {
    id: "task-1",
    toolUseId: "toolu-agent",
    description: "Review the parser",
    status: "completed",
    startedAt: Date.parse(AT),
    endedAt: Date.parse(AT) + 1_000,
  },
];

/** Session state: decoded afresh by every state read, so never the same object twice. */
const SUBORKS: NativeAgentSuborkBatchView[] = [
  {
    id: "batch-1",
    createdAt: AT,
    status: "settled",
    delivery: "sent",
    settledAt: AT,
    suborks: [
      {
        id: "a",
        name: "Parser review",
        agent: "codex",
        status: "finished",
        transcriptRevision: 1,
      },
    ],
  },
];
const GOAL_VIEW: NativeAgentGoalView = {
  goalId: "goal-1",
  objective: "Make the build green",
  status: "active",
  iterations: 2,
  maxIterations: 20,
  noProgressStreak: 0,
  setAt: AT,
  updatedAt: AT,
};

function liveRow(text: string): NativeMessage {
  return {
    id: "row-live",
    role: "assistant",
    content: text,
    createdAt: LATER,
    parts: [{ type: "text", content: text }],
  };
}

/** What the backend serves beyond the settled rows; reset before each test. */
let servedLive: NativeMessage | undefined;
let servedSuborks: NativeAgentSuborkBatchView[] | undefined = SUBORKS;
/** While set, the state domain cannot be read; the transcript still can. */
let stateOutage = false;

const STATE_UNAVAILABLE: NativeAgentSessionStateUpdate = {
  viewVersion: 1,
  status: "unavailable",
  retryable: true,
  error: "status endpoint timed out",
};

function projectionFor(agent: AgentPlatform): NativeAgentSessionProjection<NativeMessage> {
  return {
    platform: agent,
    environmentId: "env-1",
    sessionId: `${agent}-session`,
    connection: "connected",
    turn: { phase: "idle" },
    messages: servedLive ? [...settledRows, servedLive] : settledRows,
    interactions: [],
    composerControls: [],
    slashCommands: [],
    slashCommandCatalogue: { status: "ready", revision: 1, enhanced: true },
    composer: {
      models: [{ platform: agent, id: "model-a", label: "Model A" }],
      selectedModelId: "model-a",
      fastModeEnabled: false,
      fastModeAvailable: false,
      modes: [],
    },
    capabilities: {
      attachments: { files: true, images: true },
      queue: true,
      resume: false,
      fork: false,
      slashCommands: true,
      backgroundTasks: true,
      composer: { provider: true, model: true, reasoning: true, speed: true, mode: true },
      actions: { steer: true, goal: true },
    },
    backgroundTasks: BACKGROUND_TASKS,
    suborks: servedSuborks,
    goal: GOAL_VIEW,
    revision: 1,
    generation: "generation-1",
  } as NativeAgentSessionProjection<NativeMessage>;
}

const sessionBackend = createNativeAgentSessionBackend({
  readProjection: (input) => projectionFor(input.agent),
});
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentModelCatalog: async () => [],
  awaitBridgeReady: async () => ({ status: "ready" as const, port: 4099, authToken: "token" }),
  adoptNativeAgentSession: async (input: Record<string, unknown>) => ({ ...input }),
  ensureNativeAgentSession: async (input: {
    agent: string;
    logicalSessionKey: string;
    environmentId: string;
  }) => ({ ...input, providerSessionId: `${input.agent}-session` }),
  listNativeAgentResumableSessions: async () => [],
  getAgentHandoff: async () => null,
  deleteAgentHandoff: async () => true,
  getFileTree: async () => [],
  getLocalFileTree: async () => [],
  listUserCommands: async () => ({ commands: [] }),
  listHumanPrompts: async () => ({ prompts: [] }),
  ...sessionBackend.api,
  getNativeAgentSessionStateUpdate: async (
    input: Parameters<typeof sessionBackend.api.getNativeAgentSessionStateUpdate>[0],
  ) =>
    stateOutage ? STATE_UNAVAILABLE : sessionBackend.api.getNativeAgentSessionStateUpdate(input),
  getNativeAgentLiveUpdate: async (
    input: Parameters<typeof sessionBackend.api.getNativeAgentLiveUpdate>[0],
  ) => {
    const update = await sessionBackend.api.getNativeAgentLiveUpdate(input);
    return stateOutage ? { ...update, state: STATE_UNAVAILABLE } : update;
  },
  /** A three-message subork transcript, one message to a page. */
  getNativeAgentSuborkTranscript: async (input: { fromIndex?: number }) => ({
    status: "found" as const,
    messages: [liveRow(`Child message ${input.fromIndex ?? 0}`)],
    startIndex: input.fromIndex ?? 0,
    messageCount: 3,
    truncated: true as const,
  }),
  getComposeDraft: async () => null,
  saveComposeDraft: async (
    draftKey: string,
    ownerType: string,
    ownerId: string,
    value: unknown,
  ) => ({ draftKey, ownerType, ownerId, value, updatedAt: "", revision: 1 }),
  deleteComposeDraft: async () => {},
}));
mock.module("@/lib/pane-layout-persistence", () => ({
  ...realPaneLayoutPersistenceSnapshot,
  flushPaneLayoutNow: async () => {},
}));

// Spy on each memo component's real render function, so context and state
// updates within a card are counted even when the row props stay equal.
const renderMailTile = spyOn(
  MailTile as unknown as { type: (props: ComponentProps<typeof MailTile>) => ReactNode },
  "type",
);
const renderArtifactPart = spyOn(
  ArtifactPart as unknown as { type: (props: ComponentProps<typeof ArtifactPart>) => ReactNode },
  "type",
);

const { AgentNativeTab } = await import("./AgentNativeTab");

afterAll(() => {
  renderMailTile.mockRestore();
  renderArtifactPart.mockRestore();
  mock.module("@/lib/backend", () => realBackendSnapshot);
  mock.module("@/lib/pane-layout-persistence", () => realPaneLayoutPersistenceSnapshot);
  mock.module("@/hooks/useNativeComposeBarPaste", () => realNativeComposeBarPasteSnapshot);
  mock.module("@/components/chat/VirtualizedMessageList", () => realVirtualizedMessageListSnapshot);
});

const TAB: NativeAgentTabData = {
  platform: "claude",
  environmentId: "env-1",
  containerId: "container-1",
  sessionId: "claude-session",
  isLocal: false,
};

let commits = 0;

beforeEach(() => {
  servedLive = undefined;
  servedSuborks = SUBORKS;
  stateOutage = false;
  commits = 0;
  renderMailTile.mockClear();
  renderArtifactPart.mockClear();
  rowRenders.clear();
  rowObjects.clear();
  rowProps.clear();
  appCommandStore(environmentStore).setState({
    environments: [
      {
        id: "env-1",
        projectId: "project-1",
        name: "Row identity",
        order: 0,
        setupPhase: "ready",
      } as never,
    ],
  });
});

afterEach(() => {
  cleanup();
  resetReadCoordinatorForTests();
  appCommandStore(environmentStore).setState({ environments: [] });
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });
  appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

/** Lets pending reads land, until the tab has gone quiet. */
async function settle(): Promise<void> {
  let previous = -1;
  while (previous !== commits) {
    previous = commits;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

async function renderTab(): Promise<string> {
  renderInAppCommandScope(
    <Profiler id="native-tab" onRender={() => (commits += 1)}>
      <AgentNativeTab tabId="row-identity" data={TAB} isActive />
    </Profiler>,
  );
  await waitFor(() => expect(screen.getByText("Now summarise it")).toBeTruthy());
  await settle();
  const store = appCommandStore(nativeAgentProjectionStore).getState();
  const [sessionKey] = Array.from(store.projections.keys());
  expect(sessionKey).toBeDefined();
  return sessionKey!;
}

/**
 * One streamed batch: the transcript keeps every settled row object and
 * replaces the live one; the session state arrives decoded afresh.
 */
async function streamBatch(sessionKey: string, text: string, live = liveRow(text)): Promise<void> {
  await act(async () => {
    const store = appCommandStore(nativeAgentProjectionStore).getState();
    const current = store.projections.get(sessionKey)!;
    store.setProjection(sessionKey, {
      ...current,
      turn: { phase: "running", startedAt: Date.parse(LATER) },
      messages: [...settledRows, live],
      backgroundTasks: structuredClone(BACKGROUND_TASKS),
      suborks: structuredClone(SUBORKS),
      goal: structuredClone(GOAL_VIEW),
      revision: current.revision + 1,
    } as NativeAgentSessionProjection);
  });
}

const SUBORK_ROW = "subork-group-batch-1";
const RUNNING_SUBORKS: NativeAgentSuborkBatchView = {
  ...SUBORKS[0]!,
  status: "running",
  delivery: "waiting",
  settledAt: undefined,
};

/** The call's Stop, also while an open dialog hides the tab from the a11y tree. */
function stopButton(): HTMLElement | null {
  return screen.queryByRole("button", { name: "Stop these suborks", hidden: true });
}

/** The keys of the rows on screen now. `rowObjects` keeps every row ever drawn. */
function renderedRowKeys(): (string | null)[] {
  return Array.from(document.querySelectorAll("[data-row-key]"), (row) =>
    row.getAttribute("data-row-key"),
  );
}

/** Drives the tab's own polls until `assertion` holds. */
async function pollUntil(clock: FakeClock, assertion: () => void): Promise<void> {
  await waitFor(async () => {
    await act(() => clock.advance(1_500));
    assertion();
  });
}

const SETTLED_KEYS = [
  "row-start",
  "row-prompt",
  // Derived rows: their keys come from the tab, so they are found by prefix.
];

function keysExcept(live: string): string[] {
  return Array.from(rowRenders.keys()).filter((key) => key !== live);
}

test("the session state's suborks reach the transcript as a group row", async () => {
  // No store write here: the row has to come through the tab's own reads.
  await renderTab();
  // The rows on screen once the tab is quiet, not every row it ever drew.
  expect(renderedRowKeys()).toContain(SUBORK_ROW);
});

test("a subork group and its open transcript page outlive a failed state read", async () => {
  const { clock } = installFakeReadCoordinator();
  servedSuborks = [RUNNING_SUBORKS];
  await renderTab();
  expect(stopButton()).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^Parser review.*Open its transcript/ }));
  await screen.findByText(/messages 1–1 of 3/);
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  await screen.findByText(/messages 2–2 of 3/);
  const dialog = screen.getByRole("dialog");

  // The state read fails first, so the transcript that follows is applied
  // without authority. Stop leaving the running call shows the outage landed.
  stateOutage = true;
  await pollUntil(clock, () => expect(stopButton() === null).toBe(true));
  servedLive = liveRow("Newer work");
  await pollUntil(clock, () => expect(renderedRowKeys()).toContain("row-live"));
  expect(renderedRowKeys()).toContain(SUBORK_ROW);
  // The same dialog on the same page: a remounted one starts at the first.
  expect(screen.getByRole("dialog") === dialog).toBe(true);
  expect(within(dialog).getByText(/messages 2–2 of 3/)).toBeTruthy();

  stateOutage = false;
  servedSuborks = [{ ...SUBORKS[0]!, delivery: "stored" }];
  await pollUntil(clock, () => expect(screen.getByText(/did not wake the agent/)).toBeTruthy());
  expect(screen.getByRole("dialog") === dialog).toBe(true);
  expect(within(dialog).getByText(/messages 2–2 of 3/)).toBeTruthy();

  // Only a fresh state without the call takes it away.
  servedSuborks = undefined;
  await pollUntil(clock, () => expect(renderedRowKeys()).not.toContain(SUBORK_ROW));
  expect(screen.queryByRole("dialog") === null).toBe(true);
});

test("a running call offers Stop only while the session state is current", async () => {
  const { clock } = installFakeReadCoordinator();
  servedSuborks = [RUNNING_SUBORKS];
  await renderTab();
  expect(stopButton()).toBeTruthy();

  stateOutage = true;
  servedLive = liveRow("Newer work");
  await pollUntil(clock, () => expect(renderedRowKeys()).toContain("row-live"));
  expect(renderedRowKeys()).toContain(SUBORK_ROW);
  expect(stopButton() === null).toBe(true);

  stateOutage = false;
  await pollUntil(clock, () => expect(stopButton()).toBeTruthy());
});

test("a streaming turn keeps every settled derived row's object", async () => {
  const sessionKey = await renderTab();
  await streamBatch(sessionKey, "Summary:");
  await settle();
  const liveKey = Array.from(rowObjects.keys()).find((key) =>
    rowObjects.get(key)!.some((row) => row.id === "row-live"),
  )!;
  expect(liveKey).toBeDefined();
  for (const key of SETTLED_KEYS) expect(rowObjects.has(key)).toBe(true);
  const settledKeys = keysExcept(liveKey);
  // Mail, goal, sub-agent request, sub-agent card, artifact, sub-agent batch
  // and goal status rows are all on screen.
  expect(settledKeys.length).toBeGreaterThanOrEqual(9);

  const before = new Map(settledKeys.map((key) => [key, rowObjects.get(key)!.at(-1)]));
  const rendersBefore = new Map(settledKeys.map((key) => [key, rowRenders.get(key) ?? 0]));
  const objectsBefore = new Map(settledKeys.map((key) => [key, rowObjects.get(key)!.length]));
  const liveRendersBefore = rowRenders.get(liveKey) ?? 0;
  commits = 0;
  resetTranscriptPassCounters();
  resetRenderProbe();

  expect(renderMailTile.mock.calls.length).toBeGreaterThan(0);
  expect(renderArtifactPart.mock.calls.length).toBeGreaterThan(0);
  renderMailTile.mockClear();
  renderArtifactPart.mockClear();
  const batches = 10;
  for (let batch = 1; batch <= batches; batch++) {
    await streamBatch(sessionKey, `Summary:${" token".repeat(batch)}`);
  }

  const rerendered = settledKeys.filter(
    (key) => (rowRenders.get(key) ?? 0) !== rendersBefore.get(key),
  );
  const liveRenders = (rowRenders.get(liveKey) ?? 0) - liveRendersBefore;
  if (process.env.ROW_IDENTITY_REPORT === "1") {
    const settledRowRenders = settledKeys.reduce(
      (sum, key) => sum + (rowRenders.get(key) ?? 0) - rendersBefore.get(key)!,
      0,
    );
    process.stderr.write(
      `${JSON.stringify({
        batches,
        commits,
        settledRows: settledKeys.length,
        settledRowRenders,
        settledNewObjects: settledKeys.reduce(
          (sum, key) => sum + rowObjects.get(key)!.length - objectsBefore.get(key)!,
          0,
        ),
        liveRowRenders: liveRenders,
        rerendered,
        mailTileRenders: renderMailTile.mock.calls.length,
        artifactPartRenders: renderArtifactPart.mock.calls.length,
        ...transcriptPassCounters,
      })}\n`,
    );
  }

  // Efficiency 3002, capture 1
  // (`git show 57152c1e1:plans/efficiency/3002-react-compiler-decision.md`).
  reportRenderCapture("streaming-turn", {
    batches,
    commits,
    settledRowRenders: settledKeys.reduce(
      (sum, key) => sum + (rowRenders.get(key) ?? 0) - rendersBefore.get(key)!,
      0,
    ),
    liveRowRenders: liveRenders,
  });

  // The live row renders on every batch.
  expect(liveRenders).toBe(batches);
  expect(rowObjects.get(liveKey)!.at(-1)!.content).toBe(`Summary:${" token".repeat(batches)}`);
  // No settled row renders, and each keeps the object it had.
  expect(rerendered).toEqual([]);
  expect(renderMailTile).toHaveBeenCalledTimes(0);
  expect(renderArtifactPart).toHaveBeenCalledTimes(0);
  // Settled rows are split from the live tail (U-7): only the live row, a new
  // object each batch, is read for task facts and walked for pinned cards,
  // and no settled row is decorated again.
  expect(transcriptPassCounters.taskRowsScanned).toBe(batches);
  expect(transcriptPassCounters.taskRowsDecorated).toBe(0);
  expect(transcriptPassCounters.agentLaunchIndexVisits).toBe(0);
  expect(transcriptPassCounters.taskLaunchIndexVisits).toBe(0);
  expect(transcriptPassCounters.taskInputVisits).toBe(0);
  expect(transcriptPassCounters.pinRowsExtracted).toBe(batches);
  for (const key of settledKeys) expect(rowObjects.get(key)!.at(-1)).toBe(before.get(key));
});

test("a revised earlier row still renders while the live row streams", async () => {
  const sessionKey = await renderTab();
  await streamBatch(sessionKey, "Summary:");
  await settle();
  const rendersBefore = rowRenders.get("row-start") ?? 0;

  await act(async () => {
    const store = appCommandStore(nativeAgentProjectionStore).getState();
    const current = store.projections.get(sessionKey)!;
    const revised = user("row-start", "Start the review, revised");
    store.setProjection(sessionKey, {
      ...current,
      messages: [revised, ...settledRows.slice(1), liveRow("Summary: more")],
      revision: current.revision + 1,
    } as NativeAgentSessionProjection);
  });

  expect(screen.getByText("Start the review, revised")).toBeTruthy();
  expect(rowRenders.get("row-start")).toBe(rendersBefore + 1);
});

test("the native tab strips instructions before recognizing mail and collapses echoed deliveries", async () => {
  const sessionKey = await renderTab();
  const guidance = "Private guidance for the agent";
  await act(async () => {
    const store = appCommandStore(nativeAgentProjectionStore).getState();
    const current = store.projections.get(sessionKey)!;
    store.setProjection(sessionKey, {
      ...current,
      messages: [
        user("wrapped-mail", `${wrapSystemInstructions(guidance)}\n\n${MAIL}`),
        user("echoed-mail", MAIL),
        user("after-mail", "Continue the review"),
      ],
      revision: current.revision + 1,
    } as NativeAgentSessionProjection);
  });

  const transcript = screen.getByTestId("transcript");
  expect(transcript.querySelectorAll('[data-row-key="peer-mail-mail-1"]')).toHaveLength(1);
  expect(transcript.textContent).toContain("Scope change");
  expect(transcript.textContent).toContain("Continue the review");
  expect(transcript.textContent).not.toContain(guidance);
  expect(
    transcript.querySelectorAll('[data-row-key="wrapped-mail"], [data-row-key="echoed-mail"]'),
  ).toHaveLength(0);
});
