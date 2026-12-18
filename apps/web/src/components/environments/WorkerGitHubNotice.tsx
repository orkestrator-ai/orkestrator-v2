import { useState } from "react";
import type { NodeView } from "@orkestrator/protocol/command-nodes";
import { GitHubCliSetup } from "@/components/github/GitHubCliSetup";
import type { GitHubCliStatus } from "@/lib/backend";

export function WorkerGitHubNotice({ node, local }: { node: NodeView; local: boolean }) {
  const [status, setStatus] = useState<GitHubCliStatus>();
  const ready = node.workerGitHub && node.workerGitHubSync === "synced";
  const available = node.workerGitHub
    ? ready && (local || node.workerGitHub.containers)
    : status?.authenticated && (local || status.workerContainers);
  if (available) return null;
  return (
    <div className="space-y-2 rounded-md border border-amber-400/25 bg-amber-400/5 px-3 py-2 text-xs leading-relaxed">
      {!node.workerGitHub && node.workerGitHubSync ? (
        <p>GitHub access is being removed. Check the connection in Machines.</p>
      ) : node.workerGitHub ? (
        <p>{ready ? "GitHub access is off for containers." : "GitHub access hasn’t synced."}</p>
      ) : (
        <>
          <p className="text-amber-200">
            Anyone with admin access to this Docker host can read the GitHub token.
          </p>
          <GitHubCliSetup workerId={node.nodeId} onStatusChange={setStatus} />
        </>
      )}
      <details>
        <summary className="cursor-pointer rounded-sm underline underline-offset-2 focus-hairline">
          GitHub settings for {node.displayName}
        </summary>
        <p className="mt-2">
          On the command node, open Settings → Machines → {node.displayName} → GitHub access. Sign
          in on the worker or trust this host to share a credential.{" "}
          {!local && "Turn on “Share with containers” for private clones and pull requests."}
        </p>
      </details>
    </div>
  );
}
