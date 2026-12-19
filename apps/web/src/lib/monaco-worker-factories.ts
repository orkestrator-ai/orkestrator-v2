// Monaco loads all five factories together. Share one lazy chunk for their
// wrappers while Vite still emits each worker script as a separate asset.
export { default as EditorWorker } from "monaco-editor/editor/editor.worker?worker";
export { default as JsonWorker } from "monaco-editor/language/json/json.worker?worker";
export { default as CssWorker } from "monaco-editor/language/css/css.worker?worker";
export { default as HtmlWorker } from "monaco-editor/language/html/html.worker?worker";
export { default as TypeScriptWorker } from "monaco-editor/language/typescript/ts.worker?worker";
