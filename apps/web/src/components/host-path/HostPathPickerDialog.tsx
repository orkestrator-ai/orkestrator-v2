import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, File, Folder, FolderPlus, Home, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { HostDirectoryListing } from "@/lib/backend/files-sessions";
import {
  createHostDirectoryOn,
  listHostDirectoryOn,
  useHostPathPickerStore,
} from "@/lib/host-path-picker";
import { useScopesWithCommandFallback, useSignal } from "@/lib/node-scope/providers";
import {
  type FederationScopeValue,
  useFederationScope,
  usePortalNode,
} from "@/components/federation/FederationProvider";
import type { PortalState } from "@/lib/portal/portal-store";
import type { BackendId } from "@orkestrator/protocol/federation";
import { Z_FULLSCREEN_DIALOG } from "@/constants/z-index";
import { cn } from "@/lib/utils";

/**
 * The name of `nodeId`'s machine, only while this client shows more than one
 * machine: the window's own machine, or another node from the portal.
 */
export function pickerMachineName(
  federation: Pick<FederationScopeValue, "enabled" | "bound"> & {
    portalState: Pick<PortalState, "nodes">;
  },
  nodeId: BackendId | undefined,
): string | null {
  if (!federation.enabled || !nodeId) return null;
  if (federation.bound?.backendId === nodeId) return federation.bound.name;
  const node = federation.portalState.nodes.find((candidate) => candidate.nodeId === nodeId);
  return node?.view.displayName || null;
}

/**
 * Mounted once at the app root; opened by `pickHostPath`. It lists directories
 * through the requesting node's client, so it browses the machine that node's
 * backend runs on, whether that is this computer or a remote host. A request
 * for a node this window has no scope for is cancelled, never browsed on
 * another machine.
 */
export function HostPathPickerDialog() {
  const request = useHostPathPickerStore((state) => state.request);
  const settle = useHostPathPickerStore((state) => state.settle);
  const { windowScope } = useScopesWithCommandFallback();
  useSignal(windowScope.nodeScopes);
  const client = request ? (windowScope.get(request.nodeId)?.client ?? null) : null;
  const isFileMode = request?.mode === "file";
  const federation = useFederationScope();
  const requestedNode = usePortalNode(request?.nodeId);
  const machineName = pickerMachineName(
    { ...federation, portalState: { nodes: requestedNode ? [requestedNode] : [] } },
    request?.nodeId,
  );

  const [listing, setListing] = useState<HostDirectoryListing | null>(null);
  const [addressInput, setAddressInput] = useState("");
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Name typed for a new folder in the current listing; null while that form is closed. */
  const [newFolderName, setNewFolderName] = useState<string | null>(null);
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [createFolderError, setCreateFolderError] = useState<string | null>(null);
  const loadGeneration = useRef(0);
  const createOperation = useRef<object | null>(null);
  const navigationPending = useRef(false);
  /** Set when the address is typed into after the current listing started. */
  const addressEdited = useRef(false);
  /** Outlives the request, which is settled before the closing dialog gives focus back. */
  const returnFocus = useRef<HTMLElement | undefined>(undefined);
  const addressId = useId();
  const newFolderId = useId();

  const closeNewFolder = () => {
    setNewFolderName(null);
    setCreateFolderError(null);
  };

  /** The state a new listing starts from; the rest of `load` follows in `fetchListing`. */
  const startListing = () => {
    setIsCreatingFolder(false);
    setIsLoading(true);
    setSelectedFile(null);
    setError(null);
    // The new-folder form targets the listed folder, so it never outlives a navigation.
    setNewFolderName(null);
    setCreateFolderError(null);
  };

  const fetchListing = useCallback(
    (path: string | undefined, hidden: boolean) => {
      if (!client) return Promise.resolve();
      const generation = ++loadGeneration.current;
      createOperation.current = null;
      navigationPending.current = true;
      addressEdited.current = false;
      return listHostDirectoryOn(client, path, { includeFiles: isFileMode, showHidden: hidden })
        .then(
          (result) => {
            if (generation !== loadGeneration.current) return;
            setListing(result);
            // A path typed while this listing loaded is the user's next
            // navigation; replacing it would submit this folder instead (0208).
            if (!addressEdited.current) setAddressInput(result.path);
            // A typed path that names a file selects it instead of just opening its folder.
            // Older remote backends omit requestedFile; preserve their exact-path selection.
            const requestedFile =
              result.requestedFile === undefined
                ? result.entries.find((entry) => !entry.isDirectory && entry.path === path)?.path
                : result.requestedFile;
            setSelectedFile(isFileMode ? (requestedFile ?? null) : null);
          },
          (loadError: unknown) => {
            if (generation !== loadGeneration.current) return;
            setListing(null);
            setSelectedFile(null);
            setError(
              loadError instanceof Error ? loadError.message : "Could not read that folder.",
            );
          },
        )
        .finally(() => {
          if (generation === loadGeneration.current) {
            navigationPending.current = false;
            setIsLoading(false);
          }
        });
    },
    [client, isFileMode],
  );

  const load = (path: string | undefined, hidden: boolean) => {
    startListing();
    return fetchListing(path, hidden);
  };

  // Each request starts browsing afresh; without one, nothing is shown.
  const [shownRequest, setShownRequest] = useState(request);
  if (shownRequest !== request) {
    setShownRequest(request);
    if (request) {
      setShowHidden(false);
      startListing();
    } else {
      setListing(null);
      setSelectedFile(null);
      setError(null);
      setIsLoading(false);
      setNewFolderName(null);
      setCreateFolderError(null);
      setIsCreatingFolder(false);
    }
  }

  // `fetchListing` only changes with the request's mode and node, so this
  // restarts browsing once per request. A layout effect retires the previous
  // request's listing in the same commit that cleared its state.
  useLayoutEffect(() => {
    if (!request || !client) {
      loadGeneration.current += 1;
      createOperation.current = null;
      navigationPending.current = false;
      // The requesting node's scope is not open (or just closed): cancel.
      if (request) settle(null);
      return;
    }
    void fetchListing(request.defaultPath?.trim() || undefined, false);
  }, [request, client, fetchListing, settle]);

  useLayoutEffect(() => {
    if (request) returnFocus.current = request.returnFocus;
  }, [request]);

  const navigate = (path: string) => void load(path, showHidden);

  const toggleHidden = () => {
    const next = !showHidden;
    setShowHidden(next);
    void load(listing?.path, next);
  };

  const canChoose = !!listing && !isLoading && !error;
  const chosenPath = canChoose ? (isFileMode ? selectedFile : listing.path) : null;
  const confirm = () => {
    if (chosenPath && !navigationPending.current) settle(chosenPath);
  };

  const createFolder = async () => {
    const name = newFolderName?.trim();
    if (!client || !listing || !name || createOperation.current || navigationPending.current) {
      return;
    }
    const generation = loadGeneration.current;
    const operation = {};
    createOperation.current = operation;
    setIsCreatingFolder(true);
    setCreateFolderError(null);
    try {
      const created = await createHostDirectoryOn(client, listing.path, name);
      // A navigation or new request started meanwhile owns the view now.
      if (generation !== loadGeneration.current) return;
      navigate(created.path);
    } catch (createError) {
      if (generation !== loadGeneration.current) return;
      setCreateFolderError(
        createError instanceof Error ? createError.message : "Could not create that folder.",
      );
    } finally {
      if (createOperation.current === operation) {
        createOperation.current = null;
        setIsCreatingFolder(false);
      }
    }
  };

  const noun = isFileMode ? "file" : "folder";
  const showRoots = (listing?.roots.length ?? 0) > 1;

  return (
    <Dialog open={request !== null} onOpenChange={(open) => !open && settle(null)}>
      <DialogContent
        size="xl"
        className={cn("flex max-h-[80dvh] flex-col", Z_FULLSCREEN_DIALOG)}
        overlayClassName={Z_FULLSCREEN_DIALOG}
        onCloseAutoFocus={(event) => {
          const control = returnFocus.current;
          if (!control?.isConnected) return;
          event.preventDefault();
          control.focus();
        }}
        onEscapeKeyDown={(event) => {
          // Escape backs out of the new-folder form before it closes the picker.
          if (newFolderName === null) return;
          event.preventDefault();
          if (!isCreatingFolder) closeNewFolder();
        }}
      >
        <DialogHeader>
          <DialogTitle className="leading-tight [overflow-wrap:anywhere]">
            {request?.title ?? `Choose a ${noun}`}
          </DialogTitle>
          <DialogDescription>
            {machineName
              ? `Browsing files on ${machineName}.`
              : "Browsing the machine running the Orkestrator backend."}
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (addressInput.trim()) navigate(addressInput.trim());
          }}
        >
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Parent folder"
            title="Parent folder"
            disabled={!listing?.parent || isLoading}
            onClick={() => listing?.parent && navigate(listing.parent)}
          >
            <ArrowUp />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Home folder"
            title="Home folder"
            disabled={!listing || isLoading}
            onClick={() => listing && navigate(listing.home)}
          >
            <Home />
          </Button>
          <label htmlFor={addressId} className="sr-only">
            Path
          </label>
          <Input
            id={addressId}
            value={addressInput}
            onChange={(event) => {
              addressEdited.current = true;
              setAddressInput(event.target.value);
            }}
            spellCheck={false}
            autoComplete="off"
            className="font-mono text-xs"
            placeholder="/path/to/folder"
          />
        </form>

        <div className="flex flex-wrap items-center gap-2">
          {showRoots &&
            listing?.roots.map((root) => (
              <Button
                key={root}
                type="button"
                variant="ghost"
                size="sm"
                disabled={isLoading}
                onClick={() => navigate(root)}
              >
                {root}
              </Button>
            ))}
          <Button
            type="button"
            variant={newFolderName === null ? "ghost" : "secondary"}
            size="sm"
            className="ml-auto"
            disabled={!canChoose || isCreatingFolder}
            onClick={() => {
              setCreateFolderError(null);
              setNewFolderName((current) => (current === null ? "" : null));
            }}
          >
            <FolderPlus /> New folder
          </Button>
          <Button
            type="button"
            variant={showHidden ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={showHidden}
            onClick={toggleHidden}
          >
            Hidden items
          </Button>
        </div>

        {newFolderName !== null && listing && (
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void createFolder();
            }}
          >
            <label htmlFor={newFolderId} className="sr-only">
              New folder name
            </label>
            <Input
              id={newFolderId}
              autoFocus
              value={newFolderName}
              maxLength={255}
              disabled={isCreatingFolder}
              spellCheck={false}
              autoComplete="off"
              placeholder="Folder name"
              onChange={(event) => {
                setNewFolderName(event.target.value);
                setCreateFolderError(null);
              }}
            />
            <Button
              type="submit"
              size="sm"
              disabled={!newFolderName.trim() || isCreatingFolder || isLoading}
            >
              {isCreatingFolder ? "Creating…" : "Create"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Cancel new folder"
              disabled={isCreatingFolder}
              onClick={closeNewFolder}
            >
              Cancel
            </Button>
          </form>
        )}
        {createFolderError && (
          <p role="alert" className="text-sm text-failure">
            {createFolderError}
          </p>
        )}

        <div
          className="min-h-48 flex-1 overflow-y-auto rounded-md border border-border/70"
          aria-busy={isLoading}
        >
          {error ? (
            <p role="alert" className="p-3 text-sm text-failure">
              {error}
            </p>
          ) : !listing ? (
            <p className="flex items-center gap-2 p-3 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Loading…
            </p>
          ) : listing.entries.length === 0 ? (
            <p className="p-3 text-sm text-muted-foreground">
              {isFileMode ? "This folder is empty." : "No subfolders here."}
            </p>
          ) : (
            <ul className={cn(isLoading && "opacity-60")}>
              {listing.entries.map((entry) => (
                <li key={entry.path}>
                  <button
                    type="button"
                    disabled={!canChoose}
                    aria-pressed={entry.isDirectory ? undefined : selectedFile === entry.path}
                    className={cn(
                      "flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-elevated-hover",
                      selectedFile === entry.path && "bg-elevated",
                    )}
                    onClick={() => {
                      if (!canChoose || navigationPending.current) return;
                      if (entry.isDirectory) navigate(entry.path);
                      else setSelectedFile(entry.path);
                    }}
                    onDoubleClick={() => {
                      if (canChoose && !navigationPending.current && !entry.isDirectory) {
                        settle(entry.path);
                      }
                    }}
                  >
                    {entry.isDirectory ? (
                      <Folder className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <File className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate">{entry.name}</span>
                  </button>
                </li>
              ))}
              {listing.truncated && (
                <li className="px-3 py-2 text-xs text-muted-foreground">
                  Only the first entries are shown. Type a path above to go further.
                </li>
              )}
            </ul>
          )}
        </div>

        {selectedFile && (
          <p className="break-all text-xs text-muted-foreground" aria-live="polite">
            Selected file: {selectedFile}
          </p>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => settle(null)}>
            Cancel
          </Button>
          <Button type="button" disabled={!chosenPath || isLoading} onClick={confirm}>
            {isFileMode ? "Select file" : "Select this folder"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
