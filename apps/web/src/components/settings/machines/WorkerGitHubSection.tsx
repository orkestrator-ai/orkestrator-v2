import { useId, useState, useEffect, useRef } from "react";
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

export function WorkerGitHubSection({ node, onSaved }: { node: NodeView; onSaved: () => void }) {
  return (
    <MachineSection
      title="GitHub access"
      testId="worker-github"
      description="Allow this portable worker to use private repositories and run pull request steps."
    >
      <WorkerGitHubForm node={node} onSaved={onSaved} />
    </MachineSection>
  );
}

export function WorkerGitHubForm({
  node,
  onSaved,
  copying = false,
  onSkip,
  skipLabel = "Copy without sharing",
  beforeSave,
}: {
  node: NodeView;
  onSaved: (updated: NodeView, requested: WorkerGitHubAccess) => void;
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
  return (
    <div className="space-y-3 rounded-md border border-zinc-800 p-3 text-xs text-zinc-300">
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
      {!copying && message && !dirty && <p role="status">{message}</p>}
      {error && (
        <FormError message="Could not save GitHub access. Check the token and the command node connection." />
      )}
      <div className={copying ? "flex flex-wrap justify-end gap-2" : "contents"}>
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
