import { useCallback, useState } from "react";
import { KeyRound } from "lucide-react";
import { AGENT_PLATFORM_LABELS, isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { requestGlobalSettings } from "@/lib/settings-navigation";
import { useSessionMachineName } from "@/components/layout/AgentInfoAccountSection";
import { HostProviderSignIn } from "@/components/settings/HostProviderSignIn";
import { CursorSdkSignIn } from "@/components/settings/agent/CursorSdkSignIn";
import { AccountMachineProvider } from "@/components/settings/account-machine";
import { Button } from "@/components/ui/button";
import { ClaudeAuthRecoveryCard } from "@/components/claude/ClaudeAuthRecoveryCard";

type Retry = {
  label: string;
  run: () => void;
  verify?: () => Promise<boolean>;
  disabled?: boolean;
  error?: string | null;
  pending?: boolean;
};
/** The card reports successes only; other settled results need no refresh here. */
const ignoreSettledResult = () => undefined;

export function MachineAuthRecovery({
  platform,
  containerId,
  error,
  failureAt,
  retry,
}: {
  platform: string;
  containerId: string;
  error: string;
  failureAt?: string;
  retry?: Retry;
}) {
  const { scope } = useScopesWithCommandFallback();
  const name = useSessionMachineName();
  const machine = scope.role === "command" ? null : scope.nodeId;
  // Only a login that succeeded while this card was shown: a failed or
  // cancelled attempt, or a success the machine held before the refusal, did
  // not change anything this container is waiting for.
  const [updated, setUpdated] = useState(false);
  const markUpdated = useCallback(() => setUpdated(true), []);
  const clearUpdated = useCallback(() => setUpdated(false), []);
  const [since] = useState(() => new Date().toISOString());
  if (platform === "codex" || platform === "claude")
    return (
      <ClaudeAuthRecoveryCard
        platform={platform}
        containerId={containerId}
        placement="pinned"
        error={error}
        failureAt={failureAt ?? since}
        afterSignIn={retry}
      />
    );
  if (!isAgentPlatform(platform) || platform === "antigravity") return null;
  const label = AGENT_PLATFORM_LABELS[platform];
  const heading = `Sign in to ${label} on ${name ?? "this machine"}`;
  return (
    <section
      aria-label={heading}
      className="min-w-0 space-y-3 rounded-lg border border-border/70 bg-zinc-900/90 p-3 text-xs"
    >
      <h3 className="flex items-center gap-2 font-medium">
        <KeyRound className="size-4" aria-hidden="true" />
        {heading}
      </h3>
      <p className="text-muted-foreground">
        Signing in updates the login for all environments that share it on this machine.{" "}
        {retry ? "Retry the step" : "Resend your message"} when the container picks up the login.
      </p>
      <AccountMachineProvider value={{ machine, name }}>
        {platform === "cursor" ? (
          <CursorSdkSignIn credentialRevision={containerId} recovery />
        ) : platform === "pi" || platform === "grok" ? (
          <HostProviderSignIn
            platform={platform}
            status={{ state: "needs-auth" }}
            onChange={ignoreSettledResult}
            onSucceeded={markUpdated}
            onAttemptStart={clearUpdated}
          />
        ) : (
          <Button size="sm" onClick={() => requestGlobalSettings("opencode", machine)}>
            Open provider sign-in
          </Button>
        )}
      </AccountMachineProvider>
      {updated && (
        <p role="status" className="text-muted-foreground">
          The machine login changed. Allow up to a minute for this container to update.
        </p>
      )}
      {retry && (
        <Button size="sm" variant="outline" disabled={retry.disabled} onClick={retry.run}>
          {retry.label}
        </Button>
      )}
      {retry?.error && (
        <p role="alert" className="text-failure">
          {retry.error}
        </p>
      )}
    </section>
  );
}
