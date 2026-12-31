/**
 * Sign-in for the Cursor SDK bridge.
 *
 * Deliberately thin. The backend spawns the bridge's login mode, which parses
 * its output, stores the credential and owns the one-at-a-time rule; this view
 * starts that flow, opens its link in this client's browser and reflects the
 * status it is told. The machine signing in may be another one (the "Sign-ins
 * on" picker) whose desktop nobody is looking at, so its login child opens no
 * browser; Cursor's sign-in polls for approval and completes from any browser.
 * The link goes through `openInBrowser` because the desktop window denies
 * `window.open` and `target="_blank"`; the address and its copy button stay in
 * view as a fallback.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useCoordinatedRead } from "@/hooks/useCoordinatedRead";
import { Check, Loader2, LogIn, LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SignInDetails } from "@/components/sign-in/SignInDetails";
import { openInBrowser } from "@/lib/backend";
import { useAccountMachine } from "@/components/settings/account-machine";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import type { CursorSdkLoginProgress } from "@/types";
import { SettingsSectionHeader } from "../SettingsPageLayout";

/** How often to ask the backend whether the browser flow has finished. */
const POLL_INTERVAL_MS = 1_500;

/**
 * Orders status reads and login starts. One count for every view, because
 * views of one machine share the coordinator's reads.
 */
let steps = 0;
const nextStep = () => (steps += 1);

interface CursorSdkSignInProps {
  recovery?: boolean;
  /** Changes after a stored API key is saved or cleared. */
  credentialRevision: string;
  /**
   * Fired when a login or sign-out changes which credential the bridge
   * resolves, so the plan-usage card can re-read past its cache.
   */
  onCredentialChange?: () => void;
}

/** A stable identity for the credential the bridge is currently resolving. */
function credentialStateKey(progress: CursorSdkLoginProgress | null): string {
  const auth = progress?.auth;
  return auth?.authenticated ? `authenticated:${auth.source}:${auth.email ?? ""}` : "signed-out";
}

/**
 * Each machine has its own login, so switching machines remounts: no address,
 * error or late reply of the previous one carries over.
 */
export function CursorSdkSignIn(props: CursorSdkSignInProps) {
  const { machine } = useAccountMachine();
  return <MachineCursorSdkSignIn key={machine ?? ""} {...props} />;
}

function MachineCursorSdkSignIn({
  recovery = false,
  credentialRevision,
  onCredentialChange,
}: CursorSdkSignInProps) {
  const [progress, setProgress] = useState<CursorSdkLoginProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Kept apart from `error`, which every status read clears, and shown only
  // beside the address it is about.
  const [unopenedUrl, setUnopenedUrl] = useState<string | null>(null);
  // When this view last started a login (`nextStep`). A read that began before
  // it describes the login before, and would take the new address off screen.
  const startedAt = useRef(0);
  // Guards every setState against a poll that resolves after unmount, which is
  // ordinary here: the settings dialog closes while a login is still pending.
  const mounted = useRef(true);
  // The last credential the bridge resolved. A change to it — a completed
  // login or a sign-out — is what the plan-usage card needs to hear about.
  const credentialStateRef = useRef<string | undefined>(undefined);
  const onCredentialChangeRef = useRef(onCredentialChange);

  useEffect(() => {
    onCredentialChangeRef.current = onCredentialChange;
  }, [onCredentialChange]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const apply = useCallback((next: CursorSdkLoginProgress | null | undefined) => {
    if (!mounted.current || !next) return;
    const key = credentialStateKey(next);
    const previous = credentialStateRef.current;
    credentialStateRef.current = key;
    setProgress(next);
    setError(null);
    // A failed attempt that leaves the resolved credential untouched is not
    // a change; only a terminal state that actually moved it is.
    if (previous !== undefined && previous !== key && next.state !== "pending") {
      onCredentialChangeRef.current?.();
    }
  }, []);

  // Login status is observed through the read coordinator: one read in flight
  // (every caller joins or queues behind it, so answers apply in order), a
  // completion-scheduled 1.5 s cadence only while a login is pending, paused
  // while the document is hidden. Closing settings removes this observation
  // only; the backend owns the login until its deadline or a cancel.
  const loginPending = progress?.state === "pending";
  const nodeBackend = useScopeBackend();
  const { machine } = useAccountMachine();
  const status = useCoordinatedRead<{ readAt: number; value: CursorSdkLoginProgress | null }>({
    key: { resource: "cursor-sdk-login", target: machine ?? "backend" },
    readOnSubscribe: false,
    demand: { intervalMs: loginPending ? POLL_INTERVAL_MS : null, priority: "standard" },
    read: async () => {
      const readAt = nextStep();
      return { readAt, value: await nodeBackend.cursorSdkLoginStatus(machine) };
    },
    onState: (state) => {
      if (state.status === "current") {
        const answer = state.value;
        if (answer && answer.readAt > startedAt.current) apply(answer.value);
      } else if (state.status === "error" && mounted.current) {
        const cause = state.error;
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
  });
  const statusRefresh = status.refresh;
  /** Explicit read that starts after the call (after a start, cancel or sign-out). */
  const refresh = useCallback(async () => {
    await statusRefresh();
  }, [statusRefresh]);

  useEffect(() => {
    void refresh();
  }, [credentialRevision, refresh]);

  const signIn = async () => {
    setBusy(true);
    setError(null);
    try {
      // Opened here rather than by the backend's login child, which may run on
      // another machine. `openInBrowser` uses the desktop shell or this
      // browser, never `window.open` from the desktop window.
      const { loginUrl } = await nodeBackend.cursorSdkLoginStart(machine);
      startedAt.current = nextStep();
      if (!mounted.current) return;
      // The address is on screen, and the status polled, from this answer on:
      // neither may wait for a status read, which can fail.
      setUnopenedUrl(null);
      setProgress((current) => ({
        auth: current?.auth ?? { authenticated: false, source: "none" },
        state: "pending",
        ...(loginUrl ? { loginUrl } : {}),
      }));
      void refresh();
      if (loginUrl)
        void openInBrowser(loginUrl).catch(() => {
          if (mounted.current) setUnopenedUrl(loginUrl);
        });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const signOut = async () => {
    setBusy(true);
    setError(null);
    try {
      await nodeBackend.cursorSdkLogout(machine);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const cancel = async () => {
    await nodeBackend.cursorSdkLoginCancel(machine).catch(() => undefined);
    await refresh();
  };

  const auth = progress?.auth;
  const pending = progress?.state === "pending";

  return (
    <div className="space-y-3">
      {!recovery && (
        <SettingsSectionHeader icon={<LogIn className="h-4 w-4" />} title="Cursor sign-in">
          The SDK bridge signs in through your browser and stores a Cursor API key that Orkestrator
          owns. A Cursor API key above, if set, is used instead.
        </SettingsSectionHeader>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {auth?.authenticated ? (
          <span className="flex items-center gap-1.5 text-xs text-success">
            <Check className="h-3.5 w-3.5" />
            {describeSource(auth)}
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">Not signed in</span>
        )}
      </div>

      {auth?.expiresAt && (
        <p className="text-xs text-muted-foreground">
          Key expires {new Date(auth.expiresAt).toLocaleDateString()}.
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={signIn}
          disabled={busy || pending}
        >
          {busy || pending ? (
            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
          ) : (
            <LogIn className="mr-1.5 h-3.5 w-3.5" />
          )}
          {auth?.source === "stored-login" ? "Sign in again" : "Sign in with Cursor"}
        </Button>
        {!recovery && auth?.source === "stored-login" && (
          <Button type="button" variant="ghost" size="sm" onClick={signOut} disabled={busy}>
            <LogOut className="mr-1.5 h-3.5 w-3.5" />
            Sign out
          </Button>
        )}
      </div>

      {pending && (
        <div className="space-y-2 rounded-md border border-border/60 bg-muted/30 p-3">
          {progress?.loginUrl ? (
            <>
              <p className="text-xs text-muted-foreground">
                Waiting for you to finish signing in. If the browser did not open, open or copy this
                link:
              </p>
              <SignInDetails url={progress.loginUrl} />
              {unopenedUrl === progress.loginUrl && (
                <p role="alert" className="text-xs text-amber-500">
                  Could not open the page here. Copy the link and open it in a browser.
                </p>
              )}
            </>
          ) : (
            <p className="text-xs text-muted-foreground">Starting Cursor sign-in…</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={cancel}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {progress?.state === "failed" && progress.error && (
        <p className="text-xs text-amber-500">{progress.error}</p>
      )}
      {error && <p className="text-xs text-amber-500">{error}</p>}

      {!recovery && (
        <p className="text-xs text-muted-foreground">
          Signing out forgets the key here only. It stays valid until it expires unless you revoke
          it from Cursor&apos;s dashboard.
        </p>
      )}
    </div>
  );
}

function describeSource(auth: NonNullable<CursorSdkLoginProgress["auth"]>): string {
  switch (auth.source) {
    case "stored-login":
      return auth.email ? `Signed in as ${auth.email}` : "Signed in";
    case "api-key-config":
      return "Using the stored Cursor API key";
    case "host-snapshot":
      return "Using the host Cursor login snapshot. Remove Cursor from this test profile’s credential sources or clear the host Cursor credential, then restart the profile.";
    case "api-key-env":
      return "Using CURSOR_API_KEY from the environment";
    default:
      return "Signed in";
  }
}
