import { useEffect, useMemo, useRef, useState } from "react";
import type { Monaco } from "@monaco-editor/react";
import { Loader2 } from "lucide-react";
import { useConfigStore } from "@/stores";
import { DEFAULT_TERMINAL_APPEARANCE } from "@/constants/terminal";
import { loadConfiguredMonaco } from "@/lib/monaco-loader";
import { configureMonacoFileEditor } from "./MonacoFileEditor";
import {
  openTextComparison,
  type OpenTextComparison,
  type TextComparisonView,
} from "./open-text-comparison";

interface TextComparisonEditorProps {
  /** Left side, always read-only. */
  original: string;
  /** Right side. */
  modified: string;
  /** Left out, Monaco picks the language from the file name in `path`. */
  language?: string;
  /** The compared file. Another path opens a new comparison. */
  path?: string;
  readOnly: boolean;
  /** Runs once per opened view, which drops its own listeners when it closes. */
  onOpen?: (view: TextComparisonView, monaco: Monaco) => void;
}

/** Two texts side by side in Monaco, opened and closed by `openTextComparison`. */
export function TextComparisonEditor({
  original,
  modified,
  language,
  path,
  readOnly,
  onOpen,
}: TextComparisonEditorProps) {
  const { fontSize, fontFamily } =
    useConfigStore((state) => state.config.global.terminalAppearance) ||
    DEFAULT_TERMINAL_APPEARANCE;
  const [monaco, setMonaco] = useState<Monaco | null>(null);
  const [monacoFailed, setMonacoFailed] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const comparisonRef = useRef<OpenTextComparison | null>(null);
  const options = useMemo(
    () => ({
      originalEditable: false,
      readOnly,
      domReadOnly: readOnly,
      renderSideBySide: true,
      ignoreTrimWhitespace: false,
      useInlineViewWhenSpaceIsLimited: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      fontSize,
      fontFamily: `"${fontFamily}", "Fira Code", monospace`,
      wordWrap: "on" as const,
      automaticLayout: true,
    }),
    [fontFamily, fontSize, readOnly],
  );
  const latestRef = useRef({ original, modified, language, options, onOpen });

  useEffect(() => {
    latestRef.current = { original, modified, language, options, onOpen };
  });

  useEffect(() => {
    let cancelled = false;
    void loadConfiguredMonaco().then(
      (loaded) => {
        if (!cancelled) setMonaco(loaded);
      },
      () => {
        if (!cancelled) setMonacoFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // Before the effects below, which bring an open comparison up to date.
  useEffect(() => {
    const container = containerRef.current;
    if (!monaco || !container) return;
    configureMonacoFileEditor(monaco);
    const comparison = openTextComparison(monaco, container, { ...latestRef.current, path });
    monaco.editor.setTheme("vs-dark");
    comparisonRef.current = comparison;
    latestRef.current.onOpen?.(comparison.view, monaco);
    return () => {
      comparisonRef.current = null;
      comparison.close();
    };
  }, [monaco, path]);

  useEffect(() => {
    if (language !== undefined) comparisonRef.current?.setLanguage(language);
  }, [language]);
  useEffect(() => comparisonRef.current?.setOriginal(original), [original]);
  useEffect(() => comparisonRef.current?.setModified(modified), [modified]);
  useEffect(() => comparisonRef.current?.view.updateOptions(options), [options]);

  if (monacoFailed) {
    return <p className="p-4 text-sm text-failure">The comparison view could not be loaded.</p>;
  }
  return (
    <div className="relative h-full">
      <div ref={containerRef} className="h-full w-full" />
      {!monaco && (
        <div className="absolute inset-0 flex items-center justify-center">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      )}
    </div>
  );
}
