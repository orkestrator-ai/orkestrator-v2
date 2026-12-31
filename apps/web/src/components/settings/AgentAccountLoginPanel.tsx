import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SignInDetails } from "@/components/sign-in/SignInDetails";
import { useAccountMachine } from "@/components/settings/account-machine";
import type { AgentAccountLoginProgress } from "@orkestrator/protocol/agent-accounts";
import { useScopeBackend } from "@/hooks/useScopeBackend";

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * The browser step of a backend-driven sign-in: the link to open and, for
 * Claude, the field the code the page shows is pasted into. Shared by
 * Settings (adding an account) and the recovery card (signing the active
 * account in again).
 */
export function AgentAccountLoginPanel({
  progress,
  onCancel,
  onSubmitCode,
  onError,
}: {
  progress: AgentAccountLoginProgress;
  onCancel: () => void;
  onSubmitCode?: (code: string) => Promise<void>;
  onError: (message: string) => void;
}) {
  const nodeBackend = useScopeBackend();
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const { machine } = useAccountMachine();
  const url = progress.url;
  const renewing = progress.mode === "reauthenticate";

  const submit = async () => {
    setSubmitting(true);
    try {
      if (onSubmitCode) await onSubmitCode(code);
      else await nodeBackend.submitAgentAccountLoginCode(code, machine);
      setCode("");
    } catch (cause) {
      onError(messageOf(cause));
    } finally {
      setSubmitting(false);
    }
  };

  const instruction =
    onSubmitCode && progress.needsCode
      ? "Sign in in your browser, then paste the code or final redirect URL from the browser."
      : renewing
        ? progress.needsCode
          ? "Sign in in your browser, then paste the code the page shows."
          : "Open the page, sign in and enter this code:"
        : progress.needsCode
          ? "Sign in with the account you want to add, then paste the code the page shows."
          : "Open the page, sign in with the account you want to add and enter this code:";

  return (
    <div
      aria-label="Account sign-in"
      className="space-y-3 rounded-md border border-border/60 bg-muted/30 p-3"
    >
      {!url ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Starting sign-in…
        </p>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">{instruction}</p>
          <SignInDetails url={url} code={progress.userCode} />
          {progress.needsCode ? (
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <Input
                // A machine-wide sign-in takes a full redirect URL, which
                // carries the authorization code; account sign-in keeps the
                // short code visible as before.
                type={onSubmitCode ? "password" : "text"}
                aria-label="Sign-in code"
                placeholder="Paste code"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                className="h-8 text-xs"
                autoComplete="off"
                spellCheck={false}
              />
              <Button
                type="submit"
                size="sm"
                disabled={submitting || !code.trim() || progress.codeSubmitted}
              >
                {submitting || progress.codeSubmitted ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : null}
                Continue
              </Button>
            </form>
          ) : (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" />
              Waiting for you to approve the sign-in…
            </p>
          )}
        </>
      )}
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
        Cancel sign-in
      </Button>
    </div>
  );
}
