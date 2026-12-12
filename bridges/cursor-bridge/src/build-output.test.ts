/**
 * The build has to keep `@cursor/sdk` external.
 *
 * The SDK's ESM build code-splits into numbered chunks it loads with dynamic
 * `import()` at runtime. Bundling it inlines the static graph but cannot follow
 * those, so a bundled bridge starts, serves routes, mints a login URL — and
 * then dies with "Cannot find module './401.js'" the moment a lazy path runs.
 * That is a long way past anything a unit test touches, which is why this
 * checks the build's shape directly.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const packageRoot = path.resolve(import.meta.dir, "..");
const distEntry = path.join(packageRoot, "dist", "index.js");
const vendored = path.join(packageRoot, "dist", "node_modules");

describe("the build script", () => {
  test("keeps @cursor/sdk external", async () => {
    const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts.build).toContain("--external @cursor/sdk");
    // Vendoring is what makes "external" resolvable from `dist/index.js`;
    // dropping it turns the same bug into a start-up failure instead. It is
    // its own script and Turbo task (efficiency item 2007), which every Turbo
    // build runs first, so a source-only edit does not re-copy the closure.
    expect(manifest.scripts.vendor).toBe("bun scripts/vendor.ts");
    const turbo = JSON.parse(await readFile(path.join(packageRoot, "turbo.json"), "utf8")) as {
      tasks: Record<string, { dependsOn?: string[]; outputs?: string[] }>;
    };
    expect(turbo.tasks.build?.dependsOn).toContain("vendor");
    expect(turbo.tasks.vendor?.outputs).toEqual(["dist/node_modules/**"]);
  });
});

/**
 * Only meaningful once the bridge has been built, so a clean checkout skips it
 * rather than failing on an absence that is not a defect.
 *
 * Be aware of what that costs: there is no CI job that runs this suite, so on
 * a machine that has never built this package these assertions do not run at
 * all and the block above is the whole check. Run `mise run build:cursor-bridge`
 * before trusting a green result here, and treat the packaging guard in
 * `tests/unit/bridge-packaging.test.ts` — which is unconditional — as the one
 * that holds the shape of this package in place.
 */
describe.if(existsSync(distEntry))("the built bundle", () => {
  test("imports the SDK rather than inlining it", async () => {
    const bundle = await readFile(distEntry, "utf8");
    expect(bundle).toContain("@cursor/sdk");
    // An inlined SDK is orders of magnitude larger than this bridge's own code
    // and is the shape that carries the chunk-loading bug. Keep modest headroom
    // for bridge growth and dependency-generated protocol strings: the bridge
    // reached 1.5 MiB on 2026-11-06, while the SDK's own build is over 20 MB.
    const { size } = await stat(distEntry);
    expect(size).toBeLessThan(2 * 1024 * 1024);
  });

  test("vendors the SDK and the closure its flat build imports", async () => {
    expect(existsSync(path.join(vendored, "@cursor", "sdk"))).toBe(true);
    // The flat build the `bun` condition selects imports these by bare
    // specifier, so an absent one fails at the first transport call. Since
    // 1.5.3 the SDK inlines `@bufbuild/protobuf` and `@connectrpc/connect`;
    // `zod` is a peer dependency, so it is only here because the vendor walk
    // follows required peers too.
    expect(existsSync(path.join(vendored, "zod"))).toBe(true);
    // Every package the flat build imports statically, read from the bundle
    // itself so a new one fails here rather than in a live session. Workspace
    // `node_modules` would mask a missing one at runtime on a dev host.
    const bundled = path.join(vendored, "@cursor", "sdk", "dist", "bundled", "index.js");
    const source = await readFile(bundled, "utf8");
    const packages = new Set<string>();
    // Only a specifier shaped like a package name: 1.5.7's minified code has a
    // string ending in "from" right before another literal (`"read from",d)`).
    const specifiers = /\bfrom"((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:\/[\w.-]+)*)"/g;
    for (const [, specifier] of source.matchAll(specifiers)) {
      if (!specifier || isBuiltin(specifier) || specifier.startsWith("bun:")) continue;
      const segments = specifier.split("/");
      packages.add(segments.slice(0, specifier.startsWith("@") ? 2 : 1).join("/"));
    }
    expect(packages.size).toBeGreaterThan(0);
    for (const name of packages) {
      expect({ name, vendored: existsSync(path.join(vendored, name)) }).toEqual({
        name,
        vendored: true,
      });
    }
  });

  test("the vendored Bun export exposes the diagnostic seam", async () => {
    const bundled = path.join(vendored, "@cursor", "sdk", "dist", "bundled", "index.js");
    expect(existsSync(bundled)).toBe(true);
    const module = (await import(pathToFileURL(bundled).href)) as {
      __orkestratorDiagnosticsV1?: unknown;
    };
    expect(typeof module.__orkestratorDiagnosticsV1).toBe("function");
  });

  test("stages a platform package beside the SDK for its native helpers", async () => {
    // Located by walking up from `dist/index.js` looking for
    // `node_modules/@cursor/sdk-<platform>/`, so it has to live under dist.
    const scope = path.join(vendored, "@cursor");
    const entries = await import("node:fs/promises").then((fs) => fs.readdir(scope));
    expect(entries.some((entry) => entry.startsWith("sdk-"))).toBe(true);
  });
});
