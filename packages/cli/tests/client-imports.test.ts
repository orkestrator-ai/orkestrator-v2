import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// Plan item 2003 (D-12): the client bundle (`dist/client.js`) is loaded by
// every CLI invocation before it decides anything, and as one bundle all of
// its modules evaluate then. It needs none of the protocol's Effect schemas,
// so a static path from the client to `effect` costs every command its
// evaluation. This walks the client's static imports from source, as the
// bundler does, and names the chain that reaches the package.

const packageRoot = path.resolve(import.meta.dir, "..");
const repositoryRoot = path.resolve(packageRoot, "../..");
const protocolRoot = path.join(repositoryRoot, "packages/protocol");
const PROTOCOL_PACKAGE = "@orkestrator/protocol/";
const protocolExports = (
  JSON.parse(readFileSync(path.join(protocolRoot, "package.json"), "utf8")) as {
    exports: Record<string, string>;
  }
).exports;
const SOURCE_EXTENSIONS = [".ts", ".tsx"];
const transpiler = new Bun.Transpiler({ loader: "ts" });

function existingSource(base: string): string | null {
  const candidates = [
    base,
    ...SOURCE_EXTENSIONS.map((extension) => base + extension),
    ...SOURCE_EXTENSIONS.map((extension) => path.join(base, "index" + extension)),
    ...(base.endsWith(".js")
      ? SOURCE_EXTENSIONS.map((extension) => base.slice(0, -3) + extension)
      : []),
  ];
  return candidates.find((file) => existsSync(file) && statSync(file).isFile()) ?? null;
}

function resolveSource(specifier: string, importer: string): string | null {
  if (specifier.startsWith(PROTOCOL_PACKAGE)) {
    const target = protocolExports[`./${specifier.slice(PROTOCOL_PACKAGE.length)}`];
    return target ? existingSource(path.join(protocolRoot, target)) : null;
  }
  return specifier.startsWith(".")
    ? existingSource(path.resolve(path.dirname(importer), specifier))
    : null;
}

function packageName(specifier: string): string {
  const segments = specifier.split("/");
  return specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0]!;
}

/** The static import chain from `entry` to `pkg`, or `null` when it is unreachable. */
function chainToPackage(entry: string, pkg: string): string | null {
  const importedBy = new Map<string, string | null>([[entry, null]]);
  const queue = [entry];
  for (const file of queue) {
    if (!SOURCE_EXTENSIONS.some((extension) => file.endsWith(extension))) continue;
    for (const { path: specifier, kind } of transpiler.scan(readFileSync(file, "utf8")).imports) {
      if (kind !== "import-statement") continue;
      const target = resolveSource(specifier, file);
      if (target) {
        if (!importedBy.has(target)) {
          importedBy.set(target, file);
          queue.push(target);
        }
        continue;
      }
      if (specifier.startsWith(".") || packageName(specifier) !== pkg) continue;
      const chain = [pkg];
      for (let current: string | null | undefined = file; current;) {
        chain.unshift(path.relative(repositoryRoot, current));
        current = importedBy.get(current);
      }
      return chain.join(" -> ");
    }
  }
  return null;
}

describe("CLI client imports", () => {
  test("the client never statically reaches effect", () => {
    expect(chainToPackage(path.join(packageRoot, "src/client.ts"), "effect")).toBeNull();
  });

  test("the build command reaches no effect either", () => {
    expect(
      chainToPackage(path.join(packageRoot, "src/client/commands/build.ts"), "effect"),
    ).toBeNull();
  });

  test("the walk finds effect where it is imported", () => {
    // Proves the walk resolves protocol subpaths: this module re-exports Effect schemas.
    expect(chainToPackage(path.join(protocolRoot, "src/build-pipeline.ts"), "effect")).toContain(
      "packages/protocol/src/auto-pipeline.ts -> effect",
    );
  });

  test("the built client bundles no effect module", () => {
    const bundle = path.join(packageRoot, "dist/client.js");
    // `bun run test` builds first; a source-only run checks the graph above.
    if (!existsSync(bundle)) return;
    expect(readFileSync(bundle, "utf8")).not.toMatch(/node_modules\/effect\//);
  });
});
