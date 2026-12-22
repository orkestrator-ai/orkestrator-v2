import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown, GitBranch } from "lucide-react";
import { toast } from "sonner";
import {
  gitHubPullRequestKey,
  isPullRequestBranchName,
  type GitHubPullRequestDetail,
  type GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useDelayedFlag } from "@/hooks/useDelayedFlag";
import { useScopeApi } from "@/hooks/useScopeBackend";
import * as githubPullRequests from "@/lib/backend/github-pull-requests";
import { usePullRequestsStore } from "@/stores/pullRequestsStore";
import { errorMessage } from "./pull-request-shared";

type TargetProps = {
  pullRequest: GitHubPullRequestRef;
  detail: GitHubPullRequestDetail;
  configuredTarget: string | null;
};

export function PullRequestTarget(props: TargetProps) {
  const { pullRequest, detail } = props;
  const [open, setOpen] = useState(false);
  const key = gitHubPullRequestKey(pullRequest);
  const saving = usePullRequestsStore((state) => state.mutations.has(`base:${key}`));
  const merging = usePullRequestsStore((state) => state.mutations.has(`merge:${key}`));
  // A state change replies with a whole snapshot, so it never overlaps a retarget.
  const changingState = usePullRequestsStore((state) => state.mutations.has(`state:${key}`));
  if (
    detail.state !== "open" ||
    !detail.baseRef ||
    !(detail.viewerPermissions.canWrite || detail.viewerPermissions.isAuthor)
  ) {
    return (
      <span className="truncate" title={detail.baseRef}>
        {detail.baseRef}
      </span>
    );
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <button
          type="button"
          aria-label={`Change target branch (currently ${detail.baseRef})`}
          title="Change target branch"
          disabled={saving || merging || changingState}
          className="flex min-w-0 items-center gap-1 rounded-md border border-current/20 bg-current/5 px-1.5 py-0.5 hover:bg-current/10 focus-hairline disabled:opacity-60"
        >
          <span className="truncate">{detail.baseRef}</span>
          <ChevronDown className="size-3 shrink-0" aria-hidden />
        </button>
      </DialogTrigger>
      {open && <TargetDialog {...props} saving={saving} onDone={() => setOpen(false)} />}
    </Dialog>
  );
}

function TargetDialog({
  pullRequest,
  detail,
  configuredTarget,
  saving,
  onDone,
}: TargetProps & { saving: boolean; onDone: () => void }) {
  const backend = useScopeApi(githubPullRequests.createGithubPullRequestsApi, githubPullRequests);
  const changeBase = usePullRequestsStore((state) => state.changeBase);
  const [expected] = useState(detail.baseRef);
  const [value, setValue] = useState("");
  const [options, setOptions] = useState<{
    branches: readonly string[];
    truncated: boolean;
  } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const showSaving = useDelayedFlag(saving, { delayMs: 200 });
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const { owner, repo, number } = pullRequest;
  useEffect(() => {
    let active = true;
    void backend.listGitHubRepositoryBranches({ owner, repo }).then(
      (result) => {
        if (active) setOptions(result);
      },
      () => {
        if (active) setLoadError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [backend, owner, repo]);

  const target = value.trim();
  const excluded = (name: string) =>
    name === expected || (!detail.isCrossRepository && name === detail.headRef);
  const matches = (options?.branches ?? []).filter(
    (name) => !excluded(name) && name.toLowerCase().includes(target.toLowerCase()),
  );
  const projectIndex = configuredTarget ? matches.indexOf(configuredTarget) : -1;
  if (configuredTarget && projectIndex > 0) {
    matches.splice(projectIndex, 1);
    matches.unshift(configuredTarget);
  }
  const stale = detail.baseRef !== expected;
  // With a partial or failed branch list, any valid exact name is allowed.
  const exactEntry = loadError || options?.truncated === true;
  const canSave =
    !saving &&
    !stale &&
    !excluded(target) &&
    isPullRequestBranchName(target) &&
    (exactEntry || matches.includes(target));

  const select = (name: string) => {
    setValue(name);
    setError(null);
    requestAnimationFrame(() => confirm.current?.focus());
  };

  const save = async () => {
    if (!canSave) return;
    setError(null);
    try {
      await changeBase(pullRequest, expected, target);
      onDone();
      toast.success(`#${number} now targets ${target}`);
    } catch (reason) {
      setError(errorMessage(reason, "Could not change the target branch."));
    }
  };

  return (
    <DialogContent
      size="md"
      showCloseButton={!saving}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        input.current?.focus();
      }}
    >
      <DialogHeader>
        <DialogTitle>Change target branch</DialogTitle>
        <DialogDescription className="break-all">
          {owner}/{repo} #{number} currently targets <code>{detail.baseRef}</code>.
        </DialogDescription>
      </DialogHeader>
      <div className="min-w-0 space-y-2">
        <label className="text-sm font-medium" htmlFor={inputId}>
          New target branch
        </label>
        <Input
          ref={input}
          id={inputId}
          value={value}
          disabled={saving || stale}
          placeholder="Search branches"
          autoComplete="off"
          spellCheck={false}
          maxLength={1024}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (matches.includes(target)) select(target);
            // Keep an exact name the partial list lacks rather than swapping
            // it for the one listed branch that contains it.
            else if (exactEntry && canSave) confirm.current?.focus();
            else if (matches.length === 1 && matches[0]) select(matches[0]);
            else if (canSave) confirm.current?.focus();
          }}
          className="font-mono text-sm"
        />
        {loadError ? (
          <p role="status" className="text-xs text-muted-foreground">
            Couldn’t load branches. Enter the exact branch name.
          </p>
        ) : !options ? (
          <div role="status" aria-label="Loading branches" className="space-y-1">
            <Skeleton className="h-8" />
            <Skeleton className="h-8" />
          </div>
        ) : (
          <>
            <div className="max-h-48 overflow-y-auto">
              {matches.map((name) => (
                <button
                  key={name}
                  type="button"
                  aria-pressed={target === name}
                  disabled={saving || stale}
                  title={name}
                  className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent focus-hairline aria-pressed:bg-accent"
                  onClick={() => select(name)}
                >
                  <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="truncate font-mono">{name}</span>
                  {name === configuredTarget && (
                    <span className="shrink-0 text-xs text-muted-foreground">Project target</span>
                  )}
                  {target === name && <Check className="ml-auto size-4 shrink-0" aria-hidden />}
                </button>
              ))}
            </div>
            {matches.length === 0 && !options.truncated && (
              <p role="status" className="text-xs text-muted-foreground">
                {target ? "No matching target branch." : "No other target branches available."}
              </p>
            )}
            {options.truncated && (
              <p className="text-xs text-muted-foreground">
                Only some branches are listed. You can enter an exact name.
              </p>
            )}
          </>
        )}
      </div>
      <p className="text-sm text-muted-foreground">
        Changing the target can change the diff and make review comments outdated.
      </p>
      {(stale || error) && (
        <p role="alert" className="break-words text-sm text-failure">
          {stale ? "The target branch changed. Close and reopen this dialog to review it." : error}
        </p>
      )}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="outline" disabled={saving}>
            Cancel
          </Button>
        </DialogClose>
        <Button ref={confirm} disabled={!canSave} onClick={() => void save()}>
          {showSaving ? "Changing…" : "Change target"}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
