import { lazyWithPreload } from "@/components/lazy-with-preload";

export const LazyMonacoFileEditor = lazyWithPreload(
  async () => (await import("./MonacoFileEditor")).MonacoFileEditor,
);

/**
 * What a text tab fetches as it mounts, in the same tick as its file read
 * (plan item 2003, LZ-3): the editor component's chunk and Monaco itself.
 * Each used to start only once the stage before it had finished. Replaced in
 * tests to observe the calls.
 */
export const textEditorPreloads = {
  editor: (): Promise<unknown> => LazyMonacoFileEditor.preload(),
  monaco: (): Promise<unknown> =>
    import("@/lib/monaco-loader").then((loader) => loader.ensureMonacoConfigured()),
};
