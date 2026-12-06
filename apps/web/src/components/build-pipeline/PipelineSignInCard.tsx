import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, ExternalLink, KeyRound, Loader2, LogIn, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { findNativeAgentAdapter } from "@/components/native-agent/adapter";
import { NATIVE_AGENT_PENDING_SIGN_IN_TTL_MS } from "@orkestrator/protocol/native-agent";
import { Button } from "@/components/ui/button";
import { ClaudeAuthRecoveryCard } from "@/components/claude/ClaudeAuthRecoveryCard";
import { OpenCodeAuthRecoveryAction } from "@/components/opencode/OpenCodeAuthRecoveryAction";
import { useSessionMachineName } from "@/components/layout/AgentInfoAccountSection";
import { useOptionalTerminalContext } from "@/contexts/TerminalContext";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { openInBrowser } from "@/lib/backend";
import { isRemoteGatewayConnection } from "@/lib/gateway-url";
import { agentTerminalSignInCommand } from "@/lib/agent-sign-in";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { requestGlobalSettings } from "@/lib/settings-navigation";
import type { StepSignInNeed } from "./pipeline-sign-in";

/** How often the card asks the provider whether the new login has landed. */
export const PIPELINE_SIGN_IN_POLL_MS = 3_000;

export interface PipelineSignInCardProps {
  /** The harness the step ran on. */
  platform: string;
  environmentId: string;
  /** The step's session key; the sign-in reaches the environment's bridge through it. */
  sessionKey: string;
  containerId?: string;
  need: StepSignInNeed;
  /** The pipeline's retry for this step. */
  retry: { label: string; run: () => void };
}

/**
 * The sign-in for a pipeline step its provider refused for want of a login,
 * shown under the failure, on the machine the pipeline runs on, with the
 * step's retry once the login is back.
 *
 * Claude has its own card. The others sign in the way their tabs do: Codex
 * and Cursor from the card through their bridge, OpenCode through the refused
 * model provider's own sign-in, and Grok, Pi and Antigravity in a terminal
 * running their fixed login command.
 */
export function PipelineSignInCard(props: PipelineSignInCardProps) {
  if (props.platform === "claude") {
    return (
      <ClaudeAuthRecoveryCard
        error={props.need.text}
        failureAt={props.need.failureAt}
        containerId={props.containerId}
        afterSignIn={props.retry}
      />
    );
  }
  return <AgentSignInRecoveryCard {...props} />;
}

type SignInMethod = "in-card" | "opencode-provider" | "terminal" | "settings";

function signInMethod(platform: string, need: StepSignInNeed, containerId?: string): SignInMethod {
  if (platform === "codex" || platform === "cursor") return "in-card";
  if (platform === "opencode") {
    if (need.openCodeProviderId) return "opencode-provider";
    // A local OpenCode signs in from Settings: the `opencode` on the user's
    // PATH may be another major version that keeps its logins elsewhere.
    return containerId ? "terminal" : "settings";
  }
  return "terminal";
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function AgentSignInRecoveryCard({
  platform,
  environmentId,
  sessionKey,
  containerId,
  need,
  retry,
}: PipelineSignInCardProps) {
  const headingId = useId();
  const label = findNativeAgentAdapter(platform)?.label ?? platform;
  const machineName = useSessionMachineName();
  const nodeBackend = useScopeBackend();
  const scope = useScopesWithCommandFallback().scope;
  const createTab = useOptionalTerminalContext()?.createTab;
  const method = signInMethod(platform, need, containerId);
  const terminalCommand = method === "terminal" ? agentTerminalSignInCommand(platform) : undefined;

  const [started, setStarted] = useState(false);
  const [starting, setStarting] = useState(false);
  const [details, setDetails] = useState<{ url?: string; code?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const retried = useRef(false);

  const retryOnce = () => {
    if (retried.current) return;
    retried.current = true;
    retry.run();
  };
  const retryRef = useRef(retryOnce);
  useEffect(() => {
    retryRef.current = retryOnce;
  });

  // Once a sign-in has started, ask the provider until it reports the login.
  // Only a confirmed change counts: a reading that was not signed in (or had
  // a sign-in still open) followed by a signed-in one. A provider that kept
  // reporting the refused login as signed in leaves the retry to the button.
  useEffect(() => {
    if (!started || signedIn || !isAgentPlatform(platform)) return;
    let active = true;
    let sawSignedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + NATIVE_AGENT_PENDING_SIGN_IN_TTL_MS;
    const poll = async () => {
      try {
        const status = await nodeBackend.getNativeAgentAuthStatus({
          environmentId,
          agent: platform,
          logicalSessionKey: sessionKey,
        });
        if (!active) return;
        if (status) {
          if (status.state !== "signed-in" || status.pendingSignIn) sawSignedOut = true;
          else if (sawSignedOut) {
            setSignedIn(true);
            retryRef.current();
            return;
          }
        }
      } catch {
        /* A transient read failure is retried on the next poll. */
      }
      if (active && Date.now() < deadline) {
        timer = setTimeout(() => void poll(), PIPELINE_SIGN_IN_POLL_MS);
      }
    };
    timer = setTimeout(() => void poll(), PIPELINE_SIGN_IN_POLL_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [environmentId, nodeBackend, platform, sessionKey, signedIn, started]);

  const openLink = (url: string) => {
    void openInBrowser(url).catch((cause: unknown) => {
      toast.error(`Could not open the ${label} sign-in link: ${messageOf(cause)}`);
    });
  };

  const startInCard = async () => {
    if (!isAgentPlatform(platform)) return;
    setStarting(true);
    setError(null);
    try {
      const result = await nodeBackend.beginNativeAgentSignIn({
        environmentId,
        agent: platform,
        logicalSessionKey: sessionKey,
        // A browser on another machine cannot reach a loopback callback on the
        // backend's, so a remote connection signs in with a device code.
        ...(isRemoteGatewayConnection(scope) ? { deviceCode: true } : {}),
      });
      let url: string | undefined;
      if (result.url) {
        const parsed = new URL(result.url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          throw new Error("The sign-in URL is invalid");
        }
        url = parsed.href;
      }
      setDetails({ ...(url ? { url } : {}), ...(result.code ? { code: result.code } : {}) });
      setStarted(true);
      if (url) openLink(url);
    } catch (cause) {
      setError(`Could not start ${label} sign-in: ${messageOf(cause)}`);
    } finally {
      setStarting(false);
    }
  };

  const cancelInCard = () => {
    setDetails(null);
    setStarted(false);
    if (!isAgentPlatform(platform)) return;
    void nodeBackend
      .cancelNativeAgentSignIn({ environmentId, agent: platform, logicalSessionKey: sessionKey })
      .catch((cause: unknown) =>
        setError(`Could not cancel ${label} sign-in: ${messageOf(cause)}`),
      );
  };

  const openTerminal = () => {
    if (!terminalCommand || !createTab) return;
    createTab("plain", { displayTitle: `${label} sign-in`, initialCommands: [terminalCommand] });
    setStarted(true);
  };

  const openSettings = () => {
    if (isAgentPlatform(platform)) requestGlobalSettings(platform);
    setStarted(true);
  };

  const intro =
    method === "opencode-provider"
      ? "Once you sign in here, this step is retried automatically."
      : method === "in-card"
        ? `Sign in here, and the step retries as soon as ${label} confirms the new login. You can also retry it yourself.`
        : method === "terminal"
          ? platform === "pi"
            ? "Sign in from the terminal this opens (run /login in Pi), then retry this step."
            : "Sign in from the terminal this opens, then retry this step."
          : "Sign in from OpenCode's settings, then retry this step.";

  let body: ReactNode = null;
  if (signedIn) {
    body = (
      <p role="status" className="mt-3 flex items-center gap-2 text-xs text-success">
        <Check aria-hidden="true" className="size-3.5" />
        Signed in. Retrying the step…
      </p>
    );
  } else if (method === "opencode-provider") {
    body = (
      <div className="mt-3">
        <OpenCodeAuthRecoveryAction
          providerId={need.openCodeProviderId!}
          containerId={containerId}
          onSignedIn={retryOnce}
          signedInText="Signed in. Retrying the step…"
        />
      </div>
    );
  } else if (method === "in-card" && details) {
    body = (
      <div className="mt-3 space-y-2 text-xs text-muted-foreground">
        {details.code ? (
          <p>
            Enter the code{" "}
            <span className="select-all font-mono font-semibold text-foreground">
              {details.code}
            </span>{" "}
            on the sign-in page.
          </p>
        ) : null}
        <p className="flex items-center gap-2">
          <Loader2 aria-hidden="true" className="size-3 animate-spin" />
          Waiting for the sign-in to finish…
        </p>
      </div>
    );
  } else if (method === "terminal" && !createTab && terminalCommand) {
    body = (
      <p className="mt-2 text-xs text-muted-foreground">
        Open a terminal in this environment and run{" "}
        <code className="rounded bg-background/70 px-1.5 py-0.5 text-foreground">
          {terminalCommand}
        </code>
        .
      </p>
    );
  }

  const signInAction =
    signedIn || method === "opencode-provider" ? null : method === "in-card" ? (
      details ? (
        <>
          <Button type="button" size="sm" variant="ghost" onClick={cancelInCard}>
            Cancel sign-in
          </Button>
          {details.url ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="gap-2"
              onClick={() => openLink(details.url!)}
            >
              <ExternalLink aria-hidden="true" className="size-4" />
              Open sign-in page
            </Button>
          ) : null}
        </>
      ) : (
        <Button
          type="button"
          size="sm"
          className="gap-2"
          disabled={starting}
          onClick={() => void startInCard()}
        >
          {starting ? (
            <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          ) : (
            <LogIn aria-hidden="true" className="size-4" />
          )}
          Sign in to {label}
        </Button>
      )
    ) : method === "terminal" ? (
      terminalCommand && createTab ? (
        <Button
          type="button"
          size="sm"
          className="gap-2"
          variant={started ? "outline" : "default"}
          onClick={openTerminal}
        >
          <LogIn aria-hidden="true" className="size-4" />
          {started ? "Open the terminal again" : "Sign in from a terminal"}
        </Button>
      ) : null
    ) : (
      <Button type="button" size="sm" className="gap-2" onClick={openSettings}>
        <LogIn aria-hidden="true" className="size-4" />
        Open {label} settings
      </Button>
    );
  const retryAction = signedIn ? null : (
    <Button
      type="button"
      size="sm"
      variant={started && method !== "in-card" ? "default" : "ghost"}
      className="gap-2"
      onClick={retryOnce}
    >
      <RefreshCw aria-hidden="true" className="size-4" />
      {retry.label}
    </Button>
  );

  return (
    <div className="px-3 py-3 @sm:px-6">
      <div className="mx-auto max-w-3xl min-w-0">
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
            <p className="text-sm leading-relaxed text-foreground">
              {machineName
                ? `Each machine keeps its own ${label} login, and ${machineName}'s needs signing in again.`
                : `${label} needs you to sign in again.`}{" "}
              {intro}
            </p>
            {method === "terminal" && containerId ? (
              <p className="mt-1.5 text-xs text-muted-foreground">
                A sign-in made in this container lasts until it restarts.
              </p>
            ) : null}
            {body}
            {error ? (
              <p role="alert" className="mt-2 text-xs text-failure">
                {error}
              </p>
            ) : null}
            <details className="mt-3 text-[11px] text-muted-foreground/70">
              <summary className="w-fit cursor-pointer select-none hover:text-muted-foreground">
                {label}&apos;s error
              </summary>
              <p className="mt-1.5 whitespace-pre-wrap break-words">{need.text}</p>
            </details>
          </div>
          {signInAction || retryAction ? (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 bg-white/[0.02] px-3 py-2.5">
              {retryAction}
              {signInAction}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
