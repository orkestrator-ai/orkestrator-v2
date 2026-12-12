import { useEffect, useEffectEvent, useState, useRef } from "react";
import { parseGraphTemplate } from "@orkestrator/protocol/graphs/template";
import { Button } from "@/components/ui/button";
import { useScopeApi } from "@/hooks/useScopeBackend";
import * as api from "@/lib/backend/graph-templates";
import { graphDraftDirty, useGraphDesignerStore } from "@/stores/graphDesignerStore";

type Status =
  | { state: "loading" | "writing" | "saved" | "clear" }
  | { state: "recover"; text: string }
  | { state: "error"; error: string };
type Client = Pick<api.GraphTemplatesApi, "readEditorRecord" | "writeEditorRecord">;

/** At most one write and one pending replacement per editor. A close flushes
 * pending work. Only Save or an explicit discard clears the recovery record. */
export class DraftWriter {
  private pending: string | null | undefined;
  private writing = false;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  constructor(
    private client: Client,
    private owner: string,
    private revision: number,
    private report: (status: Status) => void,
  ) {}
  queue(text: string | null) {
    if (this.stopped) return;
    this.pending = text;
    this.report({ state: "writing" });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), text === null ? 0 : 350);
  }
  dispose() {
    this.stopped = true;
    clearTimeout(this.timer);
    void this.flush();
  }
  private async flush() {
    if (this.pending === undefined || this.writing) return;
    this.writing = true;
    try {
      while (this.pending !== undefined) {
        const text = this.pending;
        this.pending = undefined;
        this.revision = (
          await this.client.writeEditorRecord(
            { scope: "draft", owner: this.owner },
            text,
            this.revision,
          )
        ).revision;
        if (this.pending === undefined && !this.stopped)
          this.report({ state: text === null ? "clear" : "saved" });
      }
    } catch {
      if (!this.stopped)
        this.report({
          state: "error",
          error:
            "Draft backup failed. Save a copy before leaving, or reload to check for a newer draft.",
        });
    } finally {
      this.writing = false;
    }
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
  const draft = graphDraftDirty(editor) ? editor?.draft : null;
  const base = editor?.baseRevision ?? 0;
  const currentText = useEffectEvent(() =>
    draft ? JSON.stringify({ ...draft, revision: base }) : null,
  );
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
    if (draft) writer.queue(JSON.stringify({ ...draft, revision: base }));
    else if (hasCopy.current) writer.queue(null);
    hasCopy.current = !!draft;
  }, [writer, draft, base, enabled]);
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
    <div role="status" className="bg-flow-node px-3 py-1 text-xs text-muted-foreground">
      {status.state === "error"
        ? status.error
        : status.state === "writing"
          ? "Backing up draft…"
          : "Draft backed up · Save to update the template"}
    </div>
  );
}
