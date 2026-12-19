import { useEffect, useRef, type RefObject } from "react";
import {
  nativeSessionsClient,
  reportMailDraftFocusCommand,
} from "@orkestrator/protocol/contract/domains/native-sessions";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { useNodeScope } from "@/lib/node-scope/providers";
import { createUuid } from "@/lib/uuid";

const COMMAND = reportMailDraftFocusCommand.name;

/**
 * Reports, renews and releases one composer’s hold on mail and queued prompts.
 * Only a visible tab with a nonempty draft supplies a key. The
 * hold itself is taken only while that composer's input has keyboard focus in
 * a visible, focused window, so a split pane the person tabbed into holds as
 * well as one they clicked.
 *
 * `submittedRequestId` names the request the visible content was already
 * submitted as, only while it is shown unchanged. The backend then lets that
 * request's own delivery pass this editor. A change is reported at once, so an
 * edit holds again without waiting for the next renewal.
 */
export function useMailDraftFocus(
  inputRef: RefObject<HTMLElement | null>,
  draftKey: string | undefined,
  submittedRequestId?: string,
): void {
  const scope = useNodeScope();
  const submittedRef = useRef(submittedRequestId);
  const refreshRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    if (submittedRef.current === submittedRequestId) return;
    submittedRef.current = submittedRequestId;
    refreshRef.current?.();
  }, [submittedRequestId]);
  useEffect(() => {
    if (!draftKey) return;
    const root = inputRef.current;
    // The native input container also holds menus, which must not count as typing.
    const input =
      root instanceof HTMLTextAreaElement
        ? root
        : root?.querySelector<HTMLElement>(".native-compose-input");
    if (!input) return;

    const client = scope.domain(nativeSessionsClient);
    const node = scope.client;
    // A node's support can change only with its connection: a new hello or
    // a reconnect after a gap (the backend may have been upgraded in place).
    let generation = 0;
    let wasLive = node.connection.get() === "live";
    let refusedIn: number | undefined;
    const supported = () => {
      if (refusedIn === generation) return false;
      // A node with no negotiated domains answers for itself (an older one
      // with `unknown-command`). A negotiated node below the command's
      // version keeps its own policy and is never asked.
      if (node.domains.get() == null) return true;
      const version = client.version();
      return version !== null && version >= reportMailDraftFocusCommand.since;
    };

    const editorId = createUuid();
    let sequence = 0;
    let renewal: ReturnType<typeof setInterval> | undefined;
    const report = async (key: string | null) => {
      if (!supported()) return;
      const asked = generation;
      try {
        const submitted = key === null ? undefined : submittedRef.current;
        await client.api().report_mail_draft_focus({
          editorId,
          sequence: ++sequence,
          draftKey: key,
          ...(submitted ? { submittedRequestId: submitted } : {}),
        });
      } catch (error) {
        // A lost renewal or release on a current node is bounded by the
        // backend's 12-second expiry. A refusal stops renewals only for the
        // generation that gave it; a late one from an older generation is moot.
        const code = incompatibility(error, COMMAND)?.code;
        if (code === "unknown-command" || code === "unsupported-version") refusedIn = asked;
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
    const nextGeneration = () => {
      generation++;
      // Hold at once on a node that has just gained the command.
      if (renewal !== undefined && focused()) void report(draftKey);
    };
    refreshRef.current = () => {
      if (renewal !== undefined && focused()) void report(draftKey);
    };
    const stopDomains = node.domains.subscribe(nextGeneration);
    const stopConnection = node.connection.subscribe((state) => {
      const live = state === "live";
      if (live && !wasLive) nextGeneration();
      wasLive = live;
    });
    input.addEventListener("focus", sync);
    input.addEventListener("blur", release);
    window.addEventListener("focus", sync);
    window.addEventListener("blur", release);
    window.addEventListener("pagehide", release);
    window.addEventListener("pageshow", sync);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      refreshRef.current = undefined;
      stopDomains();
      stopConnection();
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
