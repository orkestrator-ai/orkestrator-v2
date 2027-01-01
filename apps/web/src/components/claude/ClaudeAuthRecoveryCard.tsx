import { useContainerLoginScope } from "@/hooks/useContainerLoginScope";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { Check, KeyRound, Loader2, LogIn, RefreshCw, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AgentAccountLoginPanel } from "@/components/settings/AgentAccountLoginPanel";
import { useOptionalTerminalContext } from "@/contexts/TerminalContext";
import { useAgentAccountReauth } from "@/hooks/useAgentAccountReauth";
import { agentAccountDisplayName, useActiveAgentAccount } from "@/hooks/useActiveAgentAccount";
import { useSessionMachineName } from "@/components/layout/AgentInfoAccountSection";
import { useConfigStore } from "@/stores/configStore";
import { backendOnThisDevice } from "@/lib/gateway-url";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { CLAUDE_CONTAINER_AUTH_LOGIN_COMMAND, CLAUDE_AUTH_LOGIN_COMMAND } from "@/lib/claude-auth";

/** How often a verified follow-up asks whether the container has the new login. */
export const FOLLOW_UP_VERIFY_POLL_MS = 3_000;
/**
 * How long it keeps asking. A shared container receives a machine login on
 * the next login-watcher pass (up to a minute) and then needs its idle bridge
 * replaced, so a single read straight after sign-in is usually too early.
 */
export const FOLLOW_UP_VERIFY_TIMEOUT_MS = 3 * 60_000;

interface ClaudeAuthRecoveryCardProps {
  platform?: "claude" | "codex";
  isolated?: boolean;
  error: string;
  failureAt?: string;
  containerId?: string;
  /**
   * `transcript` pads itself like a transcript row. `pinned` brings no padding
   * of its own, for a slot that already has it: above the composer, or among
   * the cards at the end of the transcript.
   */
  placement?: "transcript" | "pinned";
  /**
   * The backend holds the refused message and, when this machine's login is
   * renewed by any client, sends it again (or, for a turn the login failed
   * part-way through, asks Claude to continue it). Without it the card asks
   * the user to resend it.
   */
  resendsAfterSignIn?: boolean;
  /** Retry a pipeline step after the sign-in started here succeeds. */
  afterSignIn?: {
    label: string;
    run: () => void;
    verify?: () => Promise<boolean>;
    disabled?: boolean;
    pending?: boolean;
    error?: string | null;
  };
}

/**
 * Renew the machine’s active Claude or Codex login from a refused turn.
 *
 * The sign-in runs in the app: the backend drives the provider CLI, the card
 * shows the link and takes the code. It renews the login the agent actually
 * uses (the host login or the active added account), and a container that
 * shares it picks the new login up the next time its idle bridge starts. Only
 * a container with its own isolated login still needs a terminal, because that
 * login lives inside the container.
 */
export function ClaudeAuthRecoveryCard({
  platform = "claude",
  isolated = false,
  error,
  failureAt,
  containerId,
  placement = "transcript",
  resendsAfterSignIn = false,
  afterSignIn,
}: ClaudeAuthRecoveryCardProps) {
  const headingId = useId();
  const createTab = useOptionalTerminalContext()?.createTab;
  const useHostClaudeCredentials = useConfigStore(
    (state) => state.config.global.useHostClaudeCredentials ?? true,
  );
  const label = platform === "claude" ? "Claude" : "Codex";
  const loginScope = useContainerLoginScope(containerId, platform);
  const isolatedContainer =
    Boolean(containerId) &&
    (loginScope === "isolated" || isolated || (platform === "claude" && !useHostClaudeCredentials));
  const reauth = useAgentAccountReauth(platform, !isolatedContainer, failureAt);
  // Outside a container, `claude auth login` in a terminal opens the page on the
  // machine it runs on, so it is offered only where that is this computer.
  const { scope } = useScopesWithCommandFallback();
  const canOpenTerminal =
    platform === "claude" &&
    Boolean(createTab) &&
    (isolatedContainer || (!containerId && backendOnThisDevice(scope)));
  const [terminalSignIn, setTerminalSignIn] = useState(false);
  // A terminal sign-in runs outside the backend's own, which is what triggers
  // the resend, so that path still asks the user to send it again.
  const automaticResend = !isolatedContainer && !terminalSignIn && resendsAfterSignIn;
  const signedIn = !isolatedContainer && !terminalSignIn && reauth.progress.state === "succeeded";
  const signingIn = reauth.progress.state === "pending";
  const followUp = isolatedContainer || terminalSignIn ? undefined : afterSignIn;
  const signInOperation = reauth.progress.operationId;
  // A newly selected step may see an account login started by the previous one.
  const [startedOperation, setStartedOperation] = useState<string | undefined>(undefined);
  const followsUpAutomatically = Boolean(
    followUp && signedIn && signInOperation && startedOperation === signInOperation,
  );
  // The sign-in whose follow-up gave up waiting for the container. Tied to the
  // operation, so a new sign-in starts with the promise of a retry again.
  const [unconfirmedOperation, setUnconfirmedOperation] = useState<string | undefined>(undefined);
  const unconfirmed = Boolean(signInOperation) && unconfirmedOperation === signInOperation;
  // The sign-in whose follow-up already ran, gave up, or was taken over by a
  // manual retry. At most one automatic retry per sign-in.
  const followedOperation = useRef<string | undefined>(undefined);
  // The latest retry and check, read without restarting the verification every
  // time the caller renders a new `afterSignIn`.
  const runFollowUp = useEffectEvent(() => followUp?.run());
  const verifyFollowUp = useEffectEvent(() => followUp?.verify?.() ?? Promise.resolve(true));
  const verifies = Boolean(followUp?.verify);
  useEffect(() => {
    if (!followsUpAutomatically || !signInOperation) return;
    if (followedOperation.current === signInOperation) return;
    if (!verifies) {
      followedOperation.current = signInOperation;
      runFollowUp();
      return;
    }
    // Ask until the container confirms the login, or until the deadline: the
    // first read usually comes before the container has received it.
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + FOLLOW_UP_VERIFY_TIMEOUT_MS;
    const current = () => active && followedOperation.current !== signInOperation;
    const attempt = async () => {
      const ready = await verifyFollowUp().catch(() => false);
      if (!current()) return;
      if (ready) {
        followedOperation.current = signInOperation;
        runFollowUp();
        return;
      }
      if (Date.now() >= deadline) {
        followedOperation.current = signInOperation;
        setUnconfirmedOperation(signInOperation);
        return;
      }
      timer = setTimeout(() => void attempt(), FOLLOW_UP_VERIFY_POLL_MS);
    };
    void attempt();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [followsUpAutomatically, signInOperation, verifies]);
  const retryNow = () => {
    // A manual retry after this sign-in replaces its automatic one.
    if (followsUpAutomatically && signInOperation) followedOperation.current = signInOperation;
    afterSignIn?.run();
  };
  // The login being renewed is this machine's; with several machines, say which.
  const machineName = useSessionMachineName();
  // The sign-in renews the machine's active account, so the card names it. A
  // container with its own login is not one of the machine's accounts.
  const activeAccount = useActiveAgentAccount(platform, !isolatedContainer);
  const accountName = activeAccount ? agentAccountDisplayName(activeAccount) : "";

  const openSignInTerminal = () => {
    setTerminalSignIn(true);
    createTab?.("plain", {
      displayTitle: "Claude sign-in",
      initialCommands: [
        isolatedContainer ? CLAUDE_CONTAINER_AUTH_LOGIN_COMMAND : CLAUDE_AUTH_LOGIN_COMMAND,
      ],
    });
  };

  const signInAction =
    signedIn || signingIn ? null : isolatedContainer ? (
      canOpenTerminal ? (
        <Button type="button" size="sm" className="gap-2" onClick={openSignInTerminal}>
          <LogIn aria-hidden="true" className="size-4" />
          Sign in to {label}
        </Button>
      ) : null
    ) : (
      <>
        {canOpenTerminal ? (
          <Button type="button" size="sm" variant="ghost" onClick={openSignInTerminal}>
            Use a terminal instead
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          className="gap-2"
          disabled={reauth.starting}
          onClick={() => {
            setTerminalSignIn(false);
            setStartedOperation(undefined);
            void reauth.start().then((operationId) => {
              if (operationId) setStartedOperation(operationId);
            });
          }}
        >
          {reauth.starting ? (
            <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          ) : (
            <LogIn aria-hidden="true" className="size-4" />
          )}
          Sign in to {label}
        </Button>
      </>
    );

  // The same surface as the question and approval cards beside it: a neutral
  // panel with a header strip, a body, and a footer strip for the actions.
  const card = (
    <div
      role="region"
      aria-labelledby={headingId}
      className="overflow-hidden rounded-lg border border-border/70 bg-zinc-900/90 shadow-sm shadow-black/15"
    >
      <div className="flex items-center gap-2 border-b border-border/60 bg-white/[0.02] px-3 py-2">
        <KeyRound aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span id={headingId} className="min-w-0 truncate text-xs font-medium text-foreground">
          {machineName ? `Sign in to ${label} on ${machineName}` : `Sign in to ${label}`}
        </span>
      </div>

      <div className="px-3 py-3">
        {accountName ? (
          <p
            data-testid={`${platform}-sign-in-account`}
            className="flex min-w-0 items-center gap-1.5 text-sm"
          >
            <UserRound aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <span className="text-muted-foreground">Account</span>
            <span className="truncate font-medium text-foreground" title={accountName}>
              {accountName}
            </span>
          </p>
        ) : null}
        <p
          className={
            accountName
              ? "mt-1.5 text-xs leading-relaxed text-muted-foreground"
              : "text-sm leading-relaxed text-foreground"
          }
        >
          {containerId && !isolatedContainer
            ? `Signing in updates this ${label} account for all environments that share it on ${machineName ?? "this machine"}.`
            : machineName
              ? `Each machine keeps its own ${label} login, and ${machineName}'s needs signing in again.`
              : `${label} needs you to sign in again.`}{" "}
          {afterSignIn
            ? unconfirmed
              ? "The container has not confirmed the new login. Retry when it is ready."
              : followUp?.verify
                ? "This step retries once the container confirms sign-in."
                : followUp
                  ? "Once you sign in here, this step is retried automatically."
                  : "After signing in, retry this step."
            : automaticResend
              ? "Once you sign in, Claude continues automatically."
              : "After signing in, return here and resend your message."}
        </p>

        {signedIn ? (
          <p role="status" className="mt-3 flex items-center gap-2 text-xs text-success">
            <Check aria-hidden="true" className="size-3.5" />
            {afterSignIn
              ? "Signed in."
              : automaticResend
                ? "Signed in. Continuing automatically…"
                : "Signed in. Resend your message to continue."}
          </p>
        ) : signingIn ? (
          <div className="mt-3">
            <AgentAccountLoginPanel
              progress={reauth.progress}
              onCancel={() => void reauth.cancel()}
              onError={reauth.reportError}
            />
          </div>
        ) : isolatedContainer ? (
          <p className="mt-2 text-xs text-muted-foreground">
            This container keeps its own Claude login, so it is signed in from a terminal inside it.
            {canOpenTerminal ? null : (
              <>
                {" "}
                Open a terminal and run{" "}
                <code className="rounded bg-background/70 px-1.5 py-0.5 text-foreground">
                  {CLAUDE_CONTAINER_AUTH_LOGIN_COMMAND}
                </code>
                .
              </>
            )}
          </p>
        ) : null}

        {reauth.error ? (
          <p role="alert" className="mt-2 text-xs text-failure">
            {reauth.error}
          </p>
        ) : null}

        {afterSignIn?.error ? (
          <p role="alert" className="mt-2 text-xs text-failure">
            {afterSignIn.error}
          </p>
        ) : null}

        <details className="mt-3 text-[11px] text-muted-foreground/70">
          <summary className="w-fit cursor-pointer select-none hover:text-muted-foreground">
            {label}&apos;s error
          </summary>
          <p className="mt-1.5 whitespace-pre-wrap break-words">{error}</p>
        </details>
      </div>

      {signInAction || afterSignIn ? (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 bg-white/[0.02] px-3 py-2.5">
          {afterSignIn ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="gap-2"
              disabled={afterSignIn.disabled}
              onClick={retryNow}
            >
              <RefreshCw aria-hidden="true" className="size-4" />
              {afterSignIn.pending ? "Retrying…" : afterSignIn.label}
            </Button>
          ) : null}
          {signInAction}
        </div>
      ) : null}
    </div>
  );

  if (placement === "pinned") return card;
  return (
    <div className="px-3 py-3 @sm:px-6">
      <div className="mx-auto max-w-3xl min-w-0">{card}</div>
    </div>
  );
}
