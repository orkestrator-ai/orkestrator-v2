import type { HtmlTagDescriptor, IndexHtmlTransformContext, Plugin } from "vite";

/** The module `renderer-bootstrap.ts` imports once the startup checks pass. */
export const RENDERER_ENTRY_MODULE = "src/renderer-entry.tsx";

/** The parts of a bundle entry this plugin reads (a Rolldown output chunk or asset). */
type BundleEntry =
  | {
      type: "chunk";
      fileName: string;
      facadeModuleId: string | null;
      imports: readonly string[];
    }
  | { type: "asset"; fileName: string };

/**
 * The renderer entry's chunk and every chunk it imports statically, entry
 * first. Dynamic imports are left out: they load on demand, after the first
 * render. Throws when the bundle has no renderer entry chunk, so a rename
 * cannot silently drop the preload.
 */
export function rendererPreloadFiles(
  bundle: Readonly<Record<string, BundleEntry>>,
  entryModule: string = RENDERER_ENTRY_MODULE,
): string[] {
  const suffix = `/${entryModule}`;
  const chunks = new Map<string, Extract<BundleEntry, { type: "chunk" }>>();
  let entry: Extract<BundleEntry, { type: "chunk" }> | undefined;
  for (const item of Object.values(bundle)) {
    if (item.type !== "chunk") continue;
    chunks.set(item.fileName, item);
    if (item.facadeModuleId?.replaceAll("\\", "/").endsWith(suffix)) entry = item;
  }
  if (!entry) throw new Error(`The build has no chunk for ${entryModule} to preload`);
  const closure: string[] = [];
  const seen = new Set<string>();
  const visit = (fileName: string) => {
    if (seen.has(fileName)) return;
    seen.add(fileName);
    closure.push(fileName);
    for (const imported of chunks.get(fileName)?.imports ?? []) visit(imported);
  };
  visit(entry.fileName);
  return closure;
}

/**
 * The `modulepreload` links for the renderer entry's closure that the document
 * does not already reference (Vite links the startup entry's own imports).
 */
export function rendererPreloadTags(
  html: string,
  bundle: Readonly<Record<string, BundleEntry>>,
  base: string,
): HtmlTagDescriptor[] {
  return rendererPreloadFiles(bundle)
    .filter((fileName) => !html.includes(`${base}${fileName}"`))
    .map((fileName) => ({
      tag: "link",
      // `crossorigin` as on Vite's own module script and preloads, so the
      // later `import()` reuses the preloaded module rather than fetching again.
      attrs: { rel: "modulepreload", crossorigin: true, href: `${base}${fileName}` },
      injectTo: "head",
    }));
}

/**
 * UI-performance item 1003 (LA-5). `index.html` runs `main.tsx`, which imports
 * the renderer entry only after the desktop startup checks answer, two IPC
 * round trips later. A `modulepreload` link fetches and compiles a module
 * without evaluating it, so these links let the browser load the renderer's
 * chunks during those round trips while `main.tsx` stays independent of `App`
 * and its stores until the preload is ready. They are links, not scripts, so
 * the document still has no inline script. Production builds only: the dev
 * server serves modules one by one.
 */
export function rendererPreloadPlugin(): Plugin {
  let base = "./";
  return {
    name: "orkestrator-renderer-preload",
    apply: "build",
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml: {
      order: "post",
      handler(html: string, context: IndexHtmlTransformContext) {
        if (!context.bundle) return html;
        return {
          html,
          tags: rendererPreloadTags(
            html,
            context.bundle as unknown as Record<string, BundleEntry>,
            base,
          ),
        };
      },
    },
  };
}
