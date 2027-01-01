import { AllFilesView } from "../../apps/web/src/components/files-panel/AllFilesView";
import { FileSyncAcrossMachinesProvider } from "../../apps/web/src/components/files-panel/file-sync/FileSyncContext";
import { FederationProvider } from "../../apps/web/src/components/federation/FederationProvider";
import { ScrollArea } from "../../apps/web/src/components/ui/scroll-area";
import { TerminalProvider } from "../../apps/web/src/contexts/TerminalContext";
import type { FileNode } from "../../apps/web/src/lib/backend";
import { useFilesPanelStore } from "../../apps/web/src/stores/filesPanelStore";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";

/*
 * Fixture text only: placeholder values, never a real `.env`.
 */
const SOURCE = [
  "DATABASE_URL=postgres://localhost:5432/app",
  "API_BASE_URL=https://api.example.test",
  "FEATURE_SEARCH=true",
  "FEATURE_EXPORT=true",
  "LOG_LEVEL=info",
  "",
].join("\n");
const BUILD_BOX = [
  "DATABASE_URL=postgres://localhost:5432/app",
  "API_BASE_URL=https://staging.example.test",
  "FEATURE_SEARCH=false",
  "LOG_LEVEL=info",
  "",
].join("\n");

const tree: FileNode[] = [
  { name: "src", path: "src", isDirectory: true, children: [] },
  { name: ".env", path: ".env", isDirectory: false },
  { name: "README.md", path: "README.md", isDirectory: false },
  { name: "package.json", path: "package.json", isDirectory: false },
];

function node(nodeId: string, displayName: string, colorToken: string, available = true) {
  return {
    nodeId,
    view: {
      displayName,
      colorToken,
      connection: { state: available ? "connected" : "unavailable", lastError: null },
    },
    available,
    freshness: "current",
    loadedAt: 0,
    truncated: false,
    lastError: null,
    projects: [],
    environments: [],
  };
}

declare global {
  interface Window {
    /** What the fixture's fake command node was asked to sync, for the spec. */
    __fileSyncCalls?: Array<{ command: string; args: Record<string, unknown> }>;
  }
}

/**
 * `?machines=none`: a machine with nothing attached (the menu item is not
 * offered). Otherwise a command node with two attachable machines, one that
 * needs an update and one that is offline. `?source=missing`: the file is gone
 * on this machine. `?source=changing`: it changes between two comparisons.
 */
export function installFileSyncFixture() {
  const params = new URLSearchParams(window.location.search);
  const none = params.get("machines") === "none";
  const source = params.get("source");
  let comparisons = 0;
  appCommandStore(useFilesPanelStore.def).setState({
    changes: [],
    expandedFolders: [],
    isLoadingTree: false,
    fileTree: tree,
  });
  window.__fileSyncCalls = [];
  window.orkestrator = {
    invoke: async (command: string, args: Record<string, unknown> = {}) => {
      window.__fileSyncCalls!.push({ command, args });
      switch (command) {
        case "get_node_summaries":
          return {
            selfId: "bk_desk",
            nodes: none
              ? []
              : [
                  node("bk_build", "Build box", "teal"),
                  node("bk_laptop", "Laptop", "violet"),
                  node("bk_old", "Old box", "amber"),
                  node("bk_spare", "Spare", "rose", false),
                ],
          };
        case "get_file_sync_machines":
          return {
            source: {
              nodeId: "bk_desk",
              nodeName: "Desk",
              path: ".env",
              projectName: "site",
              exists: source !== "missing",
            },
            ...(source === "missing" ? { unavailableReason: ".env is not a file here." } : {}),
            machines: [
              { nodeId: "bk_build", nodeName: "Build box", projectId: "p-build" },
              { nodeId: "bk_laptop", nodeName: "Laptop", projectId: "p-laptop" },
              {
                nodeId: "bk_old",
                nodeName: "Old box",
                projectId: "p-old",
                needsUpdate: true,
                unavailableReason: "Update Orkestrator on Old box to sync files to it.",
              },
              {
                nodeId: "bk_spare",
                nodeName: "Spare",
                projectId: null,
                unavailableReason: "Spare is not connected.",
              },
            ],
          };
        case "compare_file_across_machines":
          return {
            sourceFingerprint: source === "changing" ? `src-${++comparisons}` : "src",
            comparisons: (args.nodeIds as string[]).map((nodeId) =>
              nodeId === "bk_build"
                ? { nodeId, status: "text", added: 3, removed: 2, fingerprint: "f-build" }
                : { nodeId, status: "new", added: 5, fingerprint: "absent" },
            ),
          };
        case "read_file_sync_diff":
          return {
            nodeId: args.nodeId,
            path: ".env",
            target: args.nodeId === "bk_build" ? BUILD_BOX : "",
            source: SOURCE,
          };
        case "sync_file_to_machines":
          return {
            results: (args.targets as Array<{ nodeId: string }>).map(({ nodeId }) =>
              nodeId === "bk_build"
                ? { nodeId, outcome: "written" }
                : { nodeId, outcome: "created" },
            ),
          };
        default:
          return null;
      }
    },
    listen: () => () => undefined,
  } as unknown as Window["orkestrator"];
}

/** The files panel's All files list on a command node, with file sync offered. */
export function FileSyncFixture() {
  const create = async (parentDirectory: string, name: string) =>
    parentDirectory === "." ? name : `${parentDirectory}/${name}`;
  return (
    <FederationProvider>
      <TerminalProvider>
        <main className="h-screen bg-background text-foreground">
          <div className="flex h-full w-80 flex-col bg-zinc-900" data-testid="files-pane">
            <div className="h-10 shrink-0 border-b border-border" />
            <ScrollArea className="min-h-0 flex-1">
              <FileSyncAcrossMachinesProvider
                role="command"
                nodeId="bk_desk"
                scope={{ environmentId: "env-1" }}
              >
                <AllFilesView
                  onReveal={() => undefined}
                  onMove={() => undefined}
                  onCreateFile={create}
                  onCreateFolder={create}
                />
              </FileSyncAcrossMachinesProvider>
            </ScrollArea>
          </div>
        </main>
      </TerminalProvider>
    </FederationProvider>
  );
}
