import { useState } from "react";
import { AlertCircle, Check, Copy, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { openInBrowser } from "@/lib/backend";
import { writeText } from "@/lib/native/clipboard";
import { logPageOpenFailure } from "@/lib/open-page";
import { cn } from "@/lib/utils";

/**
 * Everything a browser sign-in needs from the person: the one-time code, the
 * page's address as text, a button that opens it on this client, and a way to
 * copy each. The address is always there, so a sign-in can be finished from a
 * client that cannot open a page, or from another device altogether.
 *
 * Never an anchor: the desktop window denies `target="_blank"`, so a link
 * would look clickable and do nothing.
 */
export function SignInDetails({
  url,
  code,
  openLabel = "Open sign-in page",
  className,
}: {
  url?: string;
  code?: string;
  openLabel?: string;
  className?: string;
}) {
  // What was copied, not whether: a new code or address starts uncopied.
  const [copied, setCopied] = useState<string | null>(null);
  // Belongs to the code and address it happened with, like `copied`: a failure
  // to open an expired address says nothing about its replacement.
  const shown = JSON.stringify([url, code]);
  const [failure, setFailure] = useState<{ shown: string; message: string } | null>(null);
  const setError = (message: string | null) => setFailure(message ? { shown, message } : null);
  const error = failure?.shown === shown ? failure.message : null;

  const copy = async (value: string) => {
    try {
      await writeText(value);
      setCopied(value);
      setError(null);
    } catch {
      setError("Could not copy it. Select the text and copy it yourself.");
    }
  };
  const open = async (address: string) => {
    try {
      await openInBrowser(address);
      setError(null);
    } catch (cause) {
      logPageOpenFailure(cause);
      setError("Could not open the page here. Copy the address and open it in a browser.");
    }
  };

  return (
    <div className={cn("min-w-0 space-y-2", className)}>
      {code ? (
        <div className="flex items-center gap-2">
          <code className="select-all rounded bg-zinc-900 px-2 py-1 font-mono text-sm tracking-widest text-foreground">
            {code}
          </code>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-7 w-7"
            aria-label="Copy code"
            onClick={() => void copy(code)}
          >
            {copied === code ? (
              <Check className="h-3.5 w-3.5 text-success" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </Button>
        </div>
      ) : null}
      {url ? (
        <>
          <p
            data-testid="sign-in-address"
            // An authorize address runs to several hundred characters.
            className="max-h-20 select-all overflow-y-auto break-all font-mono text-xs text-muted-foreground"
          >
            {url}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => void open(url)}>
              <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
              {openLabel}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => void copy(url)}>
              {copied === url ? (
                <Check className="mr-1.5 h-3.5 w-3.5 text-success" />
              ) : (
                <Copy className="mr-1.5 h-3.5 w-3.5" />
              )}
              {copied === url ? "Link copied" : "Copy link"}
            </Button>
          </div>
        </>
      ) : null}
      {error ? (
        <p role="alert" className="flex items-start gap-1.5 text-xs text-failure">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {error}
        </p>
      ) : null}
    </div>
  );
}
