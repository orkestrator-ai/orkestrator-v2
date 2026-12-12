import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";

/** Also `BUNDLED_VERSION_META` in `src/lib/app-version.ts`, which a test compares. */
export const BUNDLED_VERSION_META = "orkestrator-version";

/**
 * Network-bytes ticket 3006 (finding R-2). The bundle's version used to live
 * in `startup-app`, the chunk nearly every other chunk imports. Rolldown
 * hashes a chunk's imports into its name, so a release that changed only the
 * version renamed 133 chunks whose bytes had not changed (2.8 MB brotli) and
 * every client downloaded them again.
 *
 * The version goes into `index.html` instead, as
 * `<meta name="orkestrator-version">`, which `src/lib/app-version.ts` reads in
 * a production build. The document is served `no-cache` and is fetched on
 * every launch anyway, so a version-only release now renames no script.
 * Dev servers get the tag too; Bun's test runner, which loads no
 * `index.html`, falls back to `package.json`.
 */
export function bundledVersionPlugin(options: { version?: string } = {}): Plugin {
  const version = options.version ?? packageVersion();
  if (!/^[A-Za-z0-9._+-]{1,64}$/.test(version)) {
    throw new Error(`Refusing to write an unexpected version into index.html: ${version}`);
  }
  return {
    name: "orkestrator-bundled-version",
    transformIndexHtml: () => [
      {
        tag: "meta",
        attrs: { name: BUNDLED_VERSION_META, content: version },
        injectTo: "head",
      },
    ],
  };
}

function packageVersion(): string {
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "package.json"), "utf8"));
  return typeof manifest.version === "string" ? manifest.version.trim() : "";
}
