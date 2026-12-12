import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { rendererPreloadPlugin } from "./vite-plugin-renderer-preload";
import { rendererSecurityPlugin } from "./vite-plugin-renderer-security";
import { startupChunksPlugin } from "./vite-plugin-startup-chunks";
import { lazyChunksPlugin } from "./vite-plugin-lazy-chunks";
import { bundledVersionPlugin } from "./vite-plugin-bundled-version";
import { reactCompilerExperimentPlugins } from "./react-compiler-experiment";

const profileOutDir = process.env.ORKESTRATOR_RENDERER_OUT_DIR;
// Every dev server started in this directory otherwise shares
// `node_modules/.vite`. When another server commits a different set of
// optimized dependencies there, this one answers 504 "Outdated Optimize Dep"
// for files it still names and never tells its page to reload (flake 10160).
// A test that owns its server gives it a private directory here.
const viteCacheDir = process.env.ORKESTRATOR_VITE_CACHE_DIR;
const host = process.env.VITE_DEV_HOST;
const configuredPort = Number.parseInt(process.env.VITE_DEV_PORT ?? "1420", 10);
const port =
  Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65535
    ? configuredPort
    : 1420;

// https://vite.dev/config/
export default defineConfig(async () => {
  const startupChunks = startupChunksPlugin();
  return {
    // Use relative asset paths so the packaged app can load assets over file://
    base: "./",

    plugins: [
      // Efficiency item 3002: empty unless ORKESTRATOR_REACT_COMPILER is set.
      ...(await reactCompilerExperimentPlugins()),
      react(),
      tailwindcss(),
      rendererSecurityPlugin(),
      // Network-bytes ticket 3006: the version lives in index.html, not a chunk.
      bundledVersionPlugin(),
      // UI-performance item 1003: preload the renderer entry's chunks.
      rendererPreloadPlugin(),
      // UI-performance item 3003: the startup closure as a few grouped chunks,
      // derived from the module graph and guarded against on-demand code.
      startupChunks,
      // Network-bytes ticket 2022: on-demand code in fewer, larger chunks.
      lazyChunksPlugin({ reference: () => startupChunks.api?.reference() }),
    ],

    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "./src"),
      },
    },

    ...(profileOutDir ? { build: { outDir: profileOutDir, emptyOutDir: true } } : {}),
    ...(viteCacheDir ? { cacheDir: viteCacheDir } : {}),

    clearScreen: false,
    server: {
      port,
      strictPort: true,
      // Launch attempts must not accept an unrelated server on a reserved port.
      headers: process.env.ORKESTRATOR_RENDERER_INSTANCE
        ? { "x-orkestrator-renderer-instance": process.env.ORKESTRATOR_RENDERER_INSTANCE }
        : undefined,
      host: host || "127.0.0.1",
      ws: host
        ? {
            protocol: "ws",
            host,
            port,
          }
        : undefined,
      watch: {
        ignored: ["**/apps/desktop/dist/**"],
      },
    },
    // `dev:test --production-renderer` serves the bundle on the renderer port;
    // host, strict port and headers fall back to `server`.
    preview: {
      port,
    },
    // Network-bytes ticket 2023: an ES worker keeps its `import()` calls, so
    // the transcript highlighter fetches the grammars a transcript uses
    // rather than all eighteen inlined into one file. Every worker here is
    // already constructed with `type: "module"` (Vite's `?worker` follows
    // this format), and worker scripts carry no policy of their own
    // (docs/architecture/renderer-security.md).
    worker: {
      format: "es" as const,
    },
  };
});
