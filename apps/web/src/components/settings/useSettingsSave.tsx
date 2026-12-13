import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import type { SettingsSaveSnapshot } from "@orkestrator/protocol/contract/domains/projects";
import { codedErrorParts, hasErrorCode } from "@orkestrator/protocol/contract/ipc-error";
import { createUuid } from "@/lib/uuid";
import { Button } from "@/components/ui/button";

export type SettingsChange = { field: string; before: unknown; after: unknown };
type Change = SettingsChange;
type Operation = NonNullable<SettingsSaveSnapshot["operation"]>;
export function settingChange(field: string, before: unknown, after: unknown): Change {
  return { field, before: before ?? null, after: after ?? null };
}

/** How long a save waits between reads of its own running receipt. */
export const SETTINGS_SAVE_POLL_MS = 500;
const PROJECT_METADATA = new Set(["name", "gitUrl", "localPath", "icon"]);
const REJECTED_MARKER = "Invalid settings change";

/**
 * The submitted fields a settled receipt proves were written. Environment
 * fields are written together; a project save writes repository settings
 * before project details, so `repository-saved` proves only the former.
 */
export function committedChanges(op: Operation, changes: readonly Change[]): Change[] {
  if (op.state === "succeeded") return [...changes];
  if (op.state !== "partial") return [];
  if (["saved", "configuration-saved", "applying-network"].includes(op.stage)) return [...changes];
  if (op.stage === "repository-saved") return changes.filter((c) => !PROJECT_METADATA.has(c.field));
  return [];
}

/** A refusal before admission: nothing was recorded, so the form may be corrected and resent. */
function isDefinitiveRejection(error: unknown): boolean {
  return hasErrorCode(error, "settings-save-rejected", REJECTED_MARKER);
}

function rejectionMessage(error: unknown): string {
  const coded = codedErrorParts(error);
  const text = coded?.message || (error instanceof Error ? error.message : "");
  return text ? `Not saved. ${text}.` : "Not saved. Check your changes and try again.";
}

function isActive(op: Operation) {
  return op.actions.includes("refresh");
}

function outcome(op: SettingsSaveSnapshot["operation"], confirmed: string | null) {
  if (!op) return "";
  if (isActive(op)) return "Saving settings…";
  if (op.stage === "conflict")
    return "Another client changed a field you edited. Reopen settings to review the saved values.";
  if (op.stage === "runtime-changed")
    return "The environment's container changed since this save. Reopen settings to review its ports and network.";
  if (op.state === "failed")
    return op.error?.message
      ? `The last save was rejected: ${op.error.message}.`
      : "The last save was rejected. Check your changes and try again.";
  if (op.state === "interrupted" || op.stage === "renaming")
    return "Save interrupted. Review saved settings and the live branch before making another change.";
  if (op.stage === "repository-saved")
    return "Repository settings saved. Check project details before retrying.";
  const parts = [
    op.branch === "review"
      ? "The previous branch could not be verified. Inspect the checkout before renaming again."
      : "",
    op.branch === "unconfirmed"
      ? "Name saved. Git branch rename unconfirmed. Check the branch before renaming again."
      : "",
    op.ports === "rebuild-required" ? "Port changes were saved for the next rebuild." : "",
    op.ports === "next-start" ? "Ports saved for the next start." : "",
    op.network === "applied"
      ? "Saved domains applied."
      : op.network === "rebuild-required"
        ? "Saved domains require a rebuild."
        : op.network === "not-running"
          ? "Saved domains await container start."
          : op.actions.includes("retry-network")
            ? "Settings saved. Live network update unconfirmed."
            : "",
  ].filter(Boolean);
  // Only for a save this form settled, never for an old receipt seen on open.
  if (!parts.length && op.state === "succeeded" && op.operationId === confirmed)
    return "Settings saved.";
  return parts.join(" ");
}

export type SettingsSaveResult = {
  /** Whether the form is still the one that was submitted. */
  current: () => boolean;
  /** Every field and effect succeeded. */
  complete: boolean;
  /** The submitted changes the receipt proves were written. */
  committed: Change[];
};

/**
 * The observer owns only reads. Closing never aborts an admitted operation.
 *
 * `onCommitted` receives the submitted changes once their receipt settles,
 * whichever path observes it: the save itself, or the status poller after a
 * lost reply. Forms advance their saved baseline there, and only there.
 */
export function useSettingsSave(
  kind: "project" | "environment",
  targetId: string,
  open: boolean,
  form: string,
  onCommitted?: (changes: Change[]) => void,
) {
  const api = useScopeBackend();
  const [snapshot, setSnapshot] = useState<SettingsSaveSnapshot | null>(null);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [observing, setObserving] = useState({ kind, targetId, open, api });
  if (
    observing.kind !== kind ||
    observing.targetId !== targetId ||
    observing.open !== open ||
    observing.api !== api
  ) {
    setObserving({ kind, targetId, open, api });
    setSnapshot(null);
    setError("");
    setConfirmed(null);
  }
  const generation = useRef(0);
  const sequence = useRef(0);
  const formVersion = useRef(0);
  const inFlight = useRef(false);
  const installation = useRef<string | null>(null);
  const pending = useRef<string | null>(null);
  const uncertain = useRef<Parameters<typeof api.saveWorkspaceSettings>[0] | null>(null);
  // The submission whose receipt has not settled yet, bound to its request ID.
  const submission = useRef<{ requestId: string; changes: Change[] } | null>(null);
  const committedListener = useRef(onCommitted);
  useLayoutEffect(() => {
    committedListener.current = onCommitted;
  });
  useLayoutEffect(() => {
    formVersion.current++;
  }, [form]);
  useLayoutEffect(() => {
    const identity = ++generation.current;
    installation.current = null;
    pending.current = null;
    uncertain.current = null;
    submission.current = null;
    inFlight.current = false;
    return () => {
      generation.current = identity + 1;
    };
  }, [api, kind, targetId, open]);

  /** Settle the bound submission once its own receipt is terminal. */
  function settle(requestId: string, op: Operation): Change[] {
    const bound = submission.current;
    if (!bound || bound.requestId !== requestId || isActive(op)) return [];
    submission.current = null;
    if (op.state === "succeeded") setConfirmed(op.operationId);
    const committed = committedChanges(op, bound.changes);
    if (committed.length) committedListener.current?.(committed);
    return committed;
  }
  const settleRef = useRef(settle);
  useLayoutEffect(() => {
    settleRef.current = settle;
  });

  useEffect(() => {
    if (!open) return;
    const owner = generation.current;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const read = sequence.current;
      let delay = 5000;
      try {
        const requestId = pending.current;
        const latest = await api.getSettingsSave({
          kind,
          targetId,
          ...(requestId ? { requestId } : {}),
        });
        if (owner !== generation.current || read !== sequence.current) return;
        if (installation.current && latest.installationId !== installation.current) {
          setError("Backend changed. Reopen settings.");
          return;
        }
        installation.current = latest.installationId;
        if (requestId && !latest.operation) throw new Error();
        setSnapshot(latest);
        setError("");
        if (latest.operation && isActive(latest.operation)) delay = 1000;
        else if (!inFlight.current) {
          // A reply that was lost settles here, with the submission it answers.
          if (requestId && latest.operation) settleRef.current(requestId, latest.operation);
          pending.current = null;
          uncertain.current = null;
        }
      } catch {
        if (owner === generation.current && read === sequence.current)
          setError("Cannot confirm save status. Reconnecting…");
      } finally {
        if (owner === generation.current) timer = setTimeout(refresh, delay);
      }
    }
    void refresh();
    return () => clearTimeout(timer);
  }, [api, kind, open, targetId]);

  async function save(
    changes: Change[],
    retryNetwork?: string,
    retryBranch?: string,
  ): Promise<SettingsSaveResult | false> {
    const owner = generation.current;
    const version = formVersion.current;
    const current = () => generation.current === owner && version === formVersion.current;
    if (inFlight.current) return false;
    const replay = uncertain.current;
    if (
      replay &&
      JSON.stringify([changes, retryNetwork, retryBranch]) !==
        JSON.stringify([replay.changes, replay.retryNetwork, replay.retryBranch])
    ) {
      setError("A previous save is unconfirmed. Reopen settings to review the saved values.");
      return false;
    }
    const requestId = replay?.requestId ?? createUuid();
    inFlight.current = true;
    pending.current = requestId;
    sequence.current++;
    let rejected = false;
    try {
      const review = await api.getSettingsSave({ kind, targetId }).catch((cause) => {
        if (owner === generation.current && !replay) pending.current = null;
        throw cause;
      });
      if (owner !== generation.current) return false;
      if (!replay && review.operation && isActive(review.operation)) {
        setSnapshot(review);
        pending.current = null;
        return false;
      }
      if (
        (installation.current && installation.current !== review.installationId) ||
        (replay && replay.installationId !== review.installationId)
      )
        throw new Error("Backend changed. Reopen settings.");
      const { installationId, namespace } = review;
      installation.current = installationId;
      if (!replay) submission.current = { requestId, changes };
      let response: SettingsSaveSnapshot;
      try {
        uncertain.current = replay ?? {
          kind,
          targetId,
          installationId,
          namespace,
          requestId,
          changes,
          ...(retryNetwork ? { retryNetwork } : {}),
          ...(retryBranch ? { retryBranch } : {}),
        };
        response = await api.saveWorkspaceSettings(uncertain.current);
      } catch (cause) {
        if (isDefinitiveRejection(cause)) {
          // Refused before admission: nothing to recover. Free the form.
          rejected = true;
          if (owner === generation.current) {
            uncertain.current = null;
            pending.current = null;
            submission.current = null;
          }
          throw cause;
        }
        const recovered = await api.getSettingsSave({ kind, targetId, requestId });
        if (!recovered.operation) throw cause;
        response = recovered;
      }
      // The receipt exists: a replay of this key can only observe it now.
      if (owner !== generation.current) return false;
      uncertain.current = null;
      // Follow this request's own receipt until it settles, so its outcome
      // reaches the form that submitted it.
      while (response.operation && isActive(response.operation)) {
        sequence.current++;
        setSnapshot(response);
        await new Promise((resolve) => setTimeout(resolve, SETTINGS_SAVE_POLL_MS));
        if (owner !== generation.current) return false;
        try {
          const next = await api.getSettingsSave({ kind, targetId, requestId });
          if (owner !== generation.current) return false;
          if (next.operation) response = next;
        } catch {
          // The status poller keeps following `pending` and settles it.
          return false;
        }
      }
      if (owner !== generation.current) return false;
      sequence.current++;
      if (response.installationId !== installationId || !response.operation)
        throw new Error("Save unconfirmed");
      setSnapshot(response);
      setError("");
      pending.current = null;
      const committed = settle(requestId, response.operation);
      const complete = response.operation.state === "succeeded";
      if (!complete && !committed.length) return false;
      return { current, complete, committed };
    } catch (cause) {
      if (owner !== generation.current) return false;
      setError(
        rejected
          ? rejectionMessage(cause)
          : "Save unconfirmed. Check saved values before trying again.",
      );
      throw cause;
    } finally {
      if (owner === generation.current) inFlight.current = false;
    }
  }
  const op = snapshot?.operation;
  const message = error || outcome(op ?? null, confirmed);
  const notice = message ? (
    <div role="status" className="mb-4 rounded-md border bg-muted/40 p-3 text-sm">
      {message}
      {op?.actions.includes("retry-branch") && (
        <Button
          className="ml-2"
          size="sm"
          variant="outline"
          onClick={() => void save([], undefined, op.operationId).catch(() => undefined)}
        >
          Verify and retry branch rename
        </Button>
      )}
      {op?.actions.includes("retry-network") && (
        <Button
          className="ml-2"
          size="sm"
          variant="outline"
          onClick={() => void save([], op.operationId).catch(() => undefined)}
        >
          Retry network update
        </Button>
      )}
    </div>
  ) : null;
  return { save, notice };
}
