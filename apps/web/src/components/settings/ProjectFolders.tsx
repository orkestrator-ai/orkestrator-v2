import { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { FolderInput } from "lucide-react";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import type { BackendId } from "@orkestrator/protocol/federation";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { useFederationScope, usePortalNodes } from "@/components/federation/FederationProvider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { holdInTreeScope } from "@/lib/federation/in-tree-scopes";
import { pickHostPath } from "@/lib/host-path-picker";
import { projects, type ProjectsApi } from "@/lib/node-scope/domains/projects";
import { useNodeScope, useWindowScope } from "@/lib/node-scope/providers";
import { useTileOrder } from "@/lib/portal/machine-order";
import { routedBackendClient } from "@/lib/portal/routed-backend-client";
import { createUuid } from "@/lib/uuid";
import { projectStore } from "@/stores/projectStore";
import type { Project } from "@/types";

type Location = Awaited<ReturnType<ProjectsApi["get_project_move"]>>;
interface Copy {
  nodeId: BackendId;
  projectId: string;
  machine: string;
  available: boolean;
  path?: string | null;
}

/** Every candidate for one machine, preferring real checkouts over remote-only records. */
function checkouts<T>(
  items: readonly T[],
  hint: string | undefined,
  of: (item: T) => string | undefined,
  checkout: (item: T) => boolean,
): T[] {
  if (!hint) return [];
  const all = items.filter((item) => of(item) === hint);
  const real = all.filter(checkout);
  return real.length ? real : all.slice(0, 1);
}

function label(machine: string, name: string, id: string, count: number) {
  return count > 1 ? `${machine} · ${name} (${id.slice(0, 8)})` : machine;
}

export function ProjectFolders({ project, disabled }: { project: Project; disabled: boolean }) {
  const scope = useNodeScope();
  // A window can hold only leaf scopes (a remote project opened on its own).
  const command = useWindowScope().findCommandScope();
  const local = useStore((command ?? scope).store(projectStore), (state) => state.projects);
  const nodes = usePortalNodes();
  const tileOrder = useTileOrder();
  const { boundMachine } = useFederationScope();
  const hint = repositoryHint(project.gitUrl);
  const copies: Copy[] = [];
  if (command) {
    const machine = boundMachine?.name || "This machine";
    const primary =
      scope === command
        ? [project]
        : checkouts(
            local,
            hint,
            (candidate) => repositoryHint(candidate.gitUrl),
            (candidate) => !!candidate.localPath,
          );
    for (const candidate of primary)
      copies.push({
        nodeId: command.nodeId,
        machine: label(machine, candidate.name, candidate.id, primary.length),
        projectId: candidate.id,
        path: candidate.localPath,
        available: true,
      });
  }
  for (const node of nodes) {
    if (node.nodeId === command?.nodeId) continue;
    const machine = node.view.displayName || node.nodeId;
    if (node.nodeId === scope.nodeId) {
      copies.push({
        nodeId: node.nodeId,
        machine,
        projectId: project.id,
        available: node.available,
        path: project.localPath,
      });
      continue;
    }
    const matches = checkouts(
      node.projects,
      hint,
      (candidate) => candidate.repositoryHint,
      (candidate) => !!candidate.pathName,
    );
    for (const candidate of matches)
      copies.push({
        nodeId: node.nodeId,
        machine: label(machine, candidate.name, candidate.ref.projectId, matches.length),
        projectId: candidate.ref.projectId,
        available: node.available,
      });
  }
  if (!copies.some((copy) => copy.nodeId === scope.nodeId && copy.projectId === project.id))
    copies.push({
      nodeId: scope.nodeId,
      machine: scope.nodeId,
      projectId: project.id,
      path: project.localPath,
      available: true,
    });
  return (
    <section className="grid min-w-0 gap-2" aria-label="Project folders">
      <h3 className="text-sm font-medium">Project folders</h3>
      <p className="text-xs text-muted-foreground">
        Move files on one machine at a time. The project name stays the same.
      </p>
      <div className="divide-y divide-border rounded-lg border border-border">
        {/* One row per copy, its machines where the machine tiles show them. */}
        {tileOrder(copies, (copy) => copy.nodeId).map((copy) => (
          <FolderRow
            key={JSON.stringify([copy.nodeId, copy.projectId])}
            copy={copy}
            disabled={disabled}
          />
        ))}
      </div>
    </section>
  );
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function FolderRow({ copy, disabled }: { copy: Copy; disabled: boolean }) {
  const { nodeId, projectId, machine, available } = copy;
  const { portal } = useFederationScope();
  const windowScope = useWindowScope();
  const api = useCallback(
    () => projects(windowScope.get(nodeId)?.client ?? routedBackendClient(portal, nodeId))(),
    [nodeId, portal, windowScope],
  );
  const [status, setStatus] = useState<Location>();
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [choice, setChoice] = useState<{ parent: string; name: string; from: string }>();
  const [submitting, setSubmitting] = useState(false);
  // The key this row last submitted. A start whose reply was lost is matched
  // with the job the backend reports, so only one outcome is shown.
  const submitted = useRef<string | undefined>(undefined);
  const busy = submitting || status?.state === "running";
  const path = status
    ? status.localPath
    : (copy.path ??
      windowScope.get(nodeId)?.store(projectStore).getState().getProjectById(projectId)?.localPath);
  const blocked = !available
    ? "Machine offline"
    : reason || (path === null ? "No local checkout" : "");
  useEffect(() => {
    if (!available) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const result = await api().get_project_move({ projectId });
        if (closed) return;
        setReason("");
        setStatus(result);
        if (submitted.current && result.requestKey === submitted.current) {
          // The backend did accept the start whose reply was lost.
          setError("");
          setChoice(undefined);
        }
        if (result.state === "running") timer = setTimeout(read, 750);
        else if (result.state === "completed") {
          const store = windowScope.get(nodeId)?.store(projectStore).getState();
          const previous = store?.getProjectById(projectId);
          if (previous && previous.localPath !== result.localPath) {
            store?.updateProject(projectId, {
              localPath: result.localPath,
              ...(previous.gitUrl === previous.localPath && result.localPath
                ? { gitUrl: result.localPath }
                : {}),
            });
          }
        }
      } catch (failure) {
        if (closed) return;
        const unsupported = incompatibility(failure, "get_project_move");
        const existing = await api()
          .get_project({ projectId })
          .catch(() => null);
        if (closed) return;
        if (existing) setStatus({ state: "idle", localPath: existing.localPath });
        setReason(
          unsupported
            ? "Update Orkestrator on this machine to move its folder."
            : `Location unavailable. ${errorText(failure)}`,
        );
      }
    }
    void read();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [api, projectId, available, nodeId, windowScope, refresh, copy.path]);

  async function browse() {
    if (!path) return;
    setError("");
    let hold: ReturnType<typeof holdInTreeScope> | null = null;
    try {
      hold =
        nodeId !== windowScope.findCommandScope()?.nodeId
          ? holdInTreeScope(nodeId, { windowScope, pin: true })
          : null;
      if (hold) await hold.scope;
      const current = path.replace(/[\\/]+$/, "");
      const split = Math.max(current.lastIndexOf("/"), current.lastIndexOf("\\"));
      const parent = await pickHostPath({
        mode: "directory",
        nodeId,
        title: `Choose a parent folder on ${machine}`,
        defaultPath: choice?.parent ?? (current.slice(0, split) || "/"),
      });
      if (parent) setChoice({ parent, name: choice?.name ?? current.slice(split + 1), from: path });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      hold?.release();
    }
  }

  async function confirm() {
    if (!choice || busy) return;
    setSubmitting(true);
    setError("");
    const requestKey = createUuid();
    submitted.current = requestKey;
    try {
      const next = await api().start_project_move({
        projectId,
        expectedPath: choice.from,
        parent: choice.parent,
        folderName: choice.name,
        requestKey,
      });
      setChoice(undefined);
      setStatus(next);
    } catch (failure) {
      // The backend may still have accepted it; the refresh below reconciles.
      setStatus(undefined);
      setError(errorText(failure));
    } finally {
      setSubmitting(false);
      setRefresh((n) => n + 1);
    }
  }
  const locked = disabled || busy || !status || !!blocked;
  return (
    <div className="grid min-w-0 gap-3 p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="break-words text-sm font-medium">{machine}</p>
          {path ? (
            <p className="[overflow-wrap:anywhere] font-mono text-xs text-muted-foreground">
              {path}
            </p>
          ) : (
            !blocked && (
              <div role="status" aria-label="Loading folder">
                <Skeleton className="h-4 w-28" />
              </div>
            )
          )}
          {blocked && <p className="break-words text-xs text-muted-foreground">{blocked}</p>}
        </div>
        {!choice && (
          <Button
            className="shrink-0"
            type="button"
            size="sm"
            variant="outline"
            disabled={locked}
            onClick={browse}
            aria-label={`Move folder on ${machine}`}
          >
            <FolderInput className="size-4" />
            Move…
          </Button>
        )}
      </div>
      {choice && (
        <div className="grid gap-3 border-t border-border pt-3">
          <label className="grid gap-1.5 text-sm font-medium">
            Folder name
            <Input
              autoFocus
              value={choice.name}
              disabled={busy}
              onChange={(e) => setChoice({ ...choice, name: e.target.value })}
            />
          </label>
          <div className="text-xs text-muted-foreground">
            Move to
            <p className="mt-1 [overflow-wrap:anywhere] font-mono text-foreground">
              {choice.parent.replace(/[\\/]+$/, "")}
              {choice.parent.includes("\\") ? "\\" : "/"}
              {choice.name}
            </p>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={browse}>
              Change parent
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setChoice(undefined)}
            >
              Cancel move
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={
                locked ||
                !choice.name.trim() ||
                /[\\/]/.test(choice.name) ||
                [".", ".."].includes(choice.name.trim())
              }
              onClick={confirm}
            >
              Move folder
            </Button>
          </div>
        </div>
      )}
      {busy && !reason && (
        <p role="status" className="text-xs">
          Moving folder… You can close settings.
        </p>
      )}
      {(error || (!busy && !choice && status?.state === "failed")) && (
        <p role="alert" className="break-words text-sm text-failure">
          {error || status?.message}
        </p>
      )}
      {!error && !choice && !busy && status?.state === "completed" && (
        <p role="status" className="text-xs">
          {status.message || "Folder moved."}
        </p>
      )}
      {reason && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="justify-self-start"
          onClick={() => setRefresh((n) => n + 1)}
        >
          Refresh
        </Button>
      )}
    </div>
  );
}
