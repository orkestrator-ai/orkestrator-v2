import { useEffect, useId, useMemo, useRef, useState } from "react";
import { LogIn } from "lucide-react";
import type {
  HostProviderAction,
  HostProviderLoginProgress,
  HostProviderPlatform,
} from "@orkestrator/protocol/agent-accounts";
import { AGENT_PLATFORM_LABELS } from "@orkestrator/protocol/agent-platforms";
import type { NativeAgentAuthStatus } from "@orkestrator/protocol/native-agent";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { hostProviderLogin } from "@/lib/backend";
import { useAccountMachine } from "./account-machine";
import { AgentAccountLoginPanel } from "./AgentAccountLoginPanel";

const PI_BROWSER_PROVIDERS = [
  "openai",
  "anthropic",
  "xai",
  "github-copilot",
  "openrouter",
  "kimi-coding",
  "meta",
  "radius",
];

/** Login runs on the selected machine, including while Settings is closed. */
export function HostProviderSignIn({
  platform,
  status,
  onChange,
}: {
  platform: HostProviderPlatform;
  status: NativeAgentAuthStatus;
  onChange: () => void;
}) {
  const { machine } = useAccountMachine();
  const api = useMemo(() => hostProviderLogin(platform, machine), [machine, platform]);
  const [progress, setProgress] = useState<HostProviderLoginProgress>({ state: "idle" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [provider, setProvider] = useState("openai");
  const [key, setKey] = useState("");
  const [useKey, setUseKey] = useState(false);
  const choices = useId();
  const revision = useRef(0);
  const lastRefresh = useRef<string | undefined>(undefined);
  const pending = progress.state === "pending";
  const pi = platform === "pi";
  const label = AGENT_PLATFORM_LABELS[platform];
  const canLogin =
    pi || ((platform === "grok" || platform === "antigravity") && status.state !== "signed-in");

  // A late read cannot replace a newer write. A lost reply to a write
  // is reconciled by reading the slot, never by resending the write.
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const version = revision.current;
      try {
        const next = await api.progress();
        if (!active || version !== revision.current || !next) return;
        setProgress(next);
        if (next.state !== "pending") {
          if (pending || (next.state === "succeeded" && lastRefresh.current !== next.operationId)) {
            lastRefresh.current = next.operationId;
            onChange();
          }
          return;
        }
      } catch {
        if (!active || !pending) return;
      }
      if (active) timer = setTimeout(() => void read(), 1000);
    }
    if (!busy) void read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [api, busy, pending, onChange]);

  async function run(write: () => Promise<HostProviderLoginProgress>) {
    revision.current++;
    setBusy(true);
    setError("");
    try {
      const next = await write();
      setProgress(next);
      if (next.state === "succeeded") {
        lastRefresh.current = next.operationId;
        onChange();
      }
    } catch {
      setError("Could not confirm the change. Check the machine’s connection and refresh sign-in.");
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
      {pending && progress.action === "oauth" ? (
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
          {pi && (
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
              {useKey ? (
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
                  key.
                </p>
              )}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {canLogin && (
              <Button
                type="button"
                size="sm"
                disabled={busy || (pi && (!provider.trim() || (useKey && !key.trim())))}
                onClick={() =>
                  start(useKey ? "api-key" : "oauth", pi ? provider.trim() : undefined)
                }
              >
                <LogIn aria-hidden="true" className="size-3.5" />
                {useKey ? "Save API key" : pi ? "Sign in to provider" : "Sign in to " + label}
              </Button>
            )}
            {pi
              ? status.providers?.map(({ id }) => (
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
      {error || progress.error ? (
        <p role="alert" className="text-failure">
          {error || progress.error}
        </p>
      ) : null}
    </div>
  );
}
