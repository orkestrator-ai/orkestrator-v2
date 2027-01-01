import type { DiffOnMount, Monaco } from "@monaco-editor/react";

export type TextComparisonView = Parameters<DiffOnMount>[0];
type TextComparisonOptions = NonNullable<Parameters<Monaco["editor"]["createDiffEditor"]>[1]>;

export interface OpenTextComparison {
  view: TextComparisonView;
  /** Replaces a side's text when it differs from what the side already shows. */
  setOriginal(text: string): void;
  setModified(text: string): void;
  setLanguage(language: string): void;
  close(): void;
}

interface TextComparisonContent {
  original: string;
  modified: string;
  /** Left out, Monaco picks the language from the file name in `path`. */
  language?: string;
  path?: string;
  options: TextComparisonOptions;
}

let opened = 0;

/**
 * Opens a Monaco diff editor in `container`, and owns everything it opens.
 *
 * Monaco expects a comparison to be closed from the outside in: the view, then
 * its view model, then the texts. `DiffEditor` of `@monaco-editor/react` frees
 * the texts first, which Monaco reports as "TextModel got disposed before
 * DiffEditorWidget model got reset". It also passes the texts to `setModel`,
 * and Monaco never disposes the view model it then makes itself: a comparison
 * still running in the worker is not cancelled and fails with "no diff result
 * available" once its texts are gone. So the view model is made here, and
 * disposed here.
 */
export function openTextComparison(
  monaco: Monaco,
  container: HTMLElement,
  { original, modified, language, path, options }: TextComparisonContent,
): OpenTextComparison {
  const view = monaco.editor.createDiffEditor(container, options);
  // Each text has an address of its own, so two comparisons of files with the
  // same name never share (and free) each other's. It ends in the file's path,
  // from which Monaco picks the language when none is given.
  opened += 1;
  const address = (side: string) =>
    path === undefined
      ? undefined
      : monaco.Uri.from({
          scheme: "text-comparison",
          authority: String(opened),
          path: `/${side}/${path}`,
        });
  const originalText = monaco.editor.createModel(original, language, address("original"));
  const modifiedText = monaco.editor.createModel(modified, language, address("modified"));
  const comparison = view.createViewModel({ original: originalText, modified: modifiedText });
  view.setModel(comparison);

  return {
    view,
    setOriginal(text) {
      if (text !== originalText.getValue()) originalText.setValue(text);
    },
    setModified(text) {
      if (text === modifiedText.getValue()) return;
      const editor = view.getModifiedEditor();
      if (editor.getOption(monaco.editor.EditorOption.readOnly)) {
        modifiedText.setValue(text);
        return;
      }
      // An edit, not `setValue`, which would drop the user's undo history.
      editor.executeEdits("", [
        { range: modifiedText.getFullModelRange(), text, forceMoveMarkers: true },
      ]);
      editor.pushUndoStop();
    },
    setLanguage(next) {
      monaco.editor.setModelLanguage(originalText, next);
      monaco.editor.setModelLanguage(modifiedText, next);
    },
    close() {
      view.dispose();
      comparison.dispose();
      originalText.dispose();
      modifiedText.dispose();
    },
  };
}
