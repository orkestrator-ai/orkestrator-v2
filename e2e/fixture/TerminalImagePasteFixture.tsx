import { useState } from "react";
import { DndContext } from "@dnd-kit/core";
import "@xterm/xterm/css/xterm.css";
import type {
  CoordinatorConversation,
  CoordinatorSnapshot,
} from "@orkestrator/protocol/coordinator";
import { nativeAgentCapabilities } from "@orkestrator/protocol/native-agent";
import { ClaudeTmuxInteractiveTerminal } from "../../apps/web/src/components/claude/ClaudeTmuxInteractiveTerminal";
import { PaneTree } from "../../apps/web/src/components/pane-layout/PaneTree";
import { CoordinatorConversationPane } from "../../apps/web/src/components/projects/CoordinatorConversationPane";
import { TerminalPortalHost } from "../../apps/web/src/components/terminal/TerminalPortalHost";
import { useEnvironmentStore } from "../../apps/web/src/stores/environmentStore";
import { usePaneLayoutStore } from "../../apps/web/src/stores/paneLayoutStore";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";
import type { PaneLeaf, PaneSplit } from "../../apps/web/src/types/paneLayout";

const HOME_ID = "paste-home";
const WORKTREE = "/fixture/home";

declare global {
  interface Window {
    /** What the fixture backend was asked to do, and the clipboard the desktop API answers with. */
    imagePaste?: {
      /** Every image file written, by the command that wrote it. */
      saved: { command: string; path: string }[];
      /** Everything typed into a terminal, by its tab. */
      typed: Record<string, string>;
      /** The simulated clipboard behind Ctrl+V and the terminal's Paste menu item. */
      clipboard: { text: string; image: string | null };
    };
  }
}

const conversation: CoordinatorConversation = {
  id: "main",
  tabId: "coordinator-tab",
  logicalSessionKey: "paste-coordinator:main",
  agent: "codex",
  providerSessionId: "paste-session",
  title: "Coordinator",
  role: "main",
  createdAt: new Date(0).toISOString(),
  mailboxIncarnationId: "paste-mailbox",
};

const snapshot: CoordinatorSnapshot = {
  workspace: {
    version: 1,
    id: "paste-coordinator",
    projectId: "paste-project",
    executionPolicy: "coordinator-read-only",
    lifecycleState: "ready",
    conversations: [conversation],
    selectedConversationId: conversation.id,
    repositoryContextRevision: 1,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  },
  projectPath: WORKTREE,
  providerAvailability: { codex: { tier: "enforced", available: true, delegation: true } },
  controlMcp: { enabled: true, running: true, error: null },
  workflows: [],
};

const shell = (name: "left" | "right"): PaneLeaf => ({
  kind: "leaf",
  id: `${name}-pane`,
  tabs: [{ id: `${name}-shell`, type: "plain", displayTitle: `${name} shell` }],
  activeTabId: `${name}-shell`,
});

const root: PaneSplit = {
  kind: "split",
  id: "paste-split",
  direction: "horizontal",
  sizes: [50, 50],
  depth: 1,
  children: [shell("left"), shell("right")],
};

/** A connected local shell and Coordinator session, recording what reaches each. */
function installBackend() {
  const record: NonNullable<Window["imagePaste"]> = {
    saved: [],
    typed: {},
    clipboard: { text: "", image: null },
  };
  window.imagePaste = record;
  const type = (tabId: string, data: unknown) => {
    record.typed[tabId] = (record.typed[tabId] ?? "") + String(data);
  };
  const save = (command: string, path: string) => {
    record.saved.push({ command, path });
    return path;
  };
  appCommandStore(useEnvironmentStore.def).setState({
    environments: [
      {
        id: HOME_ID,
        projectId: "paste-project",
        name: "Home",
        order: 0,
        environmentType: "local",
        worktreePath: WORKTREE,
        projectHome: true,
        status: "running",
        setupPhase: "ready",
      } as never,
    ],
  });
  appCommandStore(usePaneLayoutStore.def).setState({
    activeEnvironmentId: HOME_ID,
    hydration: new Map([[HOME_ID, "done"]]),
    environments: new Map([[HOME_ID, { containerId: null, activePaneId: "left-pane", root }]]),
  });
  window.orkestrator = {
    ...window.orkestrator!,
    listen: () => () => {},
    clipboard: {
      ...window.orkestrator?.clipboard,
      readText: async () => record.clipboard.text,
      readImage: async () =>
        record.clipboard.image ? { width: 1, height: 1, dataUrl: record.clipboard.image } : null,
    },
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      const input = { ...args, ...(args?.input as Record<string, unknown> | undefined) };
      const sessionId = String(input.sessionId ?? "");
      const identity = {
        backendInstanceId: "paste-fixture",
        environmentId: input.environmentId,
        platform: "codex",
        logicalSessionKey: input.logicalSessionKey,
        providerSessionId: conversation.providerSessionId,
        sourceGeneration: "generation-1",
      };
      const answer = (value: unknown) => value as T;
      switch (command) {
        case "create_local_terminal_session":
          // The terminal key ends in the tab id, which names the session here.
          return answer({
            sessionId: String(input.terminalKey).includes("right-shell")
              ? "right-shell"
              : "left-shell",
            created: true,
            bootstrapped: true,
          });
        case "start_local_terminal_session":
        case "terminal_snapshot_applied":
          return answer(undefined);
        case "get_terminal_output_snapshot":
          return answer({ mode: "full", output: "$ ", revision: 1, generation: 1 });
        case "get_terminal_state_snapshot":
          return answer(null);
        case "get_terminal_session":
          return answer({ id: sessionId, running: true });
        case "local_terminal_write":
          type(sessionId, input.data);
          return answer(true);
        case "claude_tmux_create_interactive_terminal":
          return answer("tmux");
        case "claude_tmux_renew_interactive_terminal":
          return answer({ renewed: true });
        case "claude_tmux_write_interactive_terminal":
          type("tmux", input.data);
          return answer(undefined);
        case "claude_tmux_start_interactive_terminal":
        case "claude_tmux_resize_interactive_terminal":
        case "claude_tmux_detach_interactive_terminal":
          return answer(undefined);
        case "write_local_file":
          return answer(save(command, `${String(input.worktreePath)}/${String(input.filePath)}`));
        case "write_coordinator_attachment":
          return answer(save(command, `/fixture/attachments/${String(input.filename)}`));
        case "adopt_native_agent_session":
          return answer({});
        case "get_native_agent_session_state_update":
          return answer({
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
          });
        case "get_native_agent_transcript_update":
          return answer({
            viewVersion: 1,
            status: "snapshot",
            token: "transcript-1",
            value: {
              identity,
              freshness: "current",
              messages: [],
              historyEpoch: "epoch-1",
              historyComplete: true,
            },
          });
        case "get_native_agent_discovery_update":
          return answer({
            viewVersion: 1,
            status: "snapshot",
            token: "discovery-1",
            value: { identity, sections: {} },
          });
        case "get_native_agent_model_catalog":
          return answer([]);
        case "get_compose_draft":
          return answer(null);
        case "save_compose_draft":
          return answer({ revision: 1, value: args?.value });
        default:
          return new Promise<T>(() => {});
      }
    },
  } as Window["orkestrator"];
}

/**
 * A project's page as `WorkspaceContent` stacks it: Home with two connected
 * shells side by side, which stays mounted and active but invisible while the
 * real Coordinator conversation covers it. `?tmux` shows Claude's interactive
 * tmux terminal instead. Both have a text field of their own above them.
 */
export function TerminalImagePasteFixture() {
  useState(installBackend);
  const [coordinator, setCoordinator] = useState(false);
  const node = usePaneLayoutStore((state) => state.environments.get(HOME_ID)?.root);
  if (!node) return null;
  const tmux = new URLSearchParams(window.location.search).has("tmux");
  return (
    <main className="flex h-screen w-screen flex-col bg-background text-foreground">
      <div className="flex h-10 shrink-0 items-center gap-2 px-3 text-xs">
        <button onClick={() => setCoordinator(false)}>Home</button>
        <button onClick={() => setCoordinator(true)}>Coordinator</button>
        <input aria-label="Other field" />
      </div>
      <div className="relative min-h-0 flex-1">
        {tmux ? (
          <ClaudeTmuxInteractiveTerminal
            tabId="tmux"
            environmentId={HOME_ID}
            worktreePath={WORKTREE}
            isActive
          />
        ) : (
          <div className={`absolute inset-0 z-10 ${coordinator ? "invisible" : ""}`}>
            <DndContext>
              <PaneTree node={node} containerId={null} environmentId={HOME_ID} isActive />
              <TerminalPortalHost containerId={null} environmentId={HOME_ID} />
            </DndContext>
          </div>
        )}
        {coordinator && (
          <div className="absolute inset-0 z-20 bg-background">
            <CoordinatorConversationPane
              conversation={conversation}
              paneFocused
              hostsPanelNotices
              projectId="paste-project"
              snapshot={snapshot}
              availablePlatforms={["codex"]}
              platformNotes={{}}
              platformBadges={{}}
              launch={undefined}
              claimLaunch={() => false}
              clearLaunchError={() => {}}
              settleLaunch={() => {}}
              startConversation={async () => {}}
              confirmUpstreamMerge={async () => undefined}
              conversationBusy={false}
              newConversationLabel="New conversation"
              onCreateConversation={() => {}}
              onRetry={() => {}}
              onRetryConversation={() => {}}
              onCloseConversation={() => {}}
              onClearStandingInstruction={() => {}}
            />
          </div>
        )}
      </div>
    </main>
  );
}
