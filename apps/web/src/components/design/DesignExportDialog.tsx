import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2 } from "lucide-react";
import type {
  DesignExportPreview,
  DesignExportReceipt,
  DesignExportTarget,
  DesignFailure,
} from "@orkestrator/protocol/design-operations";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { FileNode } from "@/lib/backend";
import { useFilesPanelStore } from "@/stores";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useFileSearch } from "@/hooks/useFileSearch";
import type { DesignProjection } from "@/stores/designStore";
import { failureOf, type DesignV2Api } from "@/lib/design-client";
import { useDesignApi } from "./design-scope";
import type { DesignCanvasController } from "./design-controller";

import { DESIGN_EXPORT_NAME, DESIGN_EXPORT_PATH_MAX } from "./design-export-path";
export { DESIGN_EXPORT_NAME } from "./design-export-path";
/** Where new designs are saved unless the user picks another folder. */
export const DESIGN_DEFAULT_FOLDER = "designs";
const PREVIEW_DEBOUNCE_MS = 300;

const trimSlashes = (value: string) => value.trim().replace(/^\/+|\/+$/g, "");
const joinPath = (folder: string, file: string) => {
  const dir = trimSlashes(folder);
  return dir ? `${dir}/${file}` : file;
};
const splitPath = (path: string) => {
  const slash = path.lastIndexOf("/");
  return {
    folder: slash < 0 ? "" : path.slice(0, slash),
    file: path.slice(slash + 1),
  };
};

function collectFolders(nodes: FileNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (!node.isDirectory) continue;
    out.push(node.path);
    collectFolders(node.children ?? [], out);
  }
  return out;
}

export type DesignExportApi = Pick<DesignV2Api, "exportPreview" | "exportReconcile">;

const COLLISIONS: Record<NonNullable<DesignExportTarget["reason"]>, string> = {
  "other-canvas": "already contains a different design. Replacing it would overwrite that design.",
  "not-design":
    "already exists and is not a design file. Replacing it would overwrite its contents.",
  unreadable: "already exists but could not be read, so Orkestrator cannot tell what it contains.",
  "changed-since-export":
    "holds this design, but it was changed after your last export (edited outside Orkestrator or exported elsewhere).",
  "same-canvas": "is your previous export of this design.",
};

const RECONCILE: Record<string, string> = {
  "not-exported": "The export was not written. You can export again.",
  unavailable: "The repository is not reachable right now. Check again later.",
  none: "There is no unconfirmed export to check.",
};

export function DesignExportDialog({
  open,
  onOpenChange,
  controller,
  projection,
  api: apiOverride,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  controller: DesignCanvasController;
  projection: DesignProjection;
  /** Injected in tests (must be referentially stable); defaults to the design client. */
  api?: DesignExportApi;
}) {
  // The canvas's node (plan item 4007).
  const nodeDesign = useDesignApi();
  const api = apiOverride ?? nodeDesign;
  const { environmentId, canvasId } = projection;
  // Opened from a toolbar button, not a DialogTrigger: Radix would return focus
  // to its (absent) trigger, dropping it to <body>. Return it to the opener.
  const opener = useRef<HTMLElement | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [folder, setFolder] = useState(DESIGN_DEFAULT_FOLDER);
  const [file, setFile] = useState("");
  const name = file ? joinPath(folder, file) : "";
  const [edited, setEdited] = useState(false);
  const fileTree = useFilesPanelStore((state) => state.fileTree);
  // The panel's tree carries only its expanded folders, so the canvas's
  // workspace is read whole while the dialog is open.
  const environment = useEnvironmentStore((state) =>
    state.environments.find((candidate) => candidate.id === environmentId),
  );
  const { flatFiles: wholeTree } = useFileSearch(
    environment?.containerId ?? undefined,
    environment?.worktreePath ?? undefined,
    open,
  );
  // Folders already in the repository, plus the default, as suggestions.
  const folderSuggestions = useMemo(
    () =>
      Array.from(
        new Set([
          DESIGN_DEFAULT_FOLDER,
          ...collectFolders(fileTree),
          ...wholeTree.filter((entry) => entry.isDirectory).map((entry) => entry.relativePath),
        ]),
      )
        .filter((candidate) => DESIGN_EXPORT_NAME.test(`${candidate}/x.orkdes`))
        .sort(),
    [fileTree, wholeTree],
  );
  const [preview, setPreview] = useState<DesignExportPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<DesignFailure | null>(null);
  const [replace, setReplace] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [waitNotice, setWaitNotice] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<DesignExportReceipt | null>(null);
  const [failure, setFailure] = useState<DesignFailure | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkNotice, setCheckNotice] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  // `preview`: each preview request records its sequence; responses from an
  // older request (renamed, closed, other canvas) are ignored. `session`:
  // bumped on open/close so an export, wait or check that outlives the dialog
  // session never writes into a later one.
  const epochs = useRef({ preview: 0, session: 0 });
  const shown = useRef<DesignExportTarget | null>(null);

  const runPreview = useCallback(
    (path?: string) => {
      const id = ++epochs.current.preview;
      setPreviewing(true);
      setPreviewError(null);
      api.exportPreview(environmentId, canvasId, path).then(
        (result) => {
          if (id !== epochs.current.preview) return;
          const previous = shown.current;
          if (
            !previous ||
            previous.relativePath !== result.target.relativePath ||
            previous.fingerprint !== result.target.fingerprint
          ) {
            // A different target needs its own explicit decision.
            setReplace(false);
            setConfirmed(false);
          }
          shown.current = result.target;
          if (path === undefined) {
            const split = splitPath(result.target.relativePath);
            setFolder(split.folder);
            setFile(split.file);
          }
          setPreview(result);
          setPreviewing(false);
        },
        (reason: unknown) => {
          if (id !== epochs.current.preview) return;
          shown.current = null;
          setPreview(null);
          setPreviewError(failureOf(reason));
          setPreviewing(false);
        },
      );
    },
    [api, canvasId, environmentId],
  );

  // Open: preview the remembered association or the suggested default name.
  useEffect(() => {
    if (!open) return;
    epochs.current.session++;
    shown.current = null;
    lastRevision.current = undefined;
    setFolder(DESIGN_DEFAULT_FOLDER);
    setFile("");
    setEdited(false);
    setPreview(null);
    setReplace(false);
    setConfirmed(false);
    setWaiting(false);
    setWaitNotice(null);
    setReceipt(null);
    setFailure(null);
    setChecking(false);
    setCheckNotice(null);
    runPreview();
    const current = epochs.current;
    return () => {
      current.preview++;
      current.session++;
    };
  }, [open, runPreview]);

  const valid = name.length <= DESIGN_EXPORT_PATH_MAX && DESIGN_EXPORT_NAME.test(name);

  // Re-preview an edited name after a pause.
  useEffect(() => {
    if (!open || !edited || !valid) return;
    const timer = setTimeout(() => runPreview(name), PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [edited, name, open, runPreview, valid]);

  // A newly committed revision changes what would be exported: re-read it.
  // Only a revision change triggers this; name edits re-preview above.
  const committedRevision = projection.revision;
  const previewedPath = preview?.target.relativePath;
  const previewedRevision = preview?.revision;
  /* oxlint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    if (!open || !previewedPath || previewedRevision === undefined) return;
    if (previewedRevision >= committedRevision) return;
    runPreview(previewedPath);
  }, [committedRevision]);
  /* oxlint-enable react-hooks/exhaustive-deps */

  const rename = (nextFolder: string, nextFile: string) => {
    epochs.current.preview++;
    shown.current = null;
    setFolder(nextFolder);
    setFile(nextFile);
    setEdited(true);
    setPreview(null);
    setPreviewing(DESIGN_EXPORT_NAME.test(nextFile ? joinPath(nextFolder, nextFile) : ""));
    setPreviewError(null);
    setReplace(false);
    setConfirmed(false);
    setFailure(null);
  };

  const pending = projection.workspace?.pendingExport;
  const unsettled = projection.intents.filter((intent) => intent.phase !== "settled").length;
  const exporting = projection.busy.export;
  const target = preview?.target;
  const collision = Boolean(target?.needsReplaceConfirmation);
  const replaceable = Boolean(target?.fingerprint);
  const blockedByPending = pending?.state === "unknown" || pending?.state === "writing";
  const canExport =
    Boolean(preview && target && valid && target.relativePath === name) &&
    !previewing &&
    !exporting &&
    !waiting &&
    !checking &&
    !blockedByPending &&
    (!collision || (replace && confirmed && replaceable));

  const doExport = async () => {
    if (!preview || !target || !canExport) return;
    // The export button is disabled while writing (and after, once the preview
    // finds the file), which would drop keyboard focus to <body>. Move it first
    // to Cancel, which stays enabled and becomes Done.
    if (document.activeElement instanceof HTMLButtonElement) closeButton.current?.focus();
    const id = epochs.current.session;
    setFailure(null);
    setReceipt(null);
    try {
      const result = await controller.exportSave(
        target.relativePath,
        preview.revision,
        target.exists ? target.fingerprint : undefined,
      );
      if (id === epochs.current.session) setReceipt(result);
    } catch (error) {
      if (id !== epochs.current.session) return;
      const next = failureOf(error);
      setFailure(next);
      // The file or the design changed after the preview: show the new state.
      if (next.code === "export-collision" || next.code === "conflict")
        runPreview(target.relativePath);
    }
  };

  const waitForEdits = async () => {
    const id = epochs.current.session;
    setWaiting(true);
    setWaitNotice(null);
    const settled = await controller.settleEdits();
    if (id !== epochs.current.session) return;
    setWaiting(false);
    if (!settled)
      setWaitNotice("Some edits are still pending or need review; they are not included.");
    if (valid) runPreview(name);
  };

  const checkExport = async () => {
    const id = epochs.current.session;
    setChecking(true);
    setCheckNotice(null);
    try {
      const result = await api.exportReconcile(environmentId, canvasId);
      if (id !== epochs.current.session) return;
      if (result.state === "exported" && result.receipt) setReceipt(result.receipt);
      else setCheckNotice(RECONCILE[result.state] ?? "The export state could not be determined.");
    } catch (error) {
      if (id === epochs.current.session) setCheckNotice(failureOf(error).message);
    } finally {
      if (id === epochs.current.session) setChecking(false);
      void controller.refresh();
    }
  };

  const lastRevision = useRef<number | undefined>(undefined);
  if (preview) lastRevision.current = preview.revision;
  const revision = preview?.revision ?? lastRevision.current;
  const association = preview?.association;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Pinned near the top so a status line changing size below the fields never moves them. */}
      <DialogContent
        className="top-[12vh] max-h-[calc(88dvh-1rem)] translate-y-0"
        onOpenAutoFocus={() => {
          opener.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          const target = opener.current;
          opener.current = null;
          if (!target?.isConnected) return;
          event.preventDefault();
          target.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Export design to repository</DialogTitle>
          <DialogDescription>
            Writes a portable .orkdes file of one committed revision into the repository, in the{" "}
            {DESIGN_DEFAULT_FOLDER} folder unless you choose another. Your workspace copy is saved
            automatically; the file can be committed with your code and opened from the file tree.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 text-sm">
          {pending?.state === "unknown" && (
            <div
              role="alert"
              className="grid gap-2 rounded border border-amber-500/40 bg-amber-500/10 p-2"
            >
              <p>
                The export of revision {pending.revision} to {pending.relativePath} did not confirm.
                It may or may not have been written. Check it before exporting again.
              </p>
              <Button
                variant="outline"
                size="sm"
                className="justify-self-start"
                disabled={checking}
                onClick={() => void checkExport()}
              >
                {checking && <Loader2 className="size-3 animate-spin" />}
                Check export
              </Button>
            </div>
          )}
          {pending?.state === "writing" && (
            <p role="status" className="flex items-center gap-1 text-muted-foreground">
              <Loader2 className="size-3 animate-spin" /> Exporting revision {pending.revision} to{" "}
              {pending.relativePath}…
            </p>
          )}
          {pending?.state === "failed" && pending.failure && (
            <p role="alert" className="text-failure">
              The last export failed: {pending.failure.message}
            </p>
          )}
          {checkNotice && <p role="status">{checkNotice}</p>}

          <div className="grid gap-1">
            <label htmlFor="design-export-folder" className="text-xs font-medium">
              Folder
            </label>
            <Input
              id="design-export-folder"
              value={folder}
              list="design-export-folders"
              spellCheck={false}
              autoComplete="off"
              placeholder="Repository root"
              aria-describedby="design-export-name-help"
              disabled={exporting}
              onChange={(event) => rename(event.target.value, file)}
            />
            <datalist id="design-export-folders">
              {folderSuggestions.map((suggestion) => (
                <option key={suggestion} value={suggestion} />
              ))}
            </datalist>
          </div>
          <div className="grid gap-1">
            <label htmlFor="design-export-name" className="text-xs font-medium">
              File name
            </label>
            <Input
              id="design-export-name"
              ref={input}
              value={file}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={Boolean(name) && !valid}
              aria-describedby="design-export-name-help"
              disabled={exporting}
              onChange={(event) => rename(folder, event.target.value)}
            />
            <p id="design-export-name-help" className="text-xs text-muted-foreground">
              Folders are created if they do not exist; leave the folder empty to save in the
              repository root. Use letters, numbers, dots, dashes or underscores, and end the file
              name in .orkdes.
            </p>
            {name && !valid && (
              <p role="alert" className="text-xs text-failure">
                “{name}” is not a valid path. Folder and file names must start with a letter or
                number, and the file name must end in .orkdes.
              </p>
            )}
          </div>

          {/* Reserved height: the checking line and the result are the same size, so typing
              a folder name does not resize the dialog. */}
          <div className="min-h-10">
            {previewing && (
              <p className="flex items-center gap-1 px-2 py-2.5 text-xs text-muted-foreground">
                <Loader2 className="size-3 shrink-0 animate-spin" />
                <span className="truncate">Checking {name || "the repository"}…</span>
              </p>
            )}
            {previewError && !previewing && (
              <p role="alert" className="text-xs text-failure">
                {previewError.message}
              </p>
            )}

            {target && !previewing && (
              <div
                className="grid gap-2 rounded border border-divider p-2 text-xs"
                data-target-state={target.reason ?? (target.exists ? "exists" : "new")}
              >
                {!target.exists && <p>New file: {target.relativePath} will be created.</p>}
                {target.exists && !collision && (
                  <p>
                    {target.relativePath} is your previous export of this design
                    {association ? ` (revision ${association.lastExportedRevision})` : ""}. It is
                    safe to update.
                  </p>
                )}
                {collision && (
                  <>
                    <p className="flex gap-1">
                      <AlertTriangle className="mt-0.5 size-3 shrink-0 text-amber-500" />
                      <span>
                        {target.relativePath} {COLLISIONS[target.reason ?? "not-design"]}
                      </span>
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setReplace(false);
                          setConfirmed(false);
                          input.current?.focus();
                          input.current?.setSelectionRange(
                            0,
                            Math.max(0, file.length - ".orkdes".length),
                          );
                        }}
                      >
                        Choose a new name
                      </Button>
                      <Button
                        variant={replace ? "secondary" : "outline"}
                        size="sm"
                        aria-pressed={replace}
                        disabled={!replaceable}
                        onClick={() => setReplace(true)}
                      >
                        Replace it
                      </Button>
                    </div>
                    {!replaceable && (
                      <p>This file cannot be replaced from here; choose a new name.</p>
                    )}
                    {replace && replaceable && (
                      <label className="flex items-start gap-2">
                        <Checkbox
                          checked={confirmed}
                          onCheckedChange={(value) => setConfirmed(value === true)}
                          aria-label={`Confirm replacing ${target.relativePath}`}
                        />
                        <span>
                          I understand {target.relativePath} will be overwritten. It is replaced
                          only if it has not changed since this check.
                        </span>
                      </label>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {revision !== undefined && (
            <p className="text-xs" data-export-revision={revision}>
              Exports committed revision {revision}.
            </p>
          )}
          {unsettled > 0 && revision !== undefined && (
            <p role="note" className="text-xs text-amber-600">
              {unsettled === 1 ? "1 edit is" : `${unsettled} edits are`} not committed yet and{" "}
              {unsettled === 1 ? "is" : "are"} not part of revision {revision}.
            </p>
          )}
          {waitNotice && <p className="text-xs text-amber-600">{waitNotice}</p>}

          {failure && (
            <p role="alert" className="text-xs text-failure">
              {failure.code === "export-collision"
                ? `${failure.message}. The file changed since it was checked; review it again.`
                : failure.code === "conflict"
                  ? "The design changed before the export started. Review the new revision and export again."
                  : failure.message}
            </p>
          )}
          {receipt && (
            <div role="status" className="grid gap-1 text-xs">
              <p className="flex items-center gap-1">
                <CheckCircle2 className="size-3 text-success" /> Exported revision{" "}
                {receipt.revision} to {receipt.relativePath}
              </p>
              {Math.max(projection.revision, receipt.currentRevision) > receipt.revision && (
                <p className="text-muted-foreground">
                  The workspace has newer changes (revision{" "}
                  {Math.max(projection.revision, receipt.currentRevision)}) that are not in this
                  export.
                </p>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="flex-wrap gap-2">
          <Button ref={closeButton} variant="ghost" onClick={() => onOpenChange(false)}>
            {receipt ? "Done" : "Cancel"}
          </Button>
          {unsettled > 0 ? (
            <>
              <Button
                variant="outline"
                disabled={waiting || exporting}
                onClick={() => void waitForEdits()}
              >
                {waiting && <Loader2 className="size-3 animate-spin" />}
                Wait for pending edits
              </Button>
              <Button disabled={!canExport} onClick={() => void doExport()}>
                {exporting && <Loader2 className="size-3 animate-spin" />}
                Export committed revision {revision ?? "…"} now
              </Button>
            </>
          ) : (
            <Button disabled={!canExport} onClick={() => void doExport()}>
              {exporting && <Loader2 className="size-3 animate-spin" />}
              {collision && replace ? "Replace and export" : `Export revision ${revision ?? "…"}`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
