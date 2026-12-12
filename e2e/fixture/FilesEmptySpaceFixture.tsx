import { AllFilesView } from "../../apps/web/src/components/files-panel/AllFilesView";
import { ScrollArea } from "../../apps/web/src/components/ui/scroll-area";
import { TerminalProvider } from "../../apps/web/src/contexts/TerminalContext";
import type { FileNode } from "../../apps/web/src/lib/backend";
import { useFilesPanelStore } from "../../apps/web/src/stores/filesPanelStore";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";

const shortTree: FileNode[] = [
  { name: "src", path: "src", isDirectory: true, children: [] },
  { name: "README.md", path: "README.md", isDirectory: false },
  { name: "package.json", path: "package.json", isDirectory: false },
];

const longTree: FileNode[] = Array.from({ length: 80 }, (_, index) => ({
  name: `file-${index}.ts`,
  path: `file-${index}.ts`,
  isDirectory: false,
}));

/** `?tree=empty|short|long` picks the workspace the All files pane lists. */
export function installFilesEmptySpaceFixture() {
  const params = new URLSearchParams(window.location.search);
  const tree = params.get("tree");
  appCommandStore(useFilesPanelStore.def).setState({
    changes: [],
    expandedFolders: [],
    hasFileTree: true,
    isLoadingTree: params.has("refreshing"),
    fileTree: tree === "empty" ? [] : tree === "long" ? longTree : shortTree,
  });
}

/** The files panel's own layout: a fixed-height column whose list scrolls. */
export function FilesEmptySpaceFixture() {
  const create = async (parentDirectory: string, name: string) =>
    parentDirectory === "." ? name : `${parentDirectory}/${name}`;
  return (
    <TerminalProvider>
      <main className="h-screen bg-background text-foreground">
        <div className="flex h-full w-80 flex-col bg-zinc-900" data-testid="files-pane">
          <div className="h-10 shrink-0 border-b border-border" />
          <ScrollArea className="min-h-0 flex-1">
            <AllFilesView onMove={() => undefined} onCreateFile={create} onCreateFolder={create} />
          </ScrollArea>
        </div>
      </main>
    </TerminalProvider>
  );
}
