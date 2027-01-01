/**
 * OpenCode's model provider logins, in the OpenCode settings pane.
 *
 * OpenCode keeps one login per provider in the host's own store, which every
 * local environment shares, so there are no accounts to switch: a provider is
 * signed in, its key replaced, or signed out. Reading the list starts a
 * private OpenCode server, so it is read when the pane opens and after each
 * change, never polled.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertCircle, Check, Loader2, LogOut, PlugZap, RefreshCw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useOpenCodeProviderLogin } from "@/hooks/useOpenCodeProviderLogin";
import { OpenCodeProviderSignIn } from "@/components/opencode/OpenCodeProviderSignIn";
import { listOpenCodeProviderAuth, removeOpenCodeProviderLogin } from "@/lib/backend";
import { useAccountMachine } from "@/components/settings/account-machine";
import type {
  OpenCodeProviderAuthEntry,
  OpenCodeProviderAuthSnapshot,
} from "@orkestrator/protocol/opencode-provider-auth";
import {
  ALWAYS_LISTED_OPENCODE_PROVIDERS,
  openCodeProviderCanHaveRow,
  openCodeProviderSignInButtonId,
} from "@/lib/opencode-provider-rows";
import { SettingsSectionHeader } from "./SettingsPageLayout";

const MAX_SEARCH_RESULTS = 12;

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * A backend from before 2027-01 reports OpenCode as connected without any
 * login, because its free models need none. It cannot be told apart from an
 * environment key there, so the row says what holds for both.
 */
function usableWithoutLogin(provider: OpenCodeProviderAuthEntry): boolean {
  return (
    provider.id === "opencode" &&
    provider.connected &&
    !provider.storedLogin &&
    !provider.canRemoveStoredLogin
  );
}

function describeState(provider: OpenCodeProviderAuthEntry): string {
  if (!provider.connected) return "Not signed in";
  if (usableWithoutLogin(provider)) return "Usable without a stored login";
  if (!provider.storedLogin) return "Connected by environment or configuration";
  return "Signed in";
}

function ProviderRow({
  provider,
  expanded,
  busy,
  neededByModel,
  onToggle,
  onSignedIn,
  onSignOut,
}: {
  provider: OpenCodeProviderAuthEntry;
  expanded: boolean;
  busy: boolean;
  /** The default model, when it waits for this provider's sign-in. */
  neededByModel?: string;
  onToggle: () => void;
  onSignedIn: () => void;
  onSignOut: () => void;
}) {
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const noteId = useId();
  return (
    <li
      aria-label={provider.label}
      className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-sm font-medium text-foreground">
            {provider.label}
            <span className="font-mono text-xs font-normal text-muted-foreground">
              {provider.id}
            </span>
          </p>
          <p
            className={`mt-0.5 flex items-center gap-1.5 text-xs ${
              provider.connected ? "text-success" : "text-muted-foreground"
            }`}
          >
            {provider.connected ? <Check className="h-3 w-3" /> : null}
            {describeState(provider)}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {confirmingSignOut ? (
            <>
              <span className="text-xs text-muted-foreground">
                {provider.canRemoveStoredLogin ? "Remove any stored login?" : "Remove this login?"}
              </span>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => {
                  setConfirmingSignOut(false);
                  onSignOut();
                }}
              >
                {provider.canRemoveStoredLogin ? "Remove stored login" : "Sign out"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setConfirmingSignOut(false)}
              >
                Keep
              </Button>
            </>
          ) : (
            <>
              <Button
                id={openCodeProviderSignInButtonId(provider.id)}
                type="button"
                size="sm"
                variant={provider.connected ? "outline" : "default"}
                disabled={busy}
                aria-expanded={expanded}
                aria-describedby={neededByModel ? noteId : undefined}
                onClick={onToggle}
              >
                {provider.connected && !usableWithoutLogin(provider) ? "Sign in again" : "Sign in"}
              </Button>
              {provider.storedLogin || provider.canRemoveStoredLogin ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="text-muted-foreground"
                  aria-label={
                    provider.canRemoveStoredLogin
                      ? `Remove stored login for ${provider.label}`
                      : `Sign out of ${provider.label}`
                  }
                  disabled={busy}
                  onClick={() => setConfirmingSignOut(true)}
                >
                  <LogOut className="h-3.5 w-3.5" />
                </Button>
              ) : null}
            </>
          )}
        </div>
      </div>
      {neededByModel ? (
        <p id={noteId} className="text-xs text-amber-300 [overflow-wrap:anywhere]">
          The default model, {neededByModel}, needs this provider. Sign in to use it.
        </p>
      ) : null}
      {expanded ? (
        <OpenCodeProviderSignIn provider={provider} onSignedIn={onSignedIn} onCancel={onToggle} />
      ) : null}
    </li>
  );
}

interface OpenCodeProvidersSectionProps {
  onChanged?: () => void;
  /**
   * The provider list on screen, for the default-model warning further down
   * the page; null once its rows are gone.
   */
  onSnapshot?: (snapshot: OpenCodeProviderAuthSnapshot | null) => void;
  /** The provider the default model waits for; listed with that reason. */
  needed?: { providerId: string; modelId: string };
}

/**
 * Each machine has its own logins, so switching machines remounts: no list,
 * open row or late reply of the previous one carries over.
 */
export function OpenCodeProvidersSection(props: OpenCodeProvidersSectionProps) {
  const { machine } = useAccountMachine();
  return <MachineOpenCodeProviders key={machine ?? ""} {...props} />;
}

function MachineOpenCodeProviders({
  onChanged,
  onSnapshot,
  needed,
}: OpenCodeProvidersSectionProps) {
  const [snapshot, setSnapshot] = useState<OpenCodeProviderAuthSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** Why the last read gave no list; a list read earlier stays on screen. */
  const [listError, setListError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const { machine } = useAccountMachine();

  // Only the latest read settles, and none once the section is gone: a sign-out
  // can finish, and read the list again, after the user has left it.
  const generation = useRef(0);
  const mounted = useRef(false);
  // State changes only once the read settles, so the mount effect never sets
  // state synchronously; `load` marks a refresh first.
  const read = useCallback(() => {
    const request = ++generation.current;
    const retired = () => !mounted.current || request !== generation.current;
    return listOpenCodeProviderAuth(machine).then(
      (providers) => {
        if (retired()) return;
        setSnapshot(providers);
        onSnapshot?.(providers);
        setError(null);
        setListError(null);
        setLoading(false);
      },
      (cause: unknown) => {
        if (retired()) return;
        setListError(messageOf(cause));
        setLoading(false);
      },
    );
  }, [machine, onSnapshot]);
  const load = useCallback(async () => {
    setLoading(true);
    setListError(null);
    await read();
    onChanged?.();
  }, [read, onChanged]);

  useEffect(() => {
    mounted.current = true;
    void read();
    return () => {
      mounted.current = false;
      onSnapshot?.(null);
    };
  }, [read, onSnapshot]);

  const login = useOpenCodeProviderLogin(undefined, () => void load());
  const pendingProviderId =
    login.progress.state === "pending" ? login.progress.providerId : undefined;

  // OpenCode always reports providers, so an empty list is an unfinished read:
  // a backend from before 2027-01 reads it before OpenCode has loaded them.
  const unfinished = snapshot?.providers.length === 0;
  const neededProviderId = needed?.providerId;
  const listed = useMemo(() => {
    const providers = snapshot?.providers ?? [];
    // Only what this OpenCode reports and can sign in to gets a row.
    const own = ALWAYS_LISTED_OPENCODE_PROVIDERS.flatMap((id) =>
      providers.filter((provider) => provider.id === id && openCodeProviderCanHaveRow(provider)),
    );
    return [
      ...own,
      ...providers.filter(
        (provider) =>
          !ALWAYS_LISTED_OPENCODE_PROVIDERS.includes(provider.id) &&
          (provider.connected ||
            provider.allowed ||
            provider.id === neededProviderId ||
            provider.id === expanded ||
            provider.id === pendingProviderId),
      ),
    ];
  }, [snapshot, expanded, pendingProviderId, neededProviderId]);
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const shown = new Set(listed.map((provider) => provider.id));
    return (snapshot?.providers ?? [])
      .filter(
        (provider) =>
          !shown.has(provider.id) &&
          openCodeProviderCanHaveRow(provider) &&
          (provider.id.toLowerCase().includes(needle) ||
            provider.label.toLowerCase().includes(needle)),
      )
      .slice(0, MAX_SEARCH_RESULTS);
  }, [snapshot, listed, query]);

  const signedIn = (provider: OpenCodeProviderAuthEntry) => {
    setExpanded(null);
    setQuery("");
    setNotice(
      `Signed in to ${provider.label}. Idle OpenCode agents pick the new login up on their next message.`,
    );
    void load();
  };

  const signOut = async (provider: OpenCodeProviderAuthEntry) => {
    setBusy(true);
    setNotice(null);
    try {
      await removeOpenCodeProviderLogin(provider.id, machine);
      setNotice(
        provider.canRemoveStoredLogin
          ? `Removed any stored login for ${provider.label}. Environment or configuration credentials may keep it connected.`
          : `Signed out of ${provider.label}.`,
      );
      await load();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (provider: OpenCodeProviderAuthEntry) => {
    setNotice(null);
    setExpanded((current) => (current === provider.id ? null : provider.id));
  };

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <SettingsSectionHeader icon={<PlugZap className="h-4 w-4" />} title="Provider sign-in">
          The model providers OpenCode is signed in to, shared by every local environment. OpenCode
          cannot tell an expired key from a valid one: if a model request fails with HTTP 401, sign
          in again here. Containers copy the login in when they start.
        </SettingsSectionHeader>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-7 w-7 shrink-0"
          aria-label="Refresh provider sign-in"
          disabled={loading}
          onClick={() => void load()}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {pendingProviderId ? (
        <div
          role="status"
          className="space-y-2 rounded-md border border-border/60 bg-muted/30 p-3 text-xs"
        >
          <p>Sign-in to {login.progress.providerLabel ?? pendingProviderId} is in progress.</p>
          <Button type="button" size="sm" variant="ghost" onClick={() => void login.cancel()}>
            Cancel sign-in to {login.progress.providerLabel ?? pendingProviderId}
          </Button>
        </div>
      ) : null}
      {login.error ? <p className="text-xs text-failure">{login.error}</p> : null}
      {notice ? (
        <p role="status" className="flex items-center gap-2 text-xs text-success">
          <Check className="h-3.5 w-3.5" />
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className="flex items-start gap-2 text-xs text-failure">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {error}
        </p>
      ) : null}

      {(!snapshot || unfinished) && loading ? (
        <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
          Loading OpenCode&apos;s providers… This can take up to a minute while OpenCode starts.
        </p>
      ) : null}
      {!loading && (listError || unfinished) ? (
        <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
          <p className="flex min-w-0 items-start gap-2 text-failure">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {listError ?? "OpenCode has not reported any provider yet. It may still be loading."}
          </p>
          <Button type="button" size="sm" variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : null}

      {snapshot && !unfinished ? (
        <>
          {listed.length > 0 ? (
            <ul className="space-y-2">
              {listed.map((provider) => (
                <ProviderRow
                  key={provider.id}
                  provider={provider}
                  expanded={expanded === provider.id || pendingProviderId === provider.id}
                  busy={busy || Boolean(pendingProviderId)}
                  neededByModel={neededProviderId === provider.id ? needed?.modelId : undefined}
                  onToggle={() => toggle(provider)}
                  onSignedIn={() => signedIn(provider)}
                  onSignOut={() => void signOut(provider)}
                />
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">No provider is signed in yet.</p>
          )}

          <div className="space-y-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Find a provider to sign in to"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search for another provider, e.g. anthropic"
                className="h-8 pl-8 text-xs"
                spellCheck={false}
                autoComplete="off"
              />
            </div>
            {matches.length > 0 ? (
              <ul aria-label="Matching providers" className="space-y-1">
                {matches.map((provider) => (
                  <li key={provider.id}>
                    <button
                      type="button"
                      className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/50"
                      disabled={Boolean(pendingProviderId)}
                      onClick={() => {
                        setQuery("");
                        setNotice(null);
                        setExpanded(provider.id);
                      }}
                    >
                      <span className="text-foreground">{provider.label}</span>
                      <span className="font-mono text-muted-foreground">{provider.id}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : query.trim() ? (
              <p className="text-xs text-muted-foreground">No other provider matches.</p>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
