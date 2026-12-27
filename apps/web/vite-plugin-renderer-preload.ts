import type { HtmlTagDescriptor, IndexHtmlTransformContext, Plugin } from "vite";
import { MOBILE_SHELL_MEDIA_QUERY } from "./src/lib/mobile-shell";

/** The module `renderer-bootstrap.ts` imports once the connection is reachable. */
export const RENDERER_ENTRY_MODULE = "src/renderer-entry.tsx";
/** The module a wide window's first render also waits for (`LazyWorkspaceShell.ts`). */
export const WORKSPACE_SHELL_MODULE = "src/components/layout/workspace-shell.ts";

const WIDE_LAYOUT_MEDIA = `not all and ${MOBILE_SHELL_MEDIA_QUERY}`;

/** The parts of a bundle entry this plugin reads (a Rolldown output chunk or asset). */
type BundleEntry =
  | {
      type: "chunk";
      fileName: string;
      moduleIds: readonly string[];
      imports: readonly string[];
    }
  | { type: "asset"; fileName: string };

/**
 * The chunk holding the renderer entry and every chunk it imports statically,
 * that chunk first. A chunk group may hold the entry with other modules, so it
 * is found by what it contains. Dynamic imports are left out: they load on demand, after the first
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
    if (item.moduleIds.some((id) => id.replaceAll("\\", "/").endsWith(suffix))) entry = item;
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
 * does not already reference (Vite links the startup entry's own imports), then
 * those for the workspace shell. The latter carry the wide layout's media
 * query, so a phone does not download code its first screen does not show.
 */
export function rendererPreloadTags(
  html: string,
  bundle: Readonly<Record<string, BundleEntry>>,
  base: string,
): HtmlTagDescriptor[] {
  const renderer = rendererPreloadFiles(bundle);
  const link = (fileName: string, media?: string): HtmlTagDescriptor => ({
    tag: "link",
    // `crossorigin` as on Vite's own module script and preloads, so the
    // later `import()` reuses the preloaded module rather than fetching again.
    attrs: {
      rel: "modulepreload",
      crossorigin: true,
      href: `${base}${fileName}`,
      ...(media ? { media } : {}),
    },
    injectTo: "head",
  });
  const isMissing = (fileName: string) => !html.includes(`${base}${fileName}"`);
  return [
    ...renderer.filter(isMissing).map((fileName) => link(fileName)),
    ...rendererPreloadFiles(bundle, WORKSPACE_SHELL_MODULE)
      .filter((fileName) => !renderer.includes(fileName) && isMissing(fileName))
      .map((fileName) => link(fileName, WIDE_LAYOUT_MEDIA)),
  ];
}

/**
 * UI-performance item 1003 (LA-5). `index.html` runs `main.tsx`, which imports
 * the renderer entry once the desktop connection list answers. A
 * `modulepreload` link fetches and compiles a module without evaluating it,
 * so the browser can start fetching the renderer's chunks while the list
 * is still pending and `main.tsx` stays independent of `App`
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
