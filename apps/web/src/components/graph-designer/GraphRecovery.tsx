import { useEffect, useEffectEvent, useState, useRef } from "react";
import { parseGraphTemplate } from "@orkestrator/protocol/graphs/template";
import { Button } from "@/components/ui/button";
import { useScopeApi } from "@/hooks/useScopeBackend";
import * as api from "@/lib/backend/graph-templates";
import {
  graphDraftDirty,
  graphEditorTemplate,
  isGraphRevisionConflict,
  useGraphDesignerStore,
} from "@/stores/graphDesignerStore";

type Status =
  | { state: "loading" | "writing" | "saved" | "clear" }
  | { state: "recover"; text: string }
  | { state: "error"; error: string; retry?: boolean };
type Client = Pick<api.GraphTemplatesApi, "readEditorRecord" | "writeEditorRecord">;

/** Automatic retries of a failed backup write before it waits for the user. */
export const DRAFT_BACKUP_RETRIES = 3;
/** Typing pauses this long before the draft is backed up. */
export const DRAFT_BACKUP_DEBOUNCE_MS = 350;
/** First retry delay; each later retry waits twice as long. */
export const DRAFT_BACKUP_RETRY_MS = 1_000;

const FAILED =
  "Draft backup failed. Save a copy before leaving, or reload to check for a newer draft.";
const CONFLICT =
  "Another window changed this draft's backup. Reload to see it; this window no longer backs up.";

/** At most one write and one pending replacement per editor. A close flushes
 * pending work. Only Save or an explicit discard clears the recovery record.
 * A failed write keeps the newest pending work and retries it a few times;
 * a write another window got in first is never overwritten. */
export class DraftWriter {
  private pending: string | null | undefined;
  private writing = false;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private failures = 0;
  private conflicted = false;
  constructor(
    private client: Client,
    private owner: string,
    private revision: number,
    private report: (status: Status) => void,
    private timing: { retryMs?: number; debounceMs?: number } = {},
  ) {}
  queue(text: string | null) {
    if (this.stopped || this.conflicted) return;
    this.pending = text;
    this.failures = 0;
    this.report({ state: "writing" });
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => void this.flush(),
      text === null ? 0 : (this.timing.debounceMs ?? DRAFT_BACKUP_DEBOUNCE_MS),
    );
  }
  /** Tries the pending work again now (the user's Retry). */
  retry() {
    if (this.conflicted || this.pending === undefined) return;
    this.failures = 0;
    clearTimeout(this.timer);
    this.report({ state: "writing" });
    void this.flush();
  }
  dispose() {
    this.stopped = true;
    // Pending work still reaches storage: flushed now, or by the write in
    // flight, or by a retry if that write fails.
    clearTimeout(this.timer);
    void this.flush();
  }
  private target() {
    return { scope: "draft" as const, owner: this.owner };
  }
  private async flush() {
    if (this.pending === undefined || this.writing || this.conflicted) return;
    this.writing = true;
    let failure: { error: unknown; text: string | null } | null = null;
    try {
      while (this.pending !== undefined) {
        const text = this.pending;
        this.pending = undefined;
        try {
          this.revision = (
            await this.client.writeEditorRecord(this.target(), text, this.revision)
          ).revision;
        } catch (error) {
          failure = { error, text };
          break;
        }
        this.failures = 0;
        if (this.pending === undefined && !this.stopped)
          this.report({ state: text === null ? "clear" : "saved" });
      }
    } finally {
      this.writing = false;
    }
    if (failure) await this.recover(failure.error, failure.text);
  }
  /** After a failed write of `text`: reconcile, then retry the newest work. */
  private async recover(error: unknown, text: string | null) {
    // Newer work queued meanwhile supersedes the text that failed.
    if (this.pending === undefined) this.pending = text;
    if (isGraphRevisionConflict(error)) {
      // An ambiguous earlier write may have landed after all: adopt it when
      // the stored text is ours, otherwise leave the other window's copy be.
      let row: { revision: number; text: string | null } | null = null;
      try {
        row = await this.client.readEditorRecord(this.target());
      } catch {
        row = null;
      }
      if (row && row.text === text) {
        this.revision = row.revision;
        if (this.pending === text) this.pending = undefined;
        if (this.pending === undefined) {
          if (!this.stopped) this.report({ state: text === null ? "clear" : "saved" });
          return;
        }
        void this.flush();
        return;
      }
      this.conflicted = true;
      this.pending = undefined;
      if (!this.stopped) this.report({ state: "error", error: CONFLICT });
      return;
    }
    this.failures += 1;
    if (this.failures > DRAFT_BACKUP_RETRIES) {
      if (!this.stopped) this.report({ state: "error", error: FAILED, retry: true });
      return;
    }
    if (!this.stopped) this.report({ state: "error", error: FAILED });
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => void this.flush(),
      (this.timing.retryMs ?? DRAFT_BACKUP_RETRY_MS) * 2 ** (this.failures - 1),
    );
  }
}

export function GraphRecovery({
  tabId,
  environmentId,
  projectId,
}: {
  tabId: string;
  environmentId: string;
  projectId: string | null;
}) {
  const client = useScopeApi(api.createGraphTemplatesApi, api);
  const editor = useGraphDesignerStore((s) => s.tabs.get(tabId)?.editor ?? null);
  const restore = useGraphDesignerStore((s) => s.restoreDraft);
  const [status, setStatus] = useState<Status>({ state: "loading" });
  const [writer, setWriter] = useState<DraftWriter | null>(null);
  const [enabled, setEnabled] = useState(false);
  const hasCopy = useRef(false);
  // The backup holds what Save would store: the draft under its pinned id.
  const backup =
    editor && graphDraftDirty(editor) ? JSON.stringify(graphEditorTemplate(editor)) : null;
  const draft = backup !== null ? editor?.draft : null;
  const currentText = useEffectEvent(() => backup);
  useEffect(() => {
    let live = true;
    let active: DraftWriter | undefined;
    void client
      .readEditorRecord({ scope: "draft", owner: environmentId })
      .then((row) => {
        if (!live) return;
        active = new DraftWriter(client, environmentId, row.revision, setStatus);
        setWriter(active);
        if (row.text && row.text !== currentText()) {
          setStatus({ state: "recover", text: row.text });
          hasCopy.current = true;
        } else {
          setEnabled(true);
          setStatus({ state: "clear" });
        }
      })
      .catch(() => {
        if (live)
          setStatus({ state: "error", error: "Draft backup unavailable. Save before leaving." });
      });
    return () => {
      live = false;
      active?.dispose();
    };
  }, [client, environmentId]);
  useEffect(() => {
    if (!enabled || !writer) return;
    if (backup !== null) writer.queue(backup);
    else if (hasCopy.current) writer.queue(null);
    hasCopy.current = backup !== null;
  }, [writer, backup, enabled]);
  if (status.state === "recover") {
    const valid = parseGraphTemplate(status.text);
    return (
      <div
        className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-1 text-xs"
        role="status"
      >
        {valid.ok ? (
          <>
            <span>Unfinished draft · {valid.value.name}</span>
            <Button
              size="sm"
              disabled={!!draft}
              onClick={() => {
                restore(tabId, valid.value, projectId);
                setEnabled(true);
              }}
            >
              Resume draft
            </Button>
          </>
        ) : (
          <>
            <span>
              Repair the draft to resume · {valid.errors[0]?.path} {valid.errors[0]?.message}
            </span>
            <textarea
              className="w-full max-h-48 font-mono"
              rows={5}
              aria-label="Incomplete draft JSON"
              value={status.text}
              onChange={(event) => setStatus({ state: "recover", text: event.target.value })}
            />
          </>
        )}
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            hasCopy.current = false;
            writer?.queue(null);
            setEnabled(true);
          }}
        >
          Discard backup
        </Button>
      </div>
    );
  }
  if (
    status.state === "clear" ||
    status.state === "loading" ||
    (!editor && status.state === "error")
  )
    return null;
  return (
    <div
      role="status"
      className="flex items-center gap-2 bg-flow-node px-3 py-1 text-xs text-muted-foreground"
    >
      {status.state === "error"
        ? status.error
        : status.state === "writing"
          ? "Backing up draft…"
          : "Draft backed up · Save to update the template"}
      {status.state === "error" && status.retry ? (
        <Button size="sm" variant="outline" onClick={() => writer?.retry()}>
          Retry backup
        </Button>
      ) : null}
    </div>
  );
}
