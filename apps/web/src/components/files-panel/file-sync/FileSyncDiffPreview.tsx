import { useEffect, useState } from "react";
import { DiffEditor } from "@monaco-editor/react";
import { Loader2 } from "lucide-react";
import { useConfigStore } from "@/stores";
import { DEFAULT_TERMINAL_APPEARANCE } from "@/constants/terminal";
import { ensureMonacoConfigured, isMonacoConfigured } from "@/lib/monaco-loader";
import { configureMonacoFileEditor } from "@/components/terminal/MonacoFileEditor";

/**
 * Read-only side-by-side preview of a sync: another machine's copy on the
 * left, the file that would replace it on the right. Neither side is
 * editable, and the texts live only in this component's models.
 */
export function FileSyncDiffPreview({
  path,
  targetLabel,
  sourceLabel,
  target,
  source,
}: {
  path: string;
  targetLabel: string;
  sourceLabel: string;
  target: string;
  source: string;
}) {
  const terminalAppearance =
    useConfigStore((state) => state.config.global.terminalAppearance) ||
    DEFAULT_TERMINAL_APPEARANCE;
  const [monacoReady, setMonacoReady] = useState(isMonacoConfigured);
  const [monacoFailed, setMonacoFailed] = useState(false);

  useEffect(() => {
    if (monacoReady) return;
    let cancelled = false;
    void ensureMonacoConfigured().then(
      () => {
        if (!cancelled) setMonacoReady(true);
      },
      () => {
        if (!cancelled) setMonacoFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [monacoReady]);

  const loading = (
    <div className="flex h-full items-center justify-center">
      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
    </div>
  );
  // Model paths name the file, so Monaco picks the language from it.
  const name = path.split("/").at(-1) ?? path;

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="file-sync-diff-preview">
      <div className="grid grid-cols-2 border-b border-border bg-background text-xs text-muted-foreground">
        <span className="truncate px-4 py-1.5">{targetLabel}</span>
        <span className="truncate border-l border-border px-4 py-1.5">{sourceLabel}</span>
      </div>
      <div className="min-h-0 flex-1">
        {monacoFailed ? (
          <p className="p-4 text-sm text-failure">The comparison view could not be loaded.</p>
        ) : !monacoReady ? (
          loading
        ) : (
          <DiffEditor
            height="100%"
            original={target}
            modified={source}
            originalModelPath={`file-sync/target/${name}`}
            modifiedModelPath={`file-sync/source/${name}`}
            theme="vs-dark"
            beforeMount={configureMonacoFileEditor}
            loading={loading}
            options={{
              originalEditable: false,
              readOnly: true,
              domReadOnly: true,
              renderSideBySide: true,
              ignoreTrimWhitespace: false,
              useInlineViewWhenSpaceIsLimited: true,
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              fontSize: terminalAppearance.fontSize,
              fontFamily: `"${terminalAppearance.fontFamily}", "Fira Code", monospace`,
              wordWrap: "on",
              automaticLayout: true,
            }}
          />
        )}
      </div>
    </div>
  );
}
