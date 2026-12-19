import { useEffect, type RefObject } from "react";
import { nativeSessionsClient } from "@orkestrator/protocol/contract/domains/native-sessions";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { useNodeScope } from "@/lib/node-scope/providers";
import { createUuid } from "@/lib/uuid";

/** Only the active tab supplies a key, and only while its visible draft has content. */
export function useMailDraftFocus(
  inputRef: RefObject<HTMLElement | null>,
  draftKey: string | undefined,
): void {
  const scope = useNodeScope();
  useEffect(() => {
    if (!draftKey) return;
    const root = inputRef.current;
    // The native input container also holds menus, which must not count as typing.
    const input =
      root instanceof HTMLTextAreaElement
        ? root
        : root?.querySelector<HTMLElement>(".native-compose-input");
    if (!input) return;

    const editorId = createUuid();
    let sequence = 0;
    let renewal: ReturnType<typeof setInterval> | undefined;
    let unsupported = false;
    const report = async (key: string | null) => {
      if (unsupported) return;
      try {
        await scope.domain(nativeSessionsClient).api().report_mail_draft_focus({
          editorId,
          sequence: ++sequence,
          draftKey: key,
        });
      } catch (error) {
        // Older nodes keep their existing policy. A lost renewal or release
        // on a current node is bounded by the backend's 12-second expiry.
        if (incompatibility(error, "report_mail_draft_focus")?.code === "unknown-command") {
          unsupported = true;
        }
      }
    };
    const release = () => {
      if (renewal === undefined) return;
      clearInterval(renewal);
      renewal = undefined;
      void report(null);
    };
    const focused = () =>
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      document.activeElement === input;
    const sync = () => {
      if (!focused()) return release();
      if (renewal !== undefined) return;
      void report(draftKey);
      renewal = setInterval(() => {
        if (focused()) void report(draftKey);
        else release();
      }, 4_000);
    };
    input.addEventListener("focus", sync);
    input.addEventListener("blur", release);
    window.addEventListener("focus", sync);
    window.addEventListener("blur", release);
    window.addEventListener("pagehide", release);
    window.addEventListener("pageshow", sync);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      input.removeEventListener("focus", sync);
      input.removeEventListener("blur", release);
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", release);
      window.removeEventListener("pagehide", release);
      window.removeEventListener("pageshow", sync);
      document.removeEventListener("visibilitychange", sync);
      release();
    };
  }, [scope, inputRef, draftKey]);
}
