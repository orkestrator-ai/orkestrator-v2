import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import type { SettingsSaveSnapshot } from "@orkestrator/protocol/contract/domains/projects";
import { createUuid } from "@/lib/uuid";
import { Button } from "@/components/ui/button";

type Change = { field: string; before: unknown; after: unknown };
export function settingChange(field: string, before: unknown, after: unknown): Change {
  return { field, before: before ?? null, after: after ?? null };
}

function outcome(op: SettingsSaveSnapshot["operation"]) {
  if (!op) return "";
  if (op.actions.includes("refresh")) return "Saving settings…";
  if (op.stage === "conflict")
    return "Another client changed a field you edited. Reopen settings to review the saved values.";
  if (op.state === "failed") return "The last save was rejected. Check your changes and try again.";
  if (op.state === "interrupted" || op.stage === "renaming")
    return "Save interrupted. Review saved settings and the live branch before making another change.";
  if (op.stage === "repository-saved")
    return "Repository settings saved. Check project details before retrying.";
  return [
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
  ]
    .filter(Boolean)
    .join(" ");
}

/** The observer owns only reads. Closing never aborts an admitted operation. */
export function useSettingsSave(
  kind: "project" | "environment",
  targetId: string,
  open: boolean,
  form: string,
) {
  const api = useScopeBackend();
  const [snapshot, setSnapshot] = useState<SettingsSaveSnapshot | null>(null);
  const [error, setError] = useState("");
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
  }
  const generation = useRef(0);
  const sequence = useRef(0);
  const formVersion = useRef(0);
  const inFlight = useRef(false);
  const installation = useRef<string | null>(null);
  const pending = useRef<string | null>(null);
  const uncertain = useRef<Parameters<typeof api.saveWorkspaceSettings>[0] | null>(null);
  useLayoutEffect(() => {
    formVersion.current++;
  }, [form]);
  useLayoutEffect(() => {
    const identity = ++generation.current;
    installation.current = null;
    pending.current = null;
    uncertain.current = null;
    inFlight.current = false;
    return () => {
      generation.current = identity + 1;
    };
  }, [api, kind, targetId, open]);
  useEffect(() => {
    if (!open) return;
    const owner = generation.current;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const read = sequence.current;
      let delay = 5000;
      try {
        const latest = await api.getSettingsSave({
          kind,
          targetId,
          ...(pending.current ? { requestId: pending.current } : {}),
        });
        if (owner !== generation.current || read !== sequence.current) return;
        if (installation.current && latest.installationId !== installation.current) {
          setError("Backend changed. Reopen settings.");
          return;
        }
        installation.current = latest.installationId;
        if (pending.current && !latest.operation) throw new Error();
        setSnapshot(latest);
        setError("");
        if (latest.operation?.actions.includes("refresh")) delay = 1000;
        else if (!inFlight.current) {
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
  async function save(changes: Change[], retryNetwork?: string, retryBranch?: string) {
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
    try {
      const review = await api.getSettingsSave({ kind, targetId }).catch((cause) => {
        if (owner === generation.current) pending.current = null;
        throw cause;
      });
      if (owner !== generation.current) return false;
      if (!replay && review.operation?.actions.includes("refresh")) {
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
        const recovered = await api.getSettingsSave({ kind, targetId, requestId });
        if (!recovered.operation) throw cause;
        response = recovered;
      }
      if (owner !== generation.current) return false;
      sequence.current++;
      if (response.installationId !== installationId || !response.operation)
        throw new Error("Save unconfirmed");
      uncertain.current = null;
      setSnapshot(response);
      setError("");
      if (!response.operation.actions.includes("refresh")) pending.current = null;
      const complete = response.operation.state === "succeeded";
      if (!complete && response.operation.stage !== "saved") return false;
      return { current, complete };
    } catch (cause) {
      if (owner !== generation.current) return false;
      setError("Save unconfirmed. Check saved values before trying again.");
      throw cause;
    } finally {
      if (owner === generation.current) inFlight.current = false;
    }
  }
  const op = snapshot?.operation;
  const message = error || outcome(op ?? null);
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
