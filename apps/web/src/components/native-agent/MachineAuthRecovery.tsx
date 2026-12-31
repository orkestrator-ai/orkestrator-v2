import { useCallback, useEffect, useState } from "react";
import { KeyRound } from "lucide-react";
import { AGENT_PLATFORM_LABELS, isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { agentTerminalSignInCommand } from "@/lib/agent-sign-in";
import { isBackendOnAnotherDevice } from "@/lib/gateway-url";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { requestGlobalSettings } from "@/lib/settings-navigation";
import { useScopeBackend } from "@/hooks/useScopeBackend";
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

/** The terminal command a machine needs because it cannot run the sign-in itself. */
function useTerminalOnlySignIn(platform: string, enabled: boolean): string | undefined {
  const nodeBackend = useScopeBackend();
  const [command, setCommand] = useState<string>();
  useEffect(() => {
    if (!enabled || !isAgentPlatform(platform)) return;
    let active = true;
    void nodeBackend
      .getAgentSignInStatus(platform)
      .then((status) => {
        if (active && status?.signIn?.kind === "terminal")
          setCommand(agentTerminalSignInCommand(platform, { awayFromBrowser: true }));
      })
      // An unreadable status leaves the card's own sign-in, which reports errors.
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [enabled, nodeBackend, platform]);
  return command;
}

/**
 * Signs the machine a session runs on in, from this client. For a container
 * that shares its machine's login, and for a session on another machine whose
 * CLI would open the page over there (`signsInThroughMachine`).
 */
export function MachineAuthRecovery({
  platform,
  containerId,
  error,
  failureAt,
  retry,
}: {
  platform: string;
  /** Absent for a session that runs on the machine itself. */
  containerId?: string;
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
  // A host older than the sign-in this card runs reports a terminal route.
  const terminalOnly = useTerminalOnlySignIn(platform, !containerId);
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
  if (!isAgentPlatform(platform) || (platform === "antigravity" && containerId)) return null;
  const label = AGENT_PLATFORM_LABELS[platform];
  // The machine the session runs on, which may not be the one in front of the user.
  const elsewhere = isBackendOnAnotherDevice(scope);
  const heading = `Sign in to ${label} on ${name ?? (elsewhere ? "the host" : "this machine")}`;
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
        Signing in updates the login for all environments that share it on{" "}
        {elsewhere ? "that" : "this"} machine. {retry ? "Retry the step" : "Resend your message"}{" "}
        {containerId ? "when the container picks up the login." : "after you sign in."}
      </p>
      <AccountMachineProvider value={{ machine, name }}>
        {platform === "cursor" ? (
          <CursorSdkSignIn credentialRevision={containerId ?? machine ?? ""} recovery />
        ) : terminalOnly ? (
          <p>
            Orkestrator on that machine is too old to sign in from here. Update it, or open a
            terminal in this environment and run{" "}
            <code className="rounded bg-background/70 px-1.5 py-0.5">{terminalOnly}</code>. The page
            may open on that machine.
          </p>
        ) : platform === "pi" || platform === "grok" || platform === "antigravity" ? (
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
          {containerId
            ? "The machine login changed. Allow up to a minute for this container to update."
            : `Signed in. ${retry ? "Retry the step" : "Resend your message"} to continue.`}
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
