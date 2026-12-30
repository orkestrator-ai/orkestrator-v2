import { useEffect } from "react";
import { AllFilesView } from "../../apps/web/src/components/files-panel/AllFilesView";
import { ScrollArea } from "../../apps/web/src/components/ui/scroll-area";
import { TerminalProvider, useTerminalContext } from "../../apps/web/src/contexts/TerminalContext";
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

/**
 * One folder of 5,000 files between two short ones, as a build output leaves it.
 * `build/.cache` was not read, so it shows its notice once it is open.
 */
const hugeTree: FileNode[] = [
  {
    name: "build",
    path: "build",
    isDirectory: true,
    children: [
      {
        name: ".cache",
        path: "build/.cache",
        isDirectory: true,
        truncated: true,
        children: [{ name: "hidden.o", path: "build/.cache/hidden.o", isDirectory: false }],
      },
      ...Array.from({ length: 5_000 }, (_, index) => {
        const name = `artifact-${String(index).padStart(4, "0")}.o`;
        return { name, path: `build/${name}`, isDirectory: false };
      }),
    ],
  },
  {
    name: "src",
    path: "src",
    isDirectory: true,
    children: [{ name: "main.ts", path: "src/main.ts", isDirectory: false }],
  },
  { name: "README.md", path: "README.md", isDirectory: false },
];

const trees: Record<string, FileNode[]> = { empty: [], long: longTree, huge: hugeTree };

/**
 * `?tree=empty|short|long|huge` picks the workspace the All files pane lists.
 * `?open=<path>` has that file open in a tab. With `?late`, a created file is
 * listed only once the test calls `addFixtureFile`, as by a later refresh.
 */
export function installFilesEmptySpaceFixture() {
  window.addFixtureFile = (parent, name) => void addEntry(parent, name, false);
  const params = new URLSearchParams(window.location.search);
  const tree = params.get("tree") ?? "short";
  appCommandStore(useFilesPanelStore.def).setState({
    changes: [],
    expandedFolders: [],
    hasFileTree: true,
    isLoadingTree: params.has("refreshing"),
    fileTree: trees[tree] ?? shortTree,
  });
}

/** Applies a change to the shown tree, as the panel's refresh after a mutation does. */
function editTree(edit: (nodes: FileNode[]) => FileNode[]) {
  const store = appCommandStore(useFilesPanelStore.def);
  store.setState({ fileTree: edit(store.getState().fileTree) });
}

function withoutPath(nodes: FileNode[], path: string): FileNode[] {
  return nodes
    .filter((node) => node.path !== path)
    .map((node) =>
      node.children && path.startsWith(`${node.path}/`)
        ? { ...node, children: withoutPath(node.children, path) }
        : node,
    );
}

/** Adds an empty file or folder to `parent`, folders first and each kind by name. */
function withEntry(nodes: FileNode[], parent: string, entry: FileNode): FileNode[] {
  if (parent === ".") {
    return [...nodes, entry].sort(
      (left, right) =>
        Number(right.isDirectory) - Number(left.isDirectory) || left.name.localeCompare(right.name),
    );
  }
  return nodes.map((node) =>
    node.path === parent
      ? { ...node, children: withEntry(node.children ?? [], ".", entry) }
      : parent.startsWith(`${node.path}/`)
        ? { ...node, children: withEntry(node.children ?? [], parent, entry) }
        : node,
  );
}

function parentOf(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
}

function addEntry(parent: string, name: string, isDirectory: boolean): string {
  const path = parent === "." ? name : `${parent}/${name}`;
  editTree((nodes) =>
    withEntry(nodes, parent, { name, path, isDirectory, ...(isDirectory && { children: [] }) }),
  );
  return path;
}

declare global {
  interface Window {
    /** Lists another file, as a refresh does when an agent wrote one. */
    addFixtureFile?: (parent: string, name: string) => void;
  }
}

const pageParams = () => new URLSearchParams(window.location.search);

/** Says which files are open, as the environment's tabs do. */
function OpenFiles() {
  const { setOpenFilePaths } = useTerminalContext();
  useEffect(() => setOpenFilePaths(pageParams().getAll("open")), [setOpenFilePaths]);
  return null;
}

/**
 * The files panel's own layout: a fixed-height column whose list scrolls, with
 * a control before and after it for Tab to come from.
 */
export function FilesEmptySpaceFixture() {
  return (
    <TerminalProvider>
      <OpenFiles />
      <main className="flex h-screen bg-background text-foreground">
        <div className="flex h-full w-80 shrink-0 flex-col bg-zinc-900" data-testid="files-pane">
          <div className="h-10 shrink-0 border-b border-border">
            <button type="button">Before</button>
          </div>
          <ScrollArea className="min-h-0 flex-1">
            <AllFilesView
              onMove={(paths, destination) => {
                for (const path of paths) {
                  editTree((nodes) => withoutPath(nodes, path));
                  addEntry(destination, path.slice(path.lastIndexOf("/") + 1), false);
                }
              }}
              onRename={async (path, name) => {
                editTree((nodes) => withoutPath(nodes, path));
                return addEntry(parentOf(path), name, false);
              }}
              onCreateFile={async (parent, name) =>
                pageParams().has("late") ? `${parent}/${name}` : addEntry(parent, name, false)
              }
              onCreateFolder={async (parent, name) => addEntry(parent, name, true)}
            />
          </ScrollArea>
        </div>
        <button type="button" className="self-start">
          After
        </button>
      </main>
    </TerminalProvider>
  );
}
