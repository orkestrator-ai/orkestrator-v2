import { useState } from "react";
import { DndContext } from "@dnd-kit/core";
import "@xterm/xterm/css/xterm.css";
import {
  nativeAgentCapabilities,
  type NativeAgentSessionStateUpdate,
  type NativeAgentViewIdentity,
} from "@orkestrator/protocol/native-agent";
import { AppShell } from "../../apps/web/src/components/layout/AppShell";
import { TooltipProvider } from "../../apps/web/src/components/ui/tooltip";
import { TerminalProvider } from "../../apps/web/src/contexts";
import { DockerAvailabilityProvider } from "../../apps/web/src/contexts/DockerAvailabilityContext";
import { PaneTree } from "../../apps/web/src/components/pane-layout/PaneTree";
import { TerminalPortalHost } from "../../apps/web/src/components/terminal/TerminalPortalHost";
import { createXtermTerminal } from "../../apps/web/src/lib/terminal-xterm";
import { useAlertsStore } from "../../apps/web/src/stores/alertsStore";
import { useEnvironmentStore } from "../../apps/web/src/stores/environmentStore";
import { usePaneLayoutStore } from "../../apps/web/src/stores/paneLayoutStore";
import {
  commandTerminalPortalNodeId,
  useTerminalPortalStore,
} from "../../apps/web/src/stores/terminalPortalStore";
import type { PaneSplit } from "../../apps/web/src/types/paneLayout";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";

const ENVIRONMENT_ID = "breakpoint-environment";
const TERMINAL_TAB_ID = "breakpoint-terminal";
const AGENT_TAB_ID = "breakpoint-agent";

/** With `?agents`: a second Codex tab in place of the shell, finished and not yet looked at. */
const FINISHED_TAB_ID = "breakpoint-finished";
const twoAgents = new URLSearchParams(window.location.search).has("agents");

const identityOf = (tabId: string): NativeAgentViewIdentity => ({
  backendInstanceId: "breakpoint-fixture",
  environmentId: ENVIRONMENT_ID,
  platform: "codex",
  logicalSessionKey: `env-${ENVIRONMENT_ID}:${tabId}`,
  providerSessionId: tabId === AGENT_TAB_ID ? "breakpoint-session" : "finished-session",
  sourceGeneration: "generation-1",
});
const identity = identityOf(AGENT_TAB_ID);

const root: PaneSplit = {
  kind: "split",
  id: "breakpoint-split",
  direction: "horizontal",
  sizes: [50, 50],
  depth: 1,
  children: [
    twoAgents
      ? {
          kind: "leaf",
          id: "finished-pane",
          tabs: [
            {
              id: FINISHED_TAB_ID,
              type: "agent-native",
              displayTitle: "Codex 2",
              nativeAgentData: {
                platform: "codex",
                environmentId: ENVIRONMENT_ID,
                sessionId: identityOf(FINISHED_TAB_ID).providerSessionId,
                isLocal: true,
              },
            },
          ],
          activeTabId: FINISHED_TAB_ID,
        }
      : {
          kind: "leaf",
          id: "terminal-pane",
          tabs: [
            { id: TERMINAL_TAB_ID, type: "plain", displayTitle: "Shell" },
            ...(new URLSearchParams(window.location.search).has("keyboard")
              ? [{ id: "spare-terminal", type: "plain" as const, displayTitle: "Spare shell" }]
              : []),
          ],
          activeTabId: TERMINAL_TAB_ID,
        },
    {
      kind: "leaf",
      id: "agent-pane",
      tabs: [
        {
          id: AGENT_TAB_ID,
          type: "agent-native",
          displayTitle: "Codex",
          nativeAgentData: {
            platform: new URLSearchParams(window.location.search).has("unassigned")
              ? undefined
              : "codex",
            environmentId: ENVIRONMENT_ID,
            sessionId: new URLSearchParams(window.location.search).has("unassigned")
              ? undefined
              : identity.providerSessionId,
            isLocal: true,
          },
        },
      ],
      activeTabId: AGENT_TAB_ID,
    },
  ],
};

declare global {
  interface Window {
    /** Commands the fixture backend left pending, for diagnosing a stuck pane. */
    paneBreakpointPendingCommands?: string[];
    setBreakpointEnvironmentVisible?: (visible: boolean) => void;
    /** Writes into the shell pane's real xterm instance. */
    writeBreakpointTerminal?: (text: string) => Promise<void>;
    /** Scrolls the shell pane's terminal so a given buffer line is at the top. */
    scrollBreakpointTerminal?: (line: number) => void;
    /** Where the shell pane's terminal is scrolled, and what its scrollback holds. */
    breakpointTerminalState?: () => {
      cols: number;
      rows: number;
      viewportY: number;
      baseY: number;
      firstLine: string;
      lastLine: string;
    } | null;
    /**
     * The size a terminal fits to in the shell pane once the bundled font has
     * loaded. The shell's own terminal opens in a fallback font with other cell
     * sizes and is refitted when the font arrives, so wait for it to reach this
     * size before recording one.
     */
    fittedBreakpointTerminalSize?: () => Promise<{ cols: number; rows: number }>;
    /** Empties `breakpointTerminalResizes` and records the shell terminal's resizes there. */
    recordBreakpointTerminalResizes?: () => void;
    /** Every size the shell terminal took since recording began, in order. */
    breakpointTerminalResizes?: { cols: number; rows: number }[];
  }
}

/** Long enough to scroll in either layout; short lines, so the width does not rewrap them. */
const transcript = Array.from({ length: 60 }, (_, index) => {
  const content = `Transcript message ${index}.`;
  return {
    id: `message-${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
    content,
    createdAt: "2026-10-16T00:00:00.000Z",
    parts: [{ type: "text", content }],
  };
});

function sessionSnapshot(identity: NativeAgentViewIdentity): NativeAgentSessionStateUpdate {
  return {
    viewVersion: 1,
    status: "snapshot",
    token: "state-1",
    value: {
      identity,
      connection: "connected",
      turn: { phase: "idle" },
      interactions: [],
      composerControls: [],
      capabilities: nativeAgentCapabilities("codex"),
      notices: [],
    },
  };
}

/**
 * Answers what the native agent tab asks for and leaves the terminal's session
 * requests pending. The terminal still opens its real xterm instance; the
 * fixture writes output into it directly instead of through a PTY.
 */
function installBackend() {
  const pending: string[] = [];
  window.paneBreakpointPendingCommands = pending;
  const drafts = new Map<string, unknown>();
  if (twoAgents)
    useAlertsStore.getState().reconcile(
      () => true,
      [
        {
          nodeId: null,
          title: "Agent finished",
          subtitle: "Breakpoint fixture",
          target: {
            kind: "finished",
            projectId: "breakpoint-project",
            environmentId: ENVIRONMENT_ID,
            tabId: FINISHED_TAB_ID,
            finishedAt: "2026-10-16T00:00:00.000Z",
          },
        },
      ],
    );
  appCommandStore(useEnvironmentStore.def).setState({
    environments: [
      {
        id: ENVIRONMENT_ID,
        projectId: "breakpoint-project",
        name: "Breakpoint fixture",
        order: 0,
        environmentType: "local",
        worktreePath: "/fixture/breakpoint",
        status: "running",
        setupPhase: "ready",
      } as never,
    ],
  });
  appCommandStore(usePaneLayoutStore.def).setState({
    activeEnvironmentId: ENVIRONMENT_ID,
    hydration: new Map([[ENVIRONMENT_ID, "done"]]),
    environments: new Map([
      [ENVIRONMENT_ID, { containerId: null, activePaneId: "agent-pane", root }],
    ]),
  });
  window.orkestrator = {
    ...window.orkestrator!,
    listen: () => () => {},
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      let result: unknown;
      // Commands name their session flat or under `input`.
      const input = { ...args, ...(args?.input as Record<string, unknown> | undefined) };
      const viewed = String(input.logicalSessionKey).endsWith(`:${FINISHED_TAB_ID}`)
        ? identityOf(FINISHED_TAB_ID)
        : identity;
      switch (command) {
        case "adopt_native_agent_session":
          result = {};
          break;
        case "get_native_agent_session_state_update":
          result = sessionSnapshot(viewed);
          break;
        case "get_native_agent_transcript_update":
          result = {
            viewVersion: 1,
            status: "snapshot",
            token: "transcript-1",
            value: {
              identity: viewed,
              freshness: "current",
              messages: transcript,
              historyEpoch: "epoch-1",
              historyComplete: true,
            },
          };
          break;
        case "get_native_agent_discovery_update":
          result = {
            viewVersion: 1,
            status: "snapshot",
            token: "discovery-1",
            value: { identity: viewed, sections: {} },
          };
          break;
        case "dispatch_native_agent_intent":
          result = { outcome: "accepted", requestId: input.requestId };
          break;
        case "get_compose_draft":
          result = drafts.get(String(args?.draftKey)) ?? null;
          break;
        case "save_compose_draft":
          result = { revision: 1, value: args?.value };
          drafts.set(String(args?.draftKey), result);
          break;
        case "delete_compose_draft":
          drafts.delete(String(args?.draftKey));
          break;
        case "get_native_agent_model_catalog":
          result = [];
          break;
        case "get_file_tree":
        case "get_local_file_tree":
          // A conditional read (knownDigest) answers the envelope, as every backend does.
          result =
            args?.knownDigest === undefined ? [] : { unchanged: false, digest: "", value: [] };
          break;
        // The agent information panel names the session's account.
        case "get_native_agent_session_account":
          result = null;
          break;
        case "list_agent_accounts":
          result = { accounts: [], active: { claude: "default", codex: "default" } };
          break;
        case "get_native_agent_auth_status":
          result = { authenticated: true };
          break;
        default:
          pending.push(command);
          return new Promise<T>(() => {});
      }
      return result as T;
    },
  } as Window["orkestrator"];

  const terminal = () =>
    useTerminalPortalStore
      .getState()
      .getTerminal(commandTerminalPortalNodeId(), ENVIRONMENT_ID, TERMINAL_TAB_ID)?.terminal;
  window.setBreakpointEnvironmentVisible = (visible) => {
    appCommandStore(usePaneLayoutStore.def).setState({
      activeEnvironmentId: visible ? ENVIRONMENT_ID : "other-environment",
    });
  };
  window.writeBreakpointTerminal = (text) =>
    new Promise((resolve, reject) => {
      const instance = terminal();
      if (!instance) reject(new Error("The shell pane has no terminal yet"));
      else instance.write(text, resolve);
    });
  window.scrollBreakpointTerminal = (line) => terminal()?.scrollToLine(line);
  window.fittedBreakpointTerminalSize = async () => {
    const instance = terminal();
    const pane = instance?.element?.parentElement;
    if (!instance || !pane) throw new Error("The shell pane has no open terminal yet");
    const { fontFamily, fontSize } = instance.options;
    await Promise.all(
      [400, 700].map(async (weight) =>
        document.fonts.load(`${weight} ${fontSize}px ${fontFamily}`),
      ),
    );
    // Measured by a second terminal over the first, so a shell terminal that
    // was not remeasured or refitted differs from it. Gone before it can paint.
    const reference = createXtermTerminal({ fontSize }, instance.options.scrollback, {
      environmentId: ENVIRONMENT_ID,
      tabId: "breakpoint-reference",
    });
    const host = document.createElement("div");
    host.style.cssText = "position: absolute; inset: 0";
    pane.append(host);
    try {
      reference.terminal.options.fontFamily = fontFamily;
      reference.terminal.open(host);
      reference.fitAddon.fit();
      return { cols: reference.terminal.cols, rows: reference.terminal.rows };
    } finally {
      reference.terminal.dispose();
      host.remove();
    }
  };
  let resizeRecorder: { dispose(): void } | undefined;
  window.recordBreakpointTerminalResizes = () => {
    const instance = terminal();
    if (!instance) throw new Error("The shell pane has no terminal yet");
    resizeRecorder?.dispose();
    const resizes: { cols: number; rows: number }[] = [];
    window.breakpointTerminalResizes = resizes;
    resizeRecorder = instance.onResize(({ cols, rows }) => resizes.push({ cols, rows }));
  };
  window.breakpointTerminalState = () => {
    const instance = terminal();
    const buffer = instance?.buffer.active;
    if (!instance || !buffer) return null;
    const line = (index: number) => buffer.getLine(index)?.translateToString(true) ?? "";
    let last = buffer.length - 1;
    while (last > 0 && line(last) === "") last -= 1;
    return {
      cols: instance.cols,
      rows: instance.rows,
      viewportY: buffer.viewportY,
      baseY: buffer.baseY,
      firstLine: line(0),
      lastLine: line(last),
    };
  };
}

/**
 * An environment's real pane tree, composed as `TerminalContainer` composes it:
 * a shell pane served by the terminal portal host beside a native Codex pane.
 *
 * With `?agents` a second Codex tab, with finished work in the alerts, takes
 * the shell's place.
 *
 * With `?shell=app` it renders inside the real `AppShell`, as the app does, so
 * a breakpoint crossing moves the shell's content host between its layouts at
 * the same time as the pane tree moves its own pane hosts.
 */
export function PaneBreakpointFixture() {
  useState(installBackend);
  const node = usePaneLayoutStore((state) => state.environments.get(ENVIRONMENT_ID)?.root);
  if (!node) return null;
  const panes = (
    <div className="relative h-full min-h-0 flex-1 overflow-hidden bg-background">
      <DndContext>
        <PaneTree node={node} containerId={null} environmentId={ENVIRONMENT_ID} isActive />
        <TerminalPortalHost containerId={null} environmentId={ENVIRONMENT_ID} />
      </DndContext>
    </div>
  );
  if (new URLSearchParams(window.location.search).get("shell") === "app") {
    return (
      <div className="h-screen w-screen bg-background text-foreground">
        <TooltipProvider>
          <TerminalProvider>
            <DockerAvailabilityProvider available={false}>
              <AppShell>{panes}</AppShell>
            </DockerAvailabilityProvider>
          </TerminalProvider>
        </TooltipProvider>
      </div>
    );
  }
  return (
    <main className="flex h-screen w-screen flex-col bg-background text-foreground">{panes}</main>
  );
}
