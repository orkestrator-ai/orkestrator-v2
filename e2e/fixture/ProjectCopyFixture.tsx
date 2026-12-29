import { useEffect } from "react";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { ProjectCopyOptions } from "@orkestrator/protocol/project-copy";
import { FederationProvider } from "../../apps/web/src/components/federation/FederationProvider";
import { LazyProjectCopyDialog } from "../../apps/web/src/components/federation/LazyProjectCopyDialog";
import { LazyHostPathPickerDialog } from "../../apps/web/src/components/host-path/LazyHostPathPickerDialog";
import { configureInTreeScopes } from "../../apps/web/src/lib/federation/in-tree-scopes";
import { useProjectCopyStore } from "../../apps/web/src/stores/projectCopyStore";
import { FakeNodeClient } from "../../apps/web/src/test/render-in-node-scope";

const target = (
  nodeId: string,
  nodeName: string,
  defaultLocation: string,
  hasProject = false,
): ProjectCopyOptions["targets"][number] => ({
  nodeId,
  nodeName,
  available: true,
  hasProject,
  projectId: hasProject ? "existing" : null,
  defaultLocation,
});

const options: ProjectCopyOptions = {
  source: {
    nodeId: "bk_laptop",
    projectId: "meadow",
    nodeName: "Laptop",
    projectName: "Meadow",
    gitUrl: "https://example.com/acme/meadow.git",
  },
  targets: [
    target("bk_attic", "Attic", "/srv/projects/meadow"),
    // Nothing answers for Studio, so it cannot be browsed.
    target("bk_studio", "Studio", "/home/sample/code/meadow"),
    target("bk_shed", "Shed", "/opt/meadow", true),
  ],
  candidates: [".env", "notes.txt"].map((path) => ({
    path,
    kind: "file" as const,
    ignored: true,
    bytes: 420,
    files: 1,
    truncated: false,
    suggested: path === ".env",
    heavy: false,
  })),
  candidatesTruncated: false,
  limits: { files: 10_000, bytes: 2 * 1024 ** 3 },
};

const summaries = options.targets.map(({ nodeId, nodeName }, index) => ({
  nodeId,
  available: nodeId !== "bk_studio",
  freshness: "current",
  loadedAt: 1,
  view: {
    nodeId,
    displayName: nodeName,
    enabled: true,
    colorToken: ["teal", "amber", "rose"][index],
    connection: { state: nodeId === "bk_studio" ? "unavailable" : "connected" },
  },
  projects: [],
  environments: [],
}));

const folders = new Set([
  "/",
  "/srv",
  "/srv/projects",
  "/srv/projects/orchard",
  "/srv/projects/paper-boats",
  "/srv/projects/tide-tables",
]);
const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

function atticClient(nodeId: BackendId) {
  return new FakeNodeClient({
    nodeId,
    invoke: {
      list_host_directory: (args: Readonly<Record<string, unknown>>) => {
        let path = typeof args.path === "string" ? args.path : "/srv";
        while (!folders.has(path)) path = parentOf(path);
        return {
          path,
          requestedFile: null,
          parent: path === "/" ? null : parentOf(path),
          home: "/srv",
          roots: ["/"],
          truncated: false,
          entries: Array.from(folders)
            .filter((entry) => entry !== "/" && parentOf(entry) === path)
            .map((entry) => ({
              name: entry.slice(entry.lastIndexOf("/") + 1),
              path: entry,
              isDirectory: true,
            })),
        };
      },
      create_host_directory: ({ parent, name }: Readonly<Record<string, unknown>>) => {
        const path = `${parent === "/" ? "" : String(parent)}/${String(name)}`;
        folders.add(path);
        return { path };
      },
    },
  });
}

function installProjectCopyFixture() {
  window.orkestrator = {
    ...window.orkestrator!,
    listen: () => () => undefined,
    invoke: async <T,>(command: string): Promise<T> => {
      if (command === "get_project_copy_options") return options as T;
      if (command === "get_node_summaries") return { selfId: "bk_laptop", nodes: summaries } as T;
      if (command === "get_node_status") return { nodeId: "bk_laptop", mode: "command" } as T;
      return undefined as T;
    },
  };
}

/** Copying a project to a machine whose folders can be browsed, and one that is away. */
export function ProjectCopyFixture() {
  useEffect(() => {
    installProjectCopyFixture();
    const restore = configureInTreeScopes({
      host: {
        kind: "browser",
        openLeafScope: async (windowScope, nodeId) => {
          if (nodeId !== "bk_attic") throw new Error("Studio is not connected.");
          return windowScope.open({ role: "leaf", client: atticClient(nodeId) });
        },
      },
      startServices: () => () => undefined,
      prepare: null,
    });
    useProjectCopyStore.getState().open({
      source: { nodeId: "bk_laptop", projectId: "meadow" },
      targetNodeId: "bk_attic",
    });
    return () => {
      useProjectCopyStore.getState().close();
      restore();
    };
  }, []);
  return (
    <FederationProvider>
      <LazyProjectCopyDialog />
      <LazyHostPathPickerDialog />
    </FederationProvider>
  );
}
