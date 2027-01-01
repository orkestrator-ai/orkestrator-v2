import { useEffect, useRef } from "react";
import type { Monaco } from "@monaco-editor/react";
import { registerMonacoFileSaveCommand } from "./MonacoFileEditor";
import type { TextComparisonView } from "./open-text-comparison";
import { TextComparisonEditor } from "./TextComparisonEditor";

interface FileConflictDiffProps {
  language: string;
  /** The newer version on disk (left, read-only). */
  disk: string;
  /** The unsaved buffer (right, editable, so the user can merge into it). */
  mine: string;
  onChange: (value: string) => void;
  /** Ctrl/Cmd+S uses the ordinary checked save. */
  onSave: () => void;
}

/** Side-by-side comparison of a save conflict. */
export function FileConflictDiff({
  language,
  disk,
  mine,
  onChange,
  onSave,
}: FileConflictDiffProps) {
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);

  useEffect(() => {
    onChangeRef.current = onChange;
    onSaveRef.current = onSave;
  });

  const handleOpen = (view: TextComparisonView, monaco: Monaco) => {
    const modified = view.getModifiedEditor();
    modified.onDidChangeModelContent(() => onChangeRef.current(modified.getValue()));
    for (const pane of [view.getOriginalEditor(), modified]) {
      registerMonacoFileSaveCommand(pane, monaco, () => onSaveRef.current);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="grid grid-cols-2 border-b border-border bg-background text-xs text-muted-foreground">
        <span className="truncate px-4 py-1.5">On disk (newer, read-only)</span>
        <span className="truncate border-l border-border px-4 py-1.5">Your edits (unsaved)</span>
      </div>
      <div className="min-h-0 flex-1">
        <TextComparisonEditor
          language={language}
          original={disk}
          modified={mine}
          readOnly={false}
          onOpen={handleOpen}
        />
      </div>
    </div>
  );
}
