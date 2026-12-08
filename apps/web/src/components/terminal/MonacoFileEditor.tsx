import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Editor, { type BeforeMount, type OnChange, type OnMount } from "@monaco-editor/react";
import { AlertCircle, Loader2 } from "lucide-react";
import { useConfigStore } from "@/stores";
import { DEFAULT_TERMINAL_APPEARANCE } from "@/constants/terminal";
import { ensureMonacoConfigured, isMonacoConfigured } from "@/lib/monaco-loader";
import { registerDotenvLanguage } from "@/lib/monaco-dotenv";
import { Button } from "@/components/ui/button";

interface MonacoFileEditorProps {
  language: string;
  value: string;
  onChange: (value: string) => void;
  onSave: () => void | Promise<unknown>;
  lineNumber?: number;
  columnNumber?: number;
  navigationRequestId?: number;
  isActive: boolean;
  /**
   * Drawn from the first render until the editor has mounted, in place of the
   * editor's own loading states, so a file opens through one placeholder
   * (plan item 2003, LZ-3). Positioned by the caller.
   */
  placeholder?: ReactNode;
}

type MonacoBeforeMountApi = Parameters<BeforeMount>[0];
type MonacoMountedEditor = Parameters<OnMount>[0];
type MonacoMountApi = Parameters<OnMount>[1];

export function disableMonacoFileDiagnostics(monaco: MonacoBeforeMountApi): void {
  monaco.typescript.typescriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: true,
    noSyntaxValidation: true,
  });
  monaco.typescript.javascriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: true,
    noSyntaxValidation: true,
  });
  monaco.json.jsonDefaults.setDiagnosticsOptions({
    validate: false,
  });
}

export function configureMonacoFileEditor(monaco: MonacoBeforeMountApi): void {
  disableMonacoFileDiagnostics(monaco);
  registerDotenvLanguage(monaco);
}

/**
 * Binds Cmd/Ctrl+S in `editor` to the latest save callback, for as long as
 * the editor lives.
 *
 * Not `editor.addCommand`: Monaco registers that in its global command and
 * keybinding registries, unscoped to the editor and with no way to remove it,
 * so every unmounted file tab kept its editor and the whole detached pane
 * subtree alive (ui-performance 3001, the DOM-node rise), and with several
 * editors Cmd/Ctrl+S ran whichever handler was added last. `addAction` scopes
 * the keybinding to this editor (`editorId`) and returns a disposable, which
 * the editor's own disposal releases.
 */
export function registerMonacoFileSaveCommand(
  editor: Pick<MonacoMountedEditor, "addAction" | "onDidDispose">,
  monaco: Pick<MonacoMountApi, "KeyMod" | "KeyCode">,
  getOnSave: () => () => unknown,
): { dispose(): void } {
  const registration = editor.addAction({
    id: "orkestrator.saveFile",
    label: "Save File",
    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
    run: () => {
      void getOnSave()();
    },
  });
  editor.onDidDispose(() => registration.dispose());
  return registration;
}

export function revealMonacoFileLocation(
  editor: MonacoMountedEditor | null,
  lineNumber: number | undefined,
  columnNumber: number | undefined,
  shouldFocus = true,
): void {
  if (!editor || !lineNumber) return;
  const requestedPosition = { lineNumber, column: columnNumber ?? 1 };
  const position = editor.getModel()?.validatePosition(requestedPosition) ?? requestedPosition;
  editor.setPosition(position, "transcript-link");
  editor.revealPositionInCenter(position);
  if (shouldFocus) editor.focus();
}

export function forwardMonacoFileChange(
  nextValue: string | undefined,
  onChange: MonacoFileEditorProps["onChange"],
): void {
  if (nextValue !== undefined) onChange(nextValue);
}

export function MonacoFileEditor({
  language,
  value,
  onChange,
  onSave,
  lineNumber,
  columnNumber,
  navigationRequestId,
  isActive,
  placeholder,
}: MonacoFileEditorProps) {
  const terminalAppearance =
    useConfigStore((state) => state.config.global.terminalAppearance) ||
    DEFAULT_TERMINAL_APPEARANCE;
  const onSaveRef = useRef(onSave);
  const editorRef = useRef<MonacoMountedEditor | null>(null);
  const [monacoReady, setMonacoReady] = useState(isMonacoConfigured);
  const [monacoFailed, setMonacoFailed] = useState(false);
  const [monacoAttempt, setMonacoAttempt] = useState(0);
  const [editorMounted, setEditorMounted] = useState(false);

  useEffect(() => {
    onSaveRef.current = onSave;
  }, [onSave]);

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
  }, [monacoAttempt, monacoReady]);

  const handleEditorWillMount: BeforeMount = configureMonacoFileEditor;

  const handleEditorMount: OnMount = useCallback(
    (editor, monaco) => {
      editorRef.current = editor;
      registerMonacoFileSaveCommand(editor, monaco, () => onSaveRef.current);
      revealMonacoFileLocation(editor, lineNumber, columnNumber, isActive);
      setEditorMounted(true);
    },
    [columnNumber, isActive, lineNumber],
  );

  useEffect(() => {
    if (navigationRequestId === undefined || !isActive) return;
    revealMonacoFileLocation(editorRef.current, lineNumber, columnNumber, true);
  }, [columnNumber, isActive, lineNumber, navigationRequestId]);

  const handleEditorChange: OnChange = useCallback(
    (nextValue) => {
      forwardMonacoFileChange(nextValue, onChange);
    },
    [onChange],
  );

  const loading = (
    <div className="flex h-full items-center justify-center">
      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
    </div>
  );

  if (monacoFailed) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
        <AlertCircle className="h-7 w-7 text-failure" />
        <p className="text-sm text-failure">Failed to load editor</p>
        <p className="max-w-md text-xs text-muted-foreground">
          The editor resources could not be loaded.
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            setMonacoFailed(false);
            setMonacoAttempt((attempt) => attempt + 1);
          }}
        >
          Retry
        </Button>
      </div>
    );
  }

  if (!monacoReady) return placeholder ?? loading;

  return (
    <>
      <Editor
        height="100%"
        language={language}
        value={value}
        theme="vs-dark"
        beforeMount={handleEditorWillMount}
        onMount={handleEditorMount}
        onChange={handleEditorChange}
        options={{
          lineNumbers: "on",
          minimap: { enabled: true },
          scrollBeyondLastLine: false,
          fontSize: terminalAppearance.fontSize,
          fontFamily: `"${terminalAppearance.fontFamily}", "Fira Code", monospace`,
          wordWrap: "on",
          automaticLayout: true,
          renderWhitespace: "selection",
          scrollbar: {
            verticalScrollbarSize: 10,
            horizontalScrollbarSize: 10,
          },
        }}
        loading={placeholder === undefined ? loading : null}
      />
      {placeholder !== undefined && !editorMounted && placeholder}
    </>
  );
}
