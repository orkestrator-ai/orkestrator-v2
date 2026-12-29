import { useEffect, useRef, useState } from "react";
import { FolderOpen, Loader2 } from "lucide-react";
import type { NodeClient } from "@orkestrator/protocol/node-client";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { ProjectCopyOptions } from "@orkestrator/protocol/project-copy";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useDelayedFlag } from "@/hooks/useDelayedFlag";
import { holdInTreeScope, type InTreeScopeHold } from "@/lib/federation/in-tree-scopes";
import { hostFolderName, joinHostPath, parentDirectory } from "@/lib/github-clone";
import { listHostDirectoryOn, pickHostPath } from "@/lib/host-path-picker";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";

type ProjectCopyTarget = ProjectCopyOptions["targets"][number];

/** Settles with `work`, or rejects as soon as `signal` aborts. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function errorSentence(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).trim();
  return /[.!?]$/.test(message) ? message : `${message}.`;
}

/** The folder to browse from: the parent of `path`, when it is one the machine can resolve. */
function browseStart(path: string): string | undefined {
  const parent = parentDirectory(path);
  return parent && /^([\\/~]|[A-Za-z]:)/.test(parent) ? parent : undefined;
}

/**
 * Where a copy goes when `chosen` was picked: a folder called `name` inside
 * it, or `chosen` itself when it already is an empty folder of that name. A
 * machine too old to say whether it is empty gets a folder inside, which the
 * copy accepts either way.
 */
async function locationInside(client: NodeClient, chosen: string, name: string): Promise<string> {
  if (hostFolderName(chosen) === name) {
    // Not judged by the entries: the listing leaves out broken links and follows
    // a link to a folder, and the copy refuses both.
    const listing = await listHostDirectoryOn(client, chosen);
    if (listing.path === chosen && listing.emptyDirectory) return chosen;
  }
  return joinHostPath(chosen, name);
}

/**
 * Where on `target` a project copy goes: a path to type, or a folder browsed
 * on that machine. Key it by the machine: unmounting (another machine, the
 * dialog closing) ends a browse in progress and releases its connection, so an
 * answer never reaches another machine's location.
 */
export function ProjectCopyLocation({
  target,
  projectName,
  value,
  invalid,
  disabled,
  onChange,
  onResolvingChange,
}: {
  target: ProjectCopyTarget;
  projectName: string;
  value: string;
  /** Why `value` cannot be used, if so. */
  invalid: string | null;
  disabled: boolean;
  onChange: (location: string) => void;
  /**
   * Whether a folder has been picked whose location is still being worked out.
   * Until it ends `value` is the previous location, which must not be copied to.
   */
  onResolvingChange: (resolving: boolean) => void;
}) {
  const { windowScope } = useScopesWithCommandFallback();
  const browse = useRef<AbortController | null>(null);
  /** Waiting for the machine, rather than for the user's choice in the picker. */
  const [waiting, setWaiting] = useState(false);
  const showWaiting = useDelayedFlag(waiting, { delayMs: 300, minVisibleMs: 400 });
  const [browseError, setBrowseError] = useState<string | null>(null);

  const stopBrowsing = () => browse.current?.abort();
  useEffect(() => () => browse.current?.abort(), []);
  // The copy was started while the machine was still connecting.
  useEffect(() => {
    if (disabled) browse.current?.abort();
  }, [disabled]);

  const browseFolders = async (button: HTMLElement) => {
    if (browse.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    browse.current = controller;
    setBrowseError(null);
    setWaiting(true);
    const nodeId = target.nodeId as BackendId;
    const name =
      hostFolderName(value) ??
      hostFolderName(target.defaultLocation ?? "") ??
      projectName.replace(/[\\/]+/g, "-");
    let hold: InTreeScopeHold | null = null;
    try {
      // The picker browses only a machine this window has a connection to.
      const command = windowScope.findCommandScope();
      if (command?.nodeId !== nodeId) hold = holdInTreeScope(nodeId, { windowScope, pin: true });
      const scope = hold ? await unlessAborted(hold.scope, signal) : command!;
      // A connection opened earlier can outlive its machine: read the home
      // folder first, so an unreachable one is reported here, beside the field.
      if (hold) await unlessAborted(listHostDirectoryOn(scope.client, undefined), signal);
      setWaiting(false);
      const chosen = await pickHostPath({
        mode: "directory",
        nodeId,
        title: `Choose a folder on ${target.nodeName}. The copy goes into a new folder, “${name}”, inside it.`,
        defaultPath: browseStart(value) ?? browseStart(target.defaultLocation ?? ""),
        signal,
        returnFocus: button,
      });
      signal.throwIfAborted();
      // The picker cancels itself when the machine's connection closes.
      if (scope.disposed) throw new Error("Its connection was closed.");
      if (!chosen) return;
      setWaiting(true);
      onResolvingChange(true);
      onChange(await unlessAborted(locationInside(scope.client, chosen, name), signal));
    } catch (error) {
      if (!signal.aborted) setBrowseError(errorSentence(error));
    } finally {
      hold?.release();
      if (browse.current === controller) browse.current = null;
      setWaiting(false);
      // Also reached when this unmounts, which aborts the browse.
      onResolvingChange(false);
    }
  };

  return (
    <section className="space-y-2">
      <Label htmlFor="project-copy-location" className="text-sm font-medium">
        Location on {target.nodeName}
      </Label>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Input
          id="project-copy-location"
          value={value}
          disabled={target.hasProject || disabled}
          onChange={(event) => {
            // Typing takes over from a browse that is still waiting.
            stopBrowsing();
            setBrowseError(null);
            onChange(event.target.value);
          }}
          spellCheck={false}
          className="min-w-0 font-mono sm:flex-1"
          placeholder="/path/on/that/machine"
          aria-invalid={invalid ? true : undefined}
        />
        {target.hasProject ? null : (
          // Not `disabled` while it waits: that would drop the focus the
          // folder browser gives back when it closes.
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            aria-disabled={waiting || undefined}
            aria-label={`Browse folders on ${target.nodeName}`}
            onClick={(event) => void browseFolders(event.currentTarget)}
          >
            {showWaiting ? <Loader2 className="animate-spin" /> : <FolderOpen />}
            Browse
          </Button>
        )}
      </div>
      {invalid ? <p className="text-xs text-failure">{invalid}</p> : null}
      {showWaiting ? (
        <p role="status" className="text-xs text-muted-foreground">
          Waiting for {target.nodeName}…
        </p>
      ) : null}
      {browseError ? (
        <p role="alert" className="text-xs text-failure [overflow-wrap:anywhere]">
          Could not browse {target.nodeName}: {browseError} You can still type the location.
        </p>
      ) : null}
    </section>
  );
}
