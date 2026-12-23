import { useCallback, useId, useState, useEffect, useLayoutEffect, useRef } from "react";
import type {
  NodeView,
  WorkerGitHubAccess,
  WorkerGitHubSource,
} from "@orkestrator/protocol/command-nodes";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SegmentedSelector } from "@/components/ui/segmented-selector";
import { Switch } from "@/components/ui/switch";
import { setWorkerGithubAccess } from "@/lib/backend/command-nodes";
import { cn } from "@/lib/utils";
import { MachineSection, FormError } from "./machine-ui";

export function syncMessage(node: NodeView) {
  const trusted = !!node.workerGitHub;
  switch (node.workerGitHubSync) {
    case "pending":
      return trusted
        ? "Waiting for this worker to sync."
        : "Removal pending. The worker may still have access until it reconnects.";
    case "failed":
      return "Sync failed. Check the connection and worker version. Access may still reflect the previous settings.";
    case "unavailable":
      return "No usable GitHub credential on the command node. Sign in there or use a dedicated token.";
    case "synced":
      return trusted
        ? "Credential synced. Container updates can take a moment."
        : "Credential removed. Container updates can take a moment.";
  }
}

/** Where the focus goes when the control that had it is gone: Edit on the
 * summary; on the form its sync state, or the trust switch without one. */
const FOCUS_AFTER_CHANGE =
  "[data-worker-github-edit], [data-worker-github-status], [data-worker-github-trust]";

/**
 * A worker's GitHub access: one line with an Edit button while it is set up
 * and synced, and the whole form otherwise, so an unfinished or failing setup
 * is never out of sight.
 */
export function WorkerGitHubSection({
  node: listed,
  startEditing = false,
  onSaved,
}: {
  node: NodeView;
  /** Open on the form even when access works, for a request to change it. */
  startEditing?: boolean | undefined;
  onSaved: () => void;
}) {
  // What a save answered with, shown until the list has something newer: the
  // list can still say "synced" for a token this save replaced, and keeps
  // saying it when its refresh fails.
  const [answer, setAnswer] = useState<NodeView | null>(null);
  const [answeredOver, setAnsweredOver] = useState(listed);
  if (listed !== answeredOver) {
    setAnsweredOver(listed);
    setAnswer(null);
  }
  const node = answer ?? listed;

  const access = node.workerGitHub;
  const policy = JSON.stringify(access);
  const [formPolicy, setFormPolicy] = useState(policy);
  // Also true once a draft is started, so a sync that finishes meanwhile does
  // not fold the form over it.
  const [editing, setEditing] = useState(startEditing);
  const keepEditing = useCallback(() => setEditing(true), []);
  // Counts finished edits: each one restarts the form from what is saved.
  const [edits, setEdits] = useState(0);
  if (policy !== formPolicy) {
    // The saved choice changed, here or on another client: the form restarts from it.
    setFormPolicy(policy);
    setEditing(false);
  }

  const working = access && node.workerGitHubSync === "synced" ? access : null;
  const summarised = working && !editing ? working : null;
  const folded = summarised !== null;
  const formKey = `${edits}:${policy}`;

  const container = useRef<HTMLDivElement>(null);
  const focusNext = useRef<string | null>(null);
  const hadFocus = useRef(false);
  /** Nothing outside this section has the focus: only the page or dialog around it. */
  const focusIsFree = () => {
    const active = document.activeElement;
    return !active || active.contains(container.current);
  };
  // Edit, Cancel, Save and a finished sync each remove the control in use; hand
  // the focus to what replaces it. A layout effect, so it comes before the
  // dialog's own focus recovery.
  useLayoutEffect(() => {
    const target =
      focusNext.current ?? (hadFocus.current && focusIsFree() ? FOCUS_AFTER_CHANGE : null);
    focusNext.current = null;
    if (target) container.current?.querySelector<HTMLElement>(target)?.focus();
  }, [folded, formKey]);

  const finishEditing = () => {
    setEditing(false);
    setEdits((count) => count + 1);
  };
  const cancel = () => {
    focusNext.current = FOCUS_AFTER_CHANGE;
    finishEditing();
  };
  return (
    <div
      ref={container}
      // React reports no blur for an element it removes, so this stays true then.
      onFocus={() => {
        hadFocus.current = true;
      }}
      onBlur={() => {
        hadFocus.current = false;
      }}
    >
      {summarised ? (
        <MachineSection
          title="GitHub access"
          testId="worker-github"
          description={
            <>
              <span className="text-success">On and synced</span>
              {summarised.source === "dedicated"
                ? " · Dedicated token"
                : " · Command node credential"}
              {summarised.containers
                ? " · Shared with containers"
                : " · Not shared with containers"}
            </>
          }
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="shrink-0"
              data-worker-github-edit=""
              aria-label="Edit GitHub access"
              onClick={() => {
                focusNext.current = "[data-worker-github-trust]";
                setEditing(true);
              }}
            >
              Edit
            </Button>
          }
        />
      ) : (
        <MachineSection
          title="GitHub access"
          testId="worker-github"
          description="Allow this portable worker to use private repositories and run pull request steps."
        >
          <WorkerGitHubForm
            key={formKey}
            node={node}
            onDraft={keepEditing}
            onSaved={(updated) => {
              // A save takes a while: leave the focus alone if the user moved on.
              if (focusIsFree() || container.current?.contains(document.activeElement)) {
                focusNext.current = FOCUS_AFTER_CHANGE;
              }
              setAnswer(updated);
              finishEditing();
              onSaved();
            }}
            // Kept when the sync stops working mid-edit, so a draft can always be discarded.
            {...(access && editing ? { onSkip: cancel, skipLabel: "Cancel" } : {})}
          />
        </MachineSection>
      )}
    </div>
  );
}

export function WorkerGitHubForm({
  node,
  onSaved,
  onDraft,
  copying = false,
  onSkip,
  skipLabel = "Copy without sharing",
  beforeSave,
}: {
  node: NodeView;
  onSaved: (updated: NodeView, requested: WorkerGitHubAccess) => void;
  /** Runs when the form starts to differ from what is saved. */
  onDraft?: () => void;
  copying?: boolean;
  onSkip?: () => void;
  skipLabel?: string;
  /** Runs before the write; resolving false cancels it without an error. */
  beforeSave?: () => Promise<boolean>;
}) {
  const id = useId();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const saved = node.workerGitHub;
  const [trusted, setTrusted] = useState(copying || !!saved);
  const [source, setSource] = useState<WorkerGitHubSource>(saved?.source ?? "command");
  const [containers, setContainers] = useState(saved?.containers ?? copying);
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const dirty =
    trusted !== !!saved ||
    (trusted && (source !== saved?.source || containers !== saved?.containers || !!token.trim()));
  const dedicated = trusted && source === "dedicated";
  const needsToken = dedicated && saved?.source !== "dedicated" && !token.trim();
  useEffect(() => {
    if (dirty) onDraft?.();
  }, [dirty, onDraft]);
  async function save() {
    setSaving(true);
    setError(false);
    try {
      if (beforeSave && !(await beforeSave())) return;
      const updated = await setWorkerGithubAccess({
        nodeId: node.nodeId,
        trusted,
        ...(trusted ? { source, containers } : {}),
        ...(dedicated && token.trim() ? { token: token.trim() } : {}),
      });
      setToken("");
      if (mounted.current) onSaved(updated, { source, containers });
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }
  const message = syncMessage(node);
  const syncProblem = node.workerGitHubSync === "failed" || node.workerGitHubSync === "unavailable";
  return (
    <div className="space-y-3 rounded-md border border-zinc-800 p-3 text-xs text-zinc-300">
      {/* First, so a failed sync shows without scrolling to the end of the form. */}
      {!copying && message && (
        <p
          role="status"
          // Takes the focus when a save or Cancel removes the button that had it.
          tabIndex={-1}
          data-worker-github-status=""
          className={cn(
            "rounded-sm focus-hairline [--focus-hairline-offset:3px]",
            syncProblem && "text-failure",
          )}
        >
          {message}
        </p>
      )}
      <p id={`${id}-worker-risk`} className="leading-relaxed text-amber-300">
        Anyone with admin access to this Docker host can read the token and use its GitHub
        permissions.
      </p>
      {!copying && (
        <div className="flex items-center justify-between gap-3 border-t border-zinc-800 pt-3">
          <div className="space-y-1">
            <Label htmlFor={`${id}-worker-trust`} className="text-sm">
              Trust this host with GitHub access
            </Label>
            <p className="text-muted-foreground">
              Off by default. Without it, this worker has no GitHub access.
            </p>
          </div>
          <Switch
            data-worker-github-trust=""
            id={`${id}-worker-trust`}
            aria-describedby={`${id}-worker-risk`}
            checked={trusted}
            disabled={saving}
            onCheckedChange={(value) => {
              setTrusted(value);
              setToken("");
            }}
          />
        </div>
      )}
      {trusted && (
        <>
          <SegmentedSelector<WorkerGitHubSource>
            ariaLabel="GitHub credential"
            value={source}
            disabled={saving}
            options={[
              { value: "command", label: "Command node" },
              { value: "dedicated", label: "Dedicated token" },
            ]}
            onValueChange={(value) => {
              setSource(value);
              setToken("");
            }}
          />
          {dedicated ? (
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-worker-pat`}>GitHub personal access token</Label>
              <Input
                type="password"
                id={`${id}-worker-pat`}
                autoComplete="off"
                spellCheck={false}
                value={token}
                onChange={(event) => setToken(event.target.value)}
                disabled={saving}
                placeholder={
                  saved?.source === "dedicated"
                    ? "Saved · enter a replacement"
                    : "Enter a token for this worker"
                }
              />
              <p>Use the minimum repository permissions needed. Both machines store this token.</p>
            </div>
          ) : (
            <p>
              Recommended for a trusted host. Changes to the command node’s GitHub credential sync
              automatically.
            </p>
          )}
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor={`${id}-worker-containers`} className="text-sm">
              Share with containers
            </Label>
            <Switch
              id={`${id}-worker-containers`}
              checked={containers}
              disabled={saving}
              onCheckedChange={setContainers}
            />
          </div>
          <p className="leading-relaxed text-zinc-400">
            Local environments have access. Sharing also lets agents in every container on this
            worker read the token.
          </p>
        </>
      )}
      {!trusted && saved && (
        <p>
          Saving removes access on the next sync. Revoke the token on GitHub if someone may have
          copied it.
        </p>
      )}
      {error && (
        <FormError message="Could not save GitHub access. Check the token and the command node connection." />
      )}
      <div className={copying || onSkip ? "flex flex-wrap justify-end gap-2" : "contents"}>
        {onSkip && (
          <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onSkip}>
            {skipLabel}
          </Button>
        )}
        {(copying || dirty || saving || error) && (
          <Button
            type="button"
            size="sm"
            aria-describedby={`${id}-worker-risk`}
            disabled={saving || needsToken}
            onClick={() => void save()}
          >
            {saving
              ? "Saving…"
              : copying
                ? "Trust host and copy"
                : !trusted
                  ? "Remove GitHub access"
                  : saved
                    ? "Save GitHub access"
                    : "Trust host and share"}
          </Button>
        )}
      </div>
    </div>
  );
}
