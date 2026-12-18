import { useEffect, useState } from "react";
import { redactSecrets } from "@orkestrator/protocol/secret-redaction";
import { Skeleton } from "@/components/ui/skeleton";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { stripAnsi } from "@/lib/terminal-utils";

// Lines the backend writes to the setup output (`commands/environment.ts`).
// Each attempt starts with one of these, so earlier attempts sharing the same
// session and history are left out.
const ATTEMPT_START =
  /^\[orkestrator\] (?:Preparing workspace|Starting environment setup|No setup commands to run|Setup failed before any command ran:)/;
// A failed attempt ends with one summary line; what the interactive shell
// prints after it is not part of the failure.
const FAILURE_SUMMARY =
  /^\[orkestrator\] (?:\S.* failed with exit code \d+|Setup failed(?: before any command ran)?:)/;

/** The current attempt's output, up to its failure summary: the last 40 lines. */
export function setupFailureExcerpt(text: string): string {
  const lines = stripAnsi(text.slice(-65536))
    .replace(/\r\n?/g, "\n")
    // Other control characters (a lone escape, backspace) never render usefully.
    // oxlint-disable-next-line no-control-regex -- removing control characters is the point
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .split("\n");
  let start = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    if (ATTEMPT_START.test(lines[index]!)) {
      start = index;
      break;
    }
  }
  let end = lines.length;
  for (let index = start; index < lines.length; index++) {
    if (FAILURE_SUMMARY.test(lines[index]!)) {
      end = index + 1;
      break;
    }
  }
  const plain = lines.slice(start, end).join("\n").trim();
  return redactSecrets(plain).split("\n").slice(-40).join("\n").slice(-8192);
}

function scrollToEnd(element: HTMLPreElement | null) {
  if (element) element.scrollTop = element.scrollHeight;
}

/**
 * One read per failed attempt, including when the view missed the entire run.
 * Only the latest attempt is shown: a retry that failed before opening its
 * terminal leaves its own line rather than reusing the previous attempt's.
 */
export function SetupFailureOutput({ environmentId }: { environmentId: string }) {
  const backend = useScopeBackend();
  const [output, setOutput] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    async function read() {
      const id = `${environmentId}:setup`;
      const snapshot = await backend.getTerminalOutputSnapshot(id);
      if (snapshot.output || snapshot.generation !== 0) return snapshot.output;
      // After backend restart the in-memory buffer is gone. The state read
      // reopens this setup session's history under its stable identity.
      await backend.getTerminalStateSnapshot(id);
      const page = await backend.getTerminalHistoryPage(id);
      return page?.rows.map((row) => row.text).join("\n") ?? "";
    }
    void read().then(
      (text) => {
        if (active) setOutput(setupFailureExcerpt(text));
      },
      () => {
        if (active) setOutput("");
      },
    );
    return () => {
      active = false;
    };
  }, [backend, environmentId, retry]);

  return (
    <section aria-label="Setup output" className="w-full min-w-0 max-w-2xl text-left text-xs">
      <h3 className="mb-1.5 font-medium text-foreground">Setup output</h3>
      {output === null ? (
        <div role="status" aria-label="Loading setup output">
          <Skeleton className="h-24 w-full" />
        </div>
      ) : output ? (
        <pre
          tabIndex={0}
          aria-label="Last lines of setup output"
          ref={scrollToEnd}
          className="max-h-56 overflow-auto rounded-md border border-divider bg-muted/40 p-3 font-mono text-xs leading-5 whitespace-pre-wrap [overflow-wrap:anywhere] text-foreground"
        >
          {output}
        </pre>
      ) : (
        <p>
          Setup output is unavailable.{" "}
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => {
              setOutput(null);
              setRetry((count) => count + 1);
            }}
          >
            Reload output
          </button>
        </p>
      )}
    </section>
  );
}
