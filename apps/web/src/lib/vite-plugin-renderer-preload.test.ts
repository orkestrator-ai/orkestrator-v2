import { describe, expect, test } from "bun:test";
import {
  rendererPreloadFiles,
  rendererPreloadPlugin,
  rendererPreloadTags,
} from "../../vite-plugin-renderer-preload";

const chunk = (fileName: string, imports: string[], ...moduleIds: string[]) => ({
  type: "chunk" as const,
  fileName,
  moduleIds,
  imports,
});

/** A bundle shaped like the real one: `main` imports a shared chunk the renderer entry also uses. */
const bundle = {
  "assets/index-a.js": chunk("assets/index-a.js", ["assets/logger-b.js"], "/w/apps/web/index.html"),
  "assets/logger-b.js": chunk("assets/logger-b.js", []),
  "assets/renderer-entry-c.js": chunk(
    "assets/renderer-entry-c.js",
    ["assets/react-d.js", "assets/logger-b.js", "assets/app-e.js"],
    // A chunk group may hold the entry among other modules.
    "/w/apps/web/src/App.tsx",
    "/w/apps/web/src/renderer-entry.tsx",
  ),
  "assets/react-d.js": chunk("assets/react-d.js", []),
  "assets/app-e.js": chunk("assets/app-e.js", ["assets/react-d.js", "assets/stores-f.js"]),
  "assets/stores-f.js": chunk("assets/stores-f.js", []),
  // Loaded on demand from App: not part of the closure.
  "assets/settings-g.js": chunk("assets/settings-g.js", ["assets/react-d.js"]),
  "assets/workspace-shell-h.js": chunk(
    "assets/workspace-shell-h.js",
    ["assets/react-d.js", "assets/dnd-i.js"],
    "/w/apps/web/src/components/layout/workspace-shell.ts",
  ),
  "assets/dnd-i.js": chunk("assets/dnd-i.js", []),
  "assets/index.css": { type: "asset" as const, fileName: "assets/index.css" },
};

const builtHtml = `<!doctype html>
<html><head>
  <script type="module" crossorigin src="./assets/index-a.js"></script>
  <link rel="modulepreload" crossorigin href="./assets/logger-b.js">
</head><body><div id="root"></div></body></html>`;

describe("renderer entry preload", () => {
  test("lists the renderer entry and its static imports, entry first, without on-demand chunks", () => {
    expect(rendererPreloadFiles(bundle)).toEqual([
      "assets/renderer-entry-c.js",
      "assets/react-d.js",
      "assets/logger-b.js",
      "assets/app-e.js",
      "assets/stores-f.js",
    ]);
  });

  test("a build without the renderer entry fails rather than shipping no preload", () => {
    const { "assets/renderer-entry-c.js": _entry, ...withoutEntry } = bundle;
    expect(() => rendererPreloadFiles(withoutEntry)).toThrow("renderer-entry.tsx");
  });

  test("adds modulepreload links (never scripts) for what the document does not already load", () => {
    const tags = rendererPreloadTags(builtHtml, bundle, "./");
    expect(tags.map((tag) => tag.attrs?.href)).toEqual([
      "./assets/renderer-entry-c.js",
      "./assets/react-d.js",
      "./assets/app-e.js",
      "./assets/stores-f.js",
      "./assets/workspace-shell-h.js",
      "./assets/dnd-i.js",
    ]);
    for (const tag of tags) {
      expect(tag.tag).toBe("link");
      expect(tag.attrs).toMatchObject({ rel: "modulepreload", crossorigin: true });
      expect(tag.injectTo).toBe("head");
      expect(tag.children).toBeUndefined();
    }
  });

  test("only a wide window preloads the workspace code", () => {
    const tags = rendererPreloadTags(builtHtml, bundle, "./");
    const media = Object.fromEntries(tags.map((tag) => [tag.attrs?.href, tag.attrs?.media]));
    expect(media["./assets/app-e.js"]).toBeUndefined();
    expect(media["./assets/workspace-shell-h.js"]).toBe("not all and (max-width: 767px)");
    expect(media["./assets/dnd-i.js"]).toBe("not all and (max-width: 767px)");
  });

  test("uses the configured base and runs only in production builds, after Vite's own tags", () => {
    expect(rendererPreloadTags("", bundle, "/")[0]?.attrs?.href).toBe(
      "/assets/renderer-entry-c.js",
    );
    const plugin = rendererPreloadPlugin();
    expect(plugin.apply).toBe("build");
    const hook = plugin.transformIndexHtml;
    if (!hook || typeof hook === "function" || !("handler" in hook)) {
      throw new Error("Expected an ordered transformIndexHtml hook");
    }
    expect(hook.order).toBe("post");
    // The dev server has no bundle: the document is left as it is.
    expect(hook.handler.call({} as never, builtHtml, { path: "/index.html" } as never)).toBe(
      builtHtml,
    );
  });
});
