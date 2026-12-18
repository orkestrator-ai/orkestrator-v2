import type { NodeView } from "@orkestrator/protocol/command-nodes";

/**
 * A portable worker has GitHub access only when its command node trusts its
 * host and the credential has synced (Settings → Machines). There is no
 * sign-in on the worker itself.
 */
export function WorkerGitHubNotice({ node, local }: { node: NodeView; local: boolean }) {
  const ready = node.workerGitHub && node.workerGitHubSync === "synced";
  if (ready && (local || node.workerGitHub?.containers)) return null;
  return (
    <div className="space-y-2 rounded-md border border-amber-400/25 bg-amber-400/5 px-3 py-2 text-xs leading-relaxed">
      {!node.workerGitHub && node.workerGitHubSync ? (
        <p>GitHub access is being removed. Check the connection in Machines.</p>
      ) : node.workerGitHub ? (
        <p>{ready ? "GitHub access is off for containers." : "GitHub access hasn’t synced."}</p>
      ) : (
        <>
          <p>This worker has no GitHub access. Private clones and pull requests will fail.</p>
          <p className="text-amber-200">
            If you trust this host, anyone with admin access to this Docker host can read the GitHub
            token.
          </p>
        </>
      )}
      <details>
        <summary className="cursor-pointer rounded-sm underline underline-offset-2 focus-hairline">
          GitHub settings for {node.displayName}
        </summary>
        <p className="mt-2">
          On the command node, open Settings → Machines → {node.displayName} → GitHub access and
          trust this host to share a credential.{" "}
          {!local && "Turn on “Share with containers” for private clones and pull requests."}
        </p>
      </details>
    </div>
  );
}
