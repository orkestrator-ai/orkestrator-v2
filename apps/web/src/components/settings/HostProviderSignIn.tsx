import { useEffect, useId, useMemo, useRef, useState } from "react";
import { LogIn } from "lucide-react";
import {
  PI_MULTI_STEP_KEY_PROVIDERS,
  type HostProviderAction,
  type HostProviderLoginProgress,
  type HostProviderPlatform,
} from "@orkestrator/protocol/agent-accounts";
import { AGENT_PLATFORM_LABELS } from "@orkestrator/protocol/agent-platforms";
import type { NativeAgentAuthStatus } from "@orkestrator/protocol/native-agent";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  cancelHostProviderLogin,
  getHostProviderLogin,
  openInBrowser,
  startHostProviderLogin,
  submitHostProviderLogin,
} from "@/lib/backend";
import { useAccountMachine } from "./account-machine";
import { AgentAccountLoginPanel } from "./AgentAccountLoginPanel";

const PI_BROWSER_PROVIDERS = [
  "openai",
  "openai-codex",
  "anthropic",
  "google-ai-ultra",
  "xai",
  "github-copilot",
  "openrouter",
  "kimi-coding",
  "meta",
  "radius",
];

/** How many progress reads reconcile a write whose reply was lost. */
const RECONCILE_READS = 30;

/** Login runs on the selected machine, including while Settings is closed.
 * Each machine is its own slot, so switching machines remounts: nothing shown
 * or pending for the previous one carries over, and its late replies land on
 * an unmounted view. */
export function HostProviderSignIn(props: {
  platform: HostProviderPlatform;
  status: NativeAgentAuthStatus;
  /** Any settled result, including a failure or one already there at mount. */
  onChange: () => void;
  /**
   * A login that succeeded while this view was shown. Never called for a
   * failure, a cancellation, or a success the slot already held at mount.
   */
  onSucceeded?: (operationId: string | undefined) => void;
  /** The user started a new sign-in, sign-out or key change here. */
  onAttemptStart?: () => void;
  /**
   * Why no sign-in can start here, shown instead of its controls. Signing out
   * follows `status.signOut`; one already pending still shows, with its cancel.
   */
  blocked?: string | null;
}) {
  const { machine } = useAccountMachine();
  return (
    <MachineHostProviderSignIn
      key={`${props.platform}:${machine ?? ""}`}
      {...props}
      machine={machine}
    />
  );
}

function MachineHostProviderSignIn({
  platform,
  status,
  onChange,
  onSucceeded,
  onAttemptStart,
  blocked,
  machine,
}: {
  platform: HostProviderPlatform;
  status: NativeAgentAuthStatus;
  onChange: () => void;
  onSucceeded?: (operationId: string | undefined) => void;
  onAttemptStart?: () => void;
  blocked?: string | null;
  machine: ReturnType<typeof useAccountMachine>["machine"];
}) {
  const api = useMemo(
    () => ({
      progress: () => getHostProviderLogin(platform, machine),
      start: (action: HostProviderAction, providerId?: string, apiKey?: string) =>
        startHostProviderLogin(platform, action, providerId, apiKey, machine),
      submit: (operationId: string, code: string) =>
        submitHostProviderLogin(platform, operationId, code, machine),
      cancel: (operationId: string) => cancelHostProviderLogin(platform, operationId, machine),
    }),
    [machine, platform],
  );
  const [progress, setProgress] = useState<HostProviderLoginProgress>({ state: "idle" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A write whose reply never arrived: keep reading the slot (never resend)
  // until one read succeeds. `before` is the operation shown before it.
  const [uncertain, setUncertain] = useState<{ before?: string; reads: number } | undefined>();
  const [refreshes, setRefreshes] = useState(0);
  const [provider, setProvider] = useState("openai");
  const [key, setKey] = useState("");
  const [useKey, setUseKey] = useState(false);
  const choices = useId();
  const revision = useRef(0);
  const lastRefresh = useRef<string | undefined>(undefined);
  // The settled operation the slot held when this view first read it, which
  // predates anything started here. `null` until that first read lands.
  const baseline = useRef<{ operationId?: string } | null>(null);
  const reportedSuccess = useRef<string | undefined>(undefined);
  const succeededRef = useRef(onSucceeded);
  useEffect(() => {
    succeededRef.current = onSucceeded;
  }, [onSucceeded]);
  const reportSuccess = (next: HostProviderLoginProgress) => {
    if (next.state !== "succeeded") return;
    if (baseline.current && baseline.current.operationId === next.operationId) return;
    if (next.operationId !== undefined && reportedSuccess.current === next.operationId) return;
    reportedSuccess.current = next.operationId;
    succeededRef.current?.(next.operationId);
  };
  const pending = progress.state === "pending";
  const pi = platform === "pi";
  const label = AGENT_PLATFORM_LABELS[platform];
  const canLogin =
    !blocked &&
    (pi || ((platform === "grok" || platform === "antigravity") && status.state !== "signed-in"));
  const needsTerminal = pi && useKey && PI_MULTI_STEP_KEY_PROVIDERS.includes(provider.trim());

  // A late read cannot replace a newer write. A lost reply to a write
  // is reconciled by reading the slot, never by resending the write.
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const reconciling = uncertain !== undefined && uncertain.reads > 0;
    async function read() {
      const version = revision.current;
      try {
        const next = await api.progress();
        if (!active || version !== revision.current || !next) return;
        setProgress(next);
        if (baseline.current === null)
          baseline.current = next.state === "pending" ? {} : { operationId: next.operationId };
        else reportSuccess(next);
        if (uncertain) {
          // The write took effect when the slot moved on from what was shown.
          if (next.operationId && next.operationId !== uncertain.before) setError("");
          setUncertain(undefined);
        }
        if (next.state !== "pending") {
          if (pending || (next.state === "succeeded" && lastRefresh.current !== next.operationId)) {
            lastRefresh.current = next.operationId;
            onChange();
          }
          return;
        }
      } catch {
        if (!active) return;
        if (reconciling) {
          setUncertain((current) => current && { ...current, reads: current.reads - 1 });
          return;
        }
        if (!pending) return;
      }
      if (active) timer = setTimeout(() => void read(), 1000);
    }
    if (!busy) {
      if (reconciling && uncertain.reads < RECONCILE_READS)
        timer = setTimeout(() => void read(), 1000);
      else void read();
    }
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [api, busy, pending, onChange, uncertain, refreshes]);

  async function run(write: () => Promise<HostProviderLoginProgress>) {
    const before = progress.operationId;
    // Whatever the slot held before this write is not this attempt's result.
    if (baseline.current === null) baseline.current = { operationId: before };
    onAttemptStart?.();
    revision.current++;
    setBusy(true);
    setError("");
    setUncertain(undefined);
    try {
      const next = await write();
      setProgress(next);
      if (next.state === "succeeded") {
        lastRefresh.current = next.operationId;
        onChange();
        reportSuccess(next);
      }
    } catch {
      setError("Could not confirm the change. Check the machine’s connection and refresh sign-in.");
      setUncertain({ before, reads: RECONCILE_READS });
    } finally {
      setBusy(false);
    }
  }
  function start(action: HostProviderAction, id?: string) {
    void run(() => api.start(action, id, action === "api-key" ? key : undefined));
    setKey("");
  }

  return (
    <div className="mt-3 space-y-3 text-xs">
      {pending && progress.cancelling ? (
        <p role="status">Cancelling…</p>
      ) : pending && progress.action === "oauth" ? (
        <AgentAccountLoginPanel
          key={progress.operationId}
          progress={{ ...progress, mode: "reauthenticate" }}
          onSubmitCode={(code) => run(() => api.submit(progress.operationId!, code))}
          onCancel={() => void run(() => api.cancel(progress.operationId!))}
          onError={() => setError("Could not copy the sign-in details.")}
        />
      ) : pending ? (
        <p role="status">{progress.action === "logout" ? "Signing out…" : "Saving key…"}</p>
      ) : (
        <>
          {blocked && (pi || status.state !== "signed-in") ? (
            <p className="text-muted-foreground">{blocked}</p>
          ) : null}
          {pi && !blocked && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor={choices + "-provider"}>Pi provider</label>
                <Input
                  id={choices + "-provider"}
                  list={choices}
                  className="h-8 w-44 text-xs"
                  value={provider}
                  onChange={(event) => {
                    setProvider(event.target.value);
                    setKey("");
                  }}
                  autoComplete="off"
                  spellCheck={false}
                />
                <datalist id={choices}>
                  {PI_BROWSER_PROVIDERS.map((id) => (
                    <option key={id} value={id} />
                  ))}
                </datalist>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setUseKey(!useKey);
                    setKey("");
                  }}
                >
                  {useKey ? "Use browser" : "Use API key"}
                </Button>
              </div>
              {needsTerminal ? (
                <p className="text-muted-foreground">
                  This provider asks for more than an API key. Sign in to it from a Pi terminal tab
                  with /login.
                </p>
              ) : useKey ? (
                <Input
                  type="password"
                  autoComplete="new-password"
                  aria-label="Pi provider API key"
                  placeholder="Provider API key"
                  value={key}
                  onChange={(event) => setKey(event.target.value)}
                />
              ) : (
                <p className="text-muted-foreground">
                  Choose a provider that supports browser sign-in, or enter its ID to save an API
                  key. When the browser ends on an address that does not load, paste that whole
                  address here.
                </p>
              )}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {canLogin && (
              <Button
                type="button"
                size="sm"
                disabled={
                  busy || needsTerminal || (pi && (!provider.trim() || (useKey && !key.trim())))
                }
                onClick={() =>
                  start(useKey ? "api-key" : "oauth", pi ? provider.trim() : undefined)
                }
              >
                <LogIn aria-hidden="true" className="size-3.5" />
                {useKey ? "Save API key" : pi ? "Sign in to provider" : "Sign in to " + label}
              </Button>
            )}
            {pi
              ? !blocked &&
                status.providers?.map(({ id }) => (
                  <Button
                    key={id}
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => start("logout", id)}
                  >
                    Sign out of {id}
                  </Button>
                ))
              : status.signOut && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => start("logout")}
                  >
                    Sign out of {label}
                  </Button>
                )}
          </div>
        </>
      )}
      {pending && progress.notice ? (
        <p className="text-muted-foreground">
          {progress.notice}{" "}
          {progress.noticeUrl ? (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto p-0 text-xs text-muted-foreground underline underline-offset-2"
              onClick={() =>
                void openInBrowser(progress.noticeUrl!).catch(() =>
                  setError(`Could not open the page here. Its address is ${progress.noticeUrl}`),
                )
              }
            >
              Unpaid Services terms
            </Button>
          ) : null}
        </p>
      ) : null}
      {error || progress.error ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-failure">
            {error || progress.error}
          </p>
          {error ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setUncertain((current) => current && { ...current, reads: RECONCILE_READS });
                setRefreshes((count) => count + 1);
              }}
            >
              Check again
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
