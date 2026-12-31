import { useContainerLoginScope } from "@/hooks/useContainerLoginScope";
import { MachineAuthRecovery } from "@/components/native-agent/MachineAuthRecovery";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Check, KeyRound, Loader2, LogIn, RefreshCw } from "lucide-react";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { findNativeAgentAdapter } from "@/components/native-agent/adapter";
import { NATIVE_AGENT_PENDING_SIGN_IN_TTL_MS } from "@orkestrator/protocol/native-agent";
import { Button } from "@/components/ui/button";
import { SignInDetails } from "@/components/sign-in/SignInDetails";
import { SIGN_IN_NOT_CANCELLED } from "@/components/sign-in/sign-in-toast";
import { ClaudeAuthRecoveryCard } from "@/components/claude/ClaudeAuthRecoveryCard";
import { OpenCodeAuthRecoveryAction } from "@/components/opencode/OpenCodeAuthRecoveryAction";
import { useSessionMachineName } from "@/components/layout/AgentInfoAccountSection";
import { useOptionalTerminalContext } from "@/contexts/TerminalContext";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { openInBrowser } from "@/lib/backend";
import { isRemoteGatewayConnection } from "@/lib/gateway-url";
import { agentTerminalSignInCommand, signsInThroughMachine } from "@/lib/agent-sign-in";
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
  retry: { label: string; disabled?: boolean; run: () => Promise<string | null> };
}

/**
 * The sign-in for a pipeline step its provider refused for want of a login,
 * shown under the failure, on the machine the pipeline runs on, with the
 * step's retry once the login is back.
 *
 * Shared containers use their machine's sign-in, and so does a session on
 * another machine whose terminal sign-in would open the page over there.
 * Local and isolated sessions retain bridge and terminal sign-in where
 * supported.
 */
export function PipelineSignInCard({ retry, ...props }: PipelineSignInCardProps) {
  const loginScope = useContainerLoginScope(props.containerId, props.platform);
  const backend = useScopeBackend();
  const { scope } = useScopesWithCommandFallback();
  const mounted = useRef(false);
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = async () => {
    if (!mounted.current || inFlight.current) return;
    if (retry.disabled) {
      setError("Another pipeline control is still running. Retry when it finishes.");
      return;
    }
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      const failure = await retry.run();
      if (mounted.current) setError(failure);
    } catch (cause) {
      if (mounted.current) setError(messageOf(cause));
    } finally {
      inFlight.current = false;
      if (mounted.current) setPending(false);
    }
  };

  const verifyCodex = async () => {
    const status = await backend
      .getNativeAgentAuthStatus({
        environmentId: props.environmentId,
        agent: "codex",
        logicalSessionKey: props.sessionKey,
      })
      .catch(() => null);
    return status?.state === "signed-in" && !status.pendingSignIn;
  };
  const recovery = {
    label: retry.label,
    disabled: Boolean(retry.disabled || pending),
    pending,
    error,
    run,
  };
  if (
    signsInThroughMachine(props.platform, props.containerId, scope) ||
    (props.containerId &&
      loginScope === "shared" &&
      props.platform !== "claude" &&
      !(props.platform === "opencode" && props.need.openCodeProviderId))
  )
    return (
      <MachineAuthRecovery
        platform={props.platform}
        containerId={props.containerId}
        error={props.need.text}
        failureAt={props.need.failureAt}
        retry={{ ...recovery, verify: verifyCodex }}
      />
    );
  if (props.platform === "claude") {
    return (
      <ClaudeAuthRecoveryCard
        isolated={loginScope === "isolated"}
        error={props.need.text}
        failureAt={props.need.failureAt}
        containerId={props.containerId}
        afterSignIn={recovery}
      />
    );
  }
  return (
    <AgentSignInRecoveryCard
      {...props}
      need={
        loginScope === "isolated" ? { ...props.need, openCodeProviderId: undefined } : props.need
      }
      retry={recovery}
    />
  );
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
}: Omit<PipelineSignInCardProps, "retry"> & {
  retry: {
    label: string;
    disabled: boolean;
    pending: boolean;
    error: string | null;
    run: () => void;
  };
}) {
  const headingId = useId();
  const label = findNativeAgentAdapter(platform)?.label ?? platform;
  const machineName = useSessionMachineName();
  const nodeBackend = useScopeBackend();
  const scope = useScopesWithCommandFallback().scope;
  const createTab = useOptionalTerminalContext()?.createTab;
  const method = signInMethod(platform, need, containerId);
  const terminalCommand =
    method === "terminal"
      ? agentTerminalSignInCommand(platform, { awayFromBrowser: Boolean(containerId) })
      : undefined;

  const [openedTerminal, setOpenedTerminal] = useState(false);
  const [starting, setStarting] = useState(false);
  const [details, setDetails] = useState<{ url?: string; code?: string; expiresAt: number } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const operation = useRef(0);
  useLayoutEffect(
    () => () => {
      operation.current += 1;
    },
    [],
  );
  const retryAfterLogin = useEffectEvent(() => retry.run());

  // Only an in-card login arms this poll. A pending record can disappear on
  // cancellation or expiry, while an old credential still reads as signed in.
  useEffect(() => {
    if (method !== "in-card" || !details || !isAgentPlatform(platform)) return;
    const version = operation.current;
    let active = true;
    let sawSignedOut = false;
    let deadline = details.expiresAt;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiry: ReturnType<typeof setTimeout>;
    const current = () => active && operation.current === version;
    const expire = () => {
      if (!current()) return;
      operation.current += 1;
      setDetails(null);
      setError("Sign-in expired or could not be confirmed. Start a new sign-in or retry the step.");
    };
    expiry = setTimeout(expire, Math.max(0, deadline - Date.now()));
    const poll = async () => {
      if (!current()) return;
      try {
        const status = await nodeBackend.getNativeAgentAuthStatus({
          environmentId,
          agent: platform,
          logicalSessionKey: sessionKey,
        });
        if (!current()) return;
        const providerExpiry = status?.pendingSignIn?.expiresAt;
        if (providerExpiry !== undefined && providerExpiry < deadline) {
          deadline = providerExpiry;
          clearTimeout(expiry);
          expiry = setTimeout(expire, Math.max(0, deadline - Date.now()));
        }
        if (Date.now() >= deadline) {
          expire();
          return;
        }
        if (
          status?.state === "signed-out" ||
          status?.state === "needs-auth" ||
          status?.state === "expired"
        ) {
          sawSignedOut = true;
        } else if (status?.state === "signed-in" && !status.pendingSignIn && sawSignedOut) {
          operation.current += 1;
          setDetails(null);
          setSignedIn(true);
          retryAfterLogin();
          return;
        }
      } catch {
        /* A transient read failure is retried until expiry. */
      }
      if (current()) timer = setTimeout(() => void poll(), PIPELINE_SIGN_IN_POLL_MS);
    };
    timer = setTimeout(() => void poll(), PIPELINE_SIGN_IN_POLL_MS);
    return () => {
      active = false;
      clearTimeout(timer);
      clearTimeout(expiry);
    };
  }, [details, environmentId, method, nodeBackend, platform, sessionKey]);

  const startInCard = async () => {
    if (!isAgentPlatform(platform)) return;
    const version = ++operation.current;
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
      if (operation.current !== version) return;
      let url: string | undefined;
      if (result.url) {
        const parsed = new URL(result.url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          throw new Error("The sign-in URL is invalid");
        }
        url = parsed.href;
      }
      setDetails({
        url,
        code: result.code,
        expiresAt: Date.now() + NATIVE_AGENT_PENDING_SIGN_IN_TTL_MS,
      });
      if (url)
        void openInBrowser(url).catch(() => {
          if (operation.current === version)
            setError("Could not open the page here. Copy the link and open it in a browser.");
        });
    } catch (cause) {
      if (operation.current === version)
        setError(`Could not start ${label} sign-in: ${messageOf(cause)}`);
    } finally {
      if (operation.current === version) setStarting(false);
    }
  };

  const cancelInCard = async () => {
    if (!isAgentPlatform(platform)) return;
    const version = ++operation.current;
    setDetails(null);
    setStarting(true);
    setError(null);
    try {
      const result = await nodeBackend.cancelNativeAgentSignIn({
        environmentId,
        agent: platform,
        logicalSessionKey: sessionKey,
      });
      if (operation.current === version && !result?.cancelled) setError(SIGN_IN_NOT_CANCELLED);
    } catch (cause) {
      if (operation.current === version)
        setError(`Could not cancel ${label} sign-in: ${messageOf(cause)}`);
    } finally {
      if (operation.current === version) setStarting(false);
    }
  };

  const openTerminal = () => {
    if (!terminalCommand || !createTab) return;
    createTab("plain", { displayTitle: `${label} sign-in`, initialCommands: [terminalCommand] });
    setOpenedTerminal(true);
  };

  const openSettings = () => {
    requestGlobalSettings("opencode", scope.role === "command" ? null : scope.nodeId);
  };

  const intro =
    method === "opencode-provider"
      ? containerId
        ? "Signing in updates the shared provider login. Retry when this container picks it up."
        : "Once you sign in here, this step is retried automatically."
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
        Signed in.
      </p>
    );
  } else if (method === "opencode-provider") {
    body = (
      <div className="mt-3">
        <OpenCodeAuthRecoveryAction
          providerId={need.openCodeProviderId!}
          containerId={containerId}
          onSignedIn={retry.run}
          signedInText="Signed in."
          containerSignedInText="Signed in. Retry once the container receives the login. If it stays signed out, restart the environment."
        />
      </div>
    );
  } else if (method === "in-card" && details) {
    body = (
      <div className="mt-3 space-y-2 text-xs text-muted-foreground">
        <p>
          {details.code
            ? "Open the page in any browser, sign in and enter this code:"
            : "Finish signing in on the page that opened."}
        </p>
        <SignInDetails url={details.url} code={details.code} />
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
        <Button type="button" size="sm" variant="ghost" onClick={() => void cancelInCard()}>
          Cancel sign-in
        </Button>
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
          variant={openedTerminal ? "outline" : "default"}
          onClick={openTerminal}
        >
          <LogIn aria-hidden="true" className="size-4" />
          {openedTerminal ? "Open the terminal again" : "Sign in from a terminal"}
        </Button>
      ) : null
    ) : (
      <Button type="button" size="sm" className="gap-2" onClick={openSettings}>
        <LogIn aria-hidden="true" className="size-4" />
        Open {label} settings
      </Button>
    );
  const retryAction = (
    <Button
      type="button"
      size="sm"
      variant={openedTerminal ? "default" : "ghost"}
      className="gap-2"
      disabled={retry.disabled}
      onClick={retry.run}
    >
      <RefreshCw aria-hidden="true" className="size-4" />
      {retry.pending ? "Retrying…" : retry.label}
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
            {retry.error ? (
              <p role="alert" className="mt-2 text-xs text-failure">
                {retry.error}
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
