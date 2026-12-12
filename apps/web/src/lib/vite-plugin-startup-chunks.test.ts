import { describe, expect, test } from "bun:test";
import {
  STARTUP_GROUPS,
  inspectStartupBundle,
  startupChunkGroupsEnabled,
  startupChunksPlugin,
  startupClosures,
  startupGroupOf,
  type StartupBundleChunk,
  type StartupModuleInfo,
} from "../../vite-plugin-startup-chunks";

const W = "/w/apps/web";
const NM = "/w/node_modules";

/**
 * A graph shaped like the real one: `index.html` runs `main.tsx`, which
 * imports the renderer entry with `import()`; App imports a feature with
 * `import()` too.
 */
const graph: Record<string, StartupModuleInfo> = {
  [`${W}/index.html`]: { isEntry: true, importedIds: [`${W}/src/main.tsx`] },
  [`${W}/src/main.tsx`]: {
    isEntry: false,
    importedIds: [`${W}/src/lib/logger.ts`, "\0vite/preload-helper.js"],
  },
  // Tool-generated, imported by both closures.
  ["\0vite/preload-helper.js"]: { isEntry: false, importedIds: [] },
  [`${W}/src/lib/logger.ts`]: { isEntry: false, importedIds: [`${NM}/effect/Schema.js`] },
  [`${NM}/effect/Schema.js`]: { isEntry: false, importedIds: [] },
  [`${W}/src/renderer-entry.tsx`]: {
    isEntry: false,
    importedIds: [`${W}/src/App.tsx`, `${NM}/react/index.js`],
  },
  [`${W}/src/App.tsx`]: {
    isEntry: false,
    importedIds: [
      `${W}/src/lib/logger.ts`,
      `${W}/src/stores/ui.ts`,
      `${NM}/react/index.js`,
      "\0vite/preload-helper.js",
    ],
  },
  [`${W}/src/stores/ui.ts`]: { isEntry: false, importedIds: [] },
  [`${NM}/react/index.js`]: { isEntry: false, importedIds: [] },
  // Reached only through `import()`.
  [`${W}/src/features/Graph.tsx`]: { isEntry: false, importedIds: [`${NM}/xyflow/index.js`] },
  [`${NM}/xyflow/index.js`]: { isEntry: false, importedIds: [] },
};
const closures = startupClosures(Object.keys(graph), (id) => graph[id] ?? null);

const chunk = (
  fileName: string,
  moduleIds: string[],
  extra: Partial<StartupBundleChunk> = {},
): StartupBundleChunk => ({
  type: "chunk",
  fileName,
  name: fileName.replace(/^assets\//, "").replace(/-[a-z]\.js$/, ""),
  isEntry: false,
  facadeModuleId: null,
  imports: [],
  moduleIds,
  code: "x".repeat(10),
  ...extra,
});

/** The bundle the groups should produce for {@link graph}. */
const soundBundle = (): Record<string, StartupBundleChunk> => {
  const chunks = [
    chunk("assets/index-a.js", [`${W}/index.html`, `${W}/src/main.tsx`], {
      isEntry: true,
      facadeModuleId: `${W}/index.html`,
      imports: ["assets/startup-shared-b.js"],
    }),
    chunk("assets/startup-shared-b.js", [`${W}/src/lib/logger.ts`], {
      imports: ["assets/startup-shared-vendor-h.js"],
    }),
    chunk("assets/startup-shared-vendor-h.js", [
      `${NM}/effect/Schema.js`,
      "\0vite/preload-helper.js",
    ]),
    chunk("assets/renderer-entry-c.js", [`${W}/src/renderer-entry.tsx`], {
      facadeModuleId: `${W}/src/renderer-entry.tsx`,
      imports: [
        "assets/startup-shared-b.js",
        "assets/startup-vendor-d.js",
        "assets/startup-app-e.js",
      ],
    }),
    chunk("assets/startup-vendor-d.js", [`${NM}/react/index.js`], {
      imports: ["assets/startup-shared-vendor-h.js"],
    }),
    chunk("assets/startup-app-e.js", [`${W}/src/App.tsx`, `${W}/src/stores/ui.ts`], {
      imports: ["assets/startup-shared-b.js", "assets/startup-vendor-d.js"],
    }),
    chunk("assets/Graph-f.js", [`${W}/src/features/Graph.tsx`, `${NM}/xyflow/index.js`], {
      facadeModuleId: `${W}/src/features/Graph.tsx`,
      imports: ["assets/startup-vendor-d.js"],
    }),
  ];
  return Object.fromEntries(chunks.map((item) => [item.fileName, item]));
};

describe("startup chunk groups (plan item 3003)", () => {
  test("derives both closures from static imports only", () => {
    expect([...closures.boot].sort()).toEqual(
      [
        `${W}/index.html`,
        `${W}/src/main.tsx`,
        `${W}/src/lib/logger.ts`,
        `${NM}/effect/Schema.js`,
        "\0vite/preload-helper.js",
      ].sort(),
    );
    expect(closures.renderer.has(`${W}/src/App.tsx`)).toBe(true);
    expect(closures.renderer.has(`${W}/src/features/Graph.tsx`)).toBe(false);
    expect(closures.renderer.has(`${NM}/xyflow/index.js`)).toBe(false);
    // The HTML entry's module script is entry code, not a shared module.
    expect([...closures.entries].sort()).toEqual([
      `${W}/index.html`,
      `${W}/src/main.tsx`,
      `${W}/src/renderer-entry.tsx`,
    ]);
  });

  test("keeps the HTML entry's script out of the groups when the reference retains it", () => {
    // The default split keeps shared modules in the HTML entry's chunk and the
    // renderer imports that chunk, so the reference's renderer closure holds
    // `main.tsx` too. Grouping it would empty the entry chunk and start the
    // document from `startup-shared` instead.
    const reference = {
      ...closures,
      renderer: new Set([...closures.renderer, `${W}/index.html`, `${W}/src/main.tsx`]),
    };
    expect(startupGroupOf(`${W}/src/main.tsx`, reference)).toBeNull();
    expect(startupGroupOf(`${W}/index.html`, reference)).toBeNull();
    expect(startupGroupOf(`${W}/src/lib/logger.ts`, reference)).toBe("startup-shared");
  });

  test("assigns each startup module one group and leaves the rest to default chunking", () => {
    const group = (id: string) => startupGroupOf(id, closures);
    expect(group(`${W}/src/lib/logger.ts`)).toBe("startup-shared");
    // Third-party and tool-generated shared modules never share a chunk with
    // first-party code (network-bytes ticket 3006).
    expect(group(`${NM}/effect/Schema.js`)).toBe("startup-shared-vendor");
    expect(group("\0vite/preload-helper.js")).toBe("startup-shared-vendor");
    expect(group(`${NM}/react/index.js`)).toBe("startup-vendor");
    expect(group(`${W}/src/App.tsx`)).toBe("startup-app");
    // Boot-only modules stay with the HTML entry, entries keep their chunks.
    expect(group(`${W}/src/main.tsx`)).toBeNull();
    expect(group(`${W}/index.html`)).toBeNull();
    expect(group(`${W}/src/renderer-entry.tsx`)).toBeNull();
    // On demand.
    expect(group(`${W}/src/features/Graph.tsx`)).toBeNull();
    expect(group(`${NM}/xyflow/index.js`)).toBeNull();
    expect(group("\0rolldown/runtime.js")).toBeNull();
  });

  test("a graph without the renderer entry fails rather than shipping no groups", () => {
    const { [`${W}/src/renderer-entry.tsx`]: _entry, ...withoutEntry } = graph;
    expect(() =>
      startupClosures(Object.keys(withoutEntry), (id) => withoutEntry[id] ?? null),
    ).toThrow("renderer-entry.tsx");
  });

  test("a sound bundle passes and reports the startup files and bytes", () => {
    const report = inspectStartupBundle(soundBundle(), closures, { root: W });
    expect(report.violations).toEqual([]);
    expect(report.files).toEqual([
      "assets/index-a.js",
      "assets/startup-shared-b.js",
      "assets/startup-shared-vendor-h.js",
      "assets/renderer-entry-c.js",
      "assets/startup-vendor-d.js",
      "assets/startup-app-e.js",
    ]);
    expect(report.bytes).toBe(60);
    expect(report.groups).toEqual({
      "startup-shared-vendor": ["assets/startup-shared-vendor-h.js"],
      "startup-shared": ["assets/startup-shared-b.js"],
      "startup-vendor": ["assets/startup-vendor-d.js"],
      "startup-app": ["assets/startup-app-e.js"],
    });
  });

  test("names an on-demand module that lands in a startup group", () => {
    const bundle = soundBundle();
    bundle["assets/startup-app-e.js"]!.moduleIds = [
      `${W}/src/App.tsx`,
      `${W}/src/stores/ui.ts`,
      `${W}/src/features/Graph.tsx`,
    ];
    const { violations } = inspectStartupBundle(bundle, closures, { root: W });
    expect(violations).toContain(
      "src/features/Graph.tsx is in the startup-app chunk but is not in the startup closure",
    );
    expect(violations).toContain(
      "src/features/Graph.tsx loads at startup in assets/startup-app-e.js but is only imported on demand",
    );
  });

  test("names a renderer module that lands in the chunk the boot entry loads", () => {
    const bundle = soundBundle();
    const shared = bundle["assets/startup-shared-b.js"]!;
    shared.moduleIds = [...shared.moduleIds, `${W}/src/stores/ui.ts`];
    expect(inspectStartupBundle(bundle, closures, { root: W }).violations).toEqual([
      "src/stores/ui.ts is in the startup-shared chunk but belongs to startup-app",
    ]);
  });

  test("names an on-demand module in any chunk a launch loads, grouped or not", () => {
    const bundle = soundBundle();
    bundle["assets/startup-app-e.js"]!.imports = ["assets/Graph-f.js"];
    for (const grouped of [true, false]) {
      expect(inspectStartupBundle(bundle, closures, { root: W, grouped }).violations).toEqual([
        "src/features/Graph.tsx loads at startup in assets/Graph-f.js but is only imported on demand",
        "/w/node_modules/xyflow/index.js loads at startup in assets/Graph-f.js but is only imported on demand",
      ]);
    }
  });

  test("holds the closure to its chunk limit and byte budget when grouped", () => {
    const options = { root: W, chunkLimit: 5, byteBudget: 59 };
    expect(inspectStartupBundle(soundBundle(), closures, options).violations).toEqual([
      "the startup closure is 6 chunks, over its limit of 5: assets/index-a.js, assets/startup-shared-b.js, assets/startup-shared-vendor-h.js, assets/renderer-entry-c.js, assets/startup-vendor-d.js, assets/startup-app-e.js",
      "the startup closure is 60 bytes, over its budget of 59",
    ]);
    // The default split (measurement only) is over both by design.
    expect(
      inspectStartupBundle(soundBundle(), closures, { ...options, grouped: false }).violations,
    ).toEqual([]);
  });

  test("a group split into several chunks is reported", () => {
    const bundle = soundBundle();
    bundle["assets/startup-app-g.js"] = chunk("assets/startup-app-g.js", [], {
      name: "startup-app",
    });
    expect(inspectStartupBundle(bundle, closures, { root: W }).violations).toEqual([
      "startup-app shipped as 2 chunks",
    ]);
  });

  test("the plugin declares one group per name without recursive capture", () => {
    const outputOptions = startupChunksPlugin({ enabled: true }).outputOptions as (
      options: object,
    ) => {
      codeSplitting: {
        groups: {
          name: string;
          priority: number;
          includeDependenciesRecursively: boolean;
          test: (id: string) => boolean;
        }[];
      };
    };
    const groups = outputOptions({}).codeSplitting.groups;
    expect(groups.map(({ name, priority }) => [name, priority])).toEqual([
      ["startup-shared-vendor", 40],
      ["startup-shared", 30],
      ["startup-vendor", 20],
      ["startup-app", 10],
    ]);
    expect(groups.map(({ name }) => name)).toEqual([...STARTUP_GROUPS]);
    for (const group of groups) {
      expect(group.includeDependenciesRecursively).toBe(false);
      expect(group.test(`${W}/src/App.tsx`)).toBe(false);
    }
    const disabled = startupChunksPlugin({ enabled: false }).outputOptions as (
      options: object,
    ) => unknown;
    expect(disabled({})).toBeUndefined();
  });

  test("groups by default and only `off` turns them off", () => {
    expect(startupChunkGroupsEnabled({})).toBe(true);
    expect(startupChunkGroupsEnabled({ ORKESTRATOR_STARTUP_CHUNK_GROUPS: "1" })).toBe(true);
    expect(startupChunkGroupsEnabled({ ORKESTRATOR_STARTUP_CHUNK_GROUPS: " OFF " })).toBe(false);
  });
});
