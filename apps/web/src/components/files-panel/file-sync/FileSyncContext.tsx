import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { FileSyncSource, FileSyncSourceScope } from "@orkestrator/protocol/file-sync";
import { usePortalNodes, usePortalSelfId } from "@/components/federation/FederationProvider";
import type { NodeScopeRole } from "@/lib/node-scope/node-scope";

const LazyFileSyncDialog = lazy(async () => ({
  default: (await import("./FileSyncDialog")).FileSyncDialog,
}));

/** Opens "Sync across machines…" for a file; null where there is nowhere to sync to. */
const FileSyncContext = createContext<((path: string) => void) | null>(null);

/**
 * The All Files menu's "Sync across machines…" action for the panel's
 * workspace, or null when it is not offered: no other machine is attached,
 * or the workspace cannot be read across machines (a container).
 */
export function useFileSyncAcrossMachines(): ((path: string) => void) | null {
  return useContext(FileSyncContext);
}

/**
 * Offers "Sync across machines…" to the file rows below it, and owns the
 * dialog. `scope` is what the panel shows (an environment's workspace or a
 * project's checkout), or null when it cannot be synced from.
 */
export function FileSyncAcrossMachinesProvider({
  role,
  nodeId,
  scope,
  children,
}: {
  role: NodeScopeRole;
  nodeId: string;
  scope: FileSyncSourceScope | null;
  children: ReactNode;
}) {
  const selfId = usePortalSelfId();
  const nodes = usePortalNodes();
  // The window's own scope is the command node itself.
  const sourceNodeId = role === "command" ? selfId : nodeId;
  const scopeKey = scope ? JSON.stringify(scope) : null;
  const source = useMemo<FileSyncSource | null>(
    () =>
      sourceNodeId && scopeKey
        ? { nodeId: sourceNodeId, scope: JSON.parse(scopeKey) as FileSyncSourceScope }
        : null,
    [sourceNodeId, scopeKey],
  );
  // Another machine: the command node itself for a leaf's file, else any attached node.
  const hasOtherMachine =
    source !== null &&
    selfId !== null &&
    (source.nodeId !== selfId || nodes.some((node) => node.nodeId !== source.nodeId));
  const [path, setPath] = useState<string | null>(null);
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const request = useCallback(
    (filePath: string) => {
      setOpenedFor(scopeKey);
      setPath(filePath);
    },
    [scopeKey],
  );
  // A dialog belongs to the workspace it was opened from.
  const open = path !== null && source !== null && openedFor === scopeKey;
  return (
    <FileSyncContext.Provider value={hasOtherMachine ? request : null}>
      {children}
      {open && (
        <Suspense fallback={null}>
          <LazyFileSyncDialog
            key={`${source.nodeId}:${scopeKey}:${path}`}
            source={source}
            path={path}
            onClose={() => setPath(null)}
          />
        </Suspense>
      )}
    </FileSyncContext.Provider>
  );
}
