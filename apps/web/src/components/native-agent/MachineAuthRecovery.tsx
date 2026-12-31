import { useCallback, useEffect, useState } from "react";
import { KeyRound, Loader2 } from "lucide-react";
import { AGENT_PLATFORM_LABELS, isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { NativeAgentAuthStatus } from "@orkestrator/protocol/native-agent";
import { agentTerminalSignInCommand, machineSignInBlock } from "@/lib/agent-sign-in";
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

const MACHINE_SIGN_IN_PLATFORMS: readonly string[] = ["grok", "pi", "antigravity"];

type MachineSignIn =
  | { state: "checking" }
  | { state: "failed" }
  | { state: "ready" }
  /** The machine must not or cannot run it; `reason` says why and what to do. */
  | { state: "blocked"; reason: string }
  /** The machine predates signing in from a client. */
  | { state: "terminal"; command: string };

/**
 * Whether the session's machine can sign `platform` in for this client. A
 * sign-in may start only once the machine has said so: an old one could open
 * the page on its own desktop. The answer belongs to the machine, platform and
 * attempt that asked, so a changed scope starts over at "checking".
 */
function useMachineSignIn(platform: string): { signIn: MachineSignIn; checkAgain: () => void } {
  const nodeBackend = useScopeBackend();
  const { scope } = useScopesWithCommandFallback();
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<{
    nodeBackend: typeof nodeBackend;
    platform: string;
    attempt: number;
    status: NativeAgentAuthStatus | null;
  } | null>(null);
  useEffect(() => {
    if (!MACHINE_SIGN_IN_PLATFORMS.includes(platform) || !isAgentPlatform(platform)) return;
    let active = true;
    const settle = (status: NativeAgentAuthStatus | null) => {
      if (active) setAnswer({ nodeBackend, platform, attempt, status });
    };
    void nodeBackend
      .getAgentSignInStatus(platform)
      .then((status) => settle(typeof status?.state === "string" ? status : null))
      .catch(() => settle(null));
    return () => {
      active = false;
    };
  }, [attempt, nodeBackend, platform]);
  const checkAgain = useCallback(() => setAttempt((count) => count + 1), []);

  const read = (): MachineSignIn => {
    if (
      answer?.nodeBackend !== nodeBackend ||
      answer.platform !== platform ||
      answer.attempt !== attempt
    )
      return { state: "checking" };
    const { status } = answer;
    if (!status) return { state: "failed" };
    const command = agentTerminalSignInCommand(platform, { awayFromBrowser: true });
    if (status.signIn?.kind === "terminal" && command) return { state: "terminal", command };
    const reason = machineSignInBlock(platform, status, scope);
    return reason ? { state: "blocked", reason } : { state: "ready" };
  };
  return { signIn: read(), checkAgain };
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
  const { signIn, checkAgain } = useMachineSignIn(platform);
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
  const thatMachine = elsewhere ? "that machine" : "this machine";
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
        ) : platform === "pi" || platform === "grok" || platform === "antigravity" ? (
          signIn.state === "ready" ? (
            <HostProviderSignIn
              platform={platform}
              status={{ state: "needs-auth" }}
              onChange={ignoreSettledResult}
              onSucceeded={markUpdated}
              onAttemptStart={clearUpdated}
            />
          ) : signIn.state === "checking" ? (
            <p role="status" className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              Checking how {thatMachine} signs in…
            </p>
          ) : (
            <div className="space-y-2">
              {signIn.state === "failed" ? (
                <p role="alert" className="text-failure">
                  Could not ask {thatMachine} how it signs in.
                </p>
              ) : signIn.state === "blocked" ? (
                <p>{signIn.reason}</p>
              ) : (
                <p>
                  Orkestrator on {thatMachine} is too old to sign in from here. Update it, or open a
                  terminal on {thatMachine} and run{" "}
                  <code className="rounded bg-background/70 px-1.5 py-0.5">{signIn.command}</code>
                  {platform === "pi" ? (
                    <>
                      , then enter{" "}
                      <code className="rounded bg-background/70 px-1.5 py-0.5">/login</code> in Pi
                    </>
                  ) : null}
                  . The page may open on {thatMachine}.
                </p>
              )}
              <Button type="button" size="sm" variant="outline" onClick={checkAgain}>
                Check again
              </Button>
            </div>
          )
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
