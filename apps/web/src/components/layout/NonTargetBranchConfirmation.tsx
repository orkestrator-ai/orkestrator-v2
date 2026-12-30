import { AlertTriangle } from "lucide-react";
import {
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import type { PrTargetMismatch } from "@/lib/pr-target-mismatch";
import { MergePullRequestLink, type MergePullRequest } from "./MergePullRequestLink";

/**
 * The last step before merging into a branch other than the configured
 * target: the user accepts, or goes back to the options.
 */
export function NonTargetBranchConfirmation({
  mismatch,
  later,
  pullRequest = null,
  prLabel = "this pull request",
  acceptDisabled,
  onBack,
  onAccept,
}: {
  mismatch: PrTargetMismatch;
  later: boolean;
  pullRequest?: MergePullRequest | null;
  prLabel?: string;
  acceptDisabled: boolean;
  onBack: () => void;
  onAccept: () => void;
}) {
  return (
    <AlertDialogContent data-testid="merge-non-target-confirmation">
      <AlertDialogHeader>
        <AlertDialogTitle className="flex items-center gap-2">
          <AlertTriangle className="h-5 w-5 shrink-0 text-failure" aria-hidden />
          Merge into non-target branch?
        </AlertDialogTitle>
        {pullRequest && <MergePullRequestLink pullRequest={pullRequest} />}
        <AlertDialogDescription>
          {later ? "Auto-merge will merge" : "This will merge"} {prLabel} into{" "}
          <code className="font-mono text-xs font-medium text-failure [overflow-wrap:anywhere]">
            {mismatch.actual}
          </code>
          , but the target branch set in this project&apos;s settings is{" "}
          <code className="font-mono text-xs [overflow-wrap:anywhere]">{mismatch.configured}</code>.
          Do you wish to accept?
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel
          onClick={(event) => {
            event.preventDefault();
            onBack();
          }}
        >
          Cancel
        </AlertDialogCancel>
        <Button type="button" variant="destructive" disabled={acceptDisabled} onClick={onAccept}>
          {later ? "Accept and turn on auto-merge" : "Accept and merge"}
        </Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}
