import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Manifest } from "vite";
import {
  STARTUP_CHUNK_GROUPS_ENV,
  STARTUP_CHUNK_LIMIT,
  STARTUP_GROUPS,
} from "../../vite-plugin-startup-chunks";
import { RENDERER_ENTRY_MODULE, WORKSPACE_SHELL_MODULE } from "../../vite-plugin-renderer-preload";
import {
  DOMAIN_CONTRACT,
  MONACO_LANGUAGE_MODE,
  MONACO_LANGUAGES,
} from "../../vite-plugin-lazy-chunks";
import { rendererEntryKey } from "../../scripts/build-size-report";

const web = resolve(import.meta.dir, "../..");

/**
 * How long one production build may take. It needs about 20 s of CPU time, and
 * nothing can be awaited in its place; on a starved host it took over a minute
 * (flake 10615).
 */
const RENDERER_BUILD_MS = 180_000;

async function viteBuild(
  root: string,
  outDir: string,
  options: { config?: string; grouping?: "on" | "off"; timeout?: number } = {},
) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(web, "node_modules/vite/bin/vite.js"),
      "build",
      "--bypass-lock",
      ...(options.config ? ["--config", options.config] : []),
      "--outDir",
      outDir,
      "--emptyOutDir",
      "--manifest",
      "--logLevel",
      "error",
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: "production",
        [STARTUP_CHUNK_GROUPS_ENV]: options.grouping ?? "on",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: options.timeout ?? 60_000,
    },
  );
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exit, output: [stdout, stderr].join("\n") };
}

async function readManifest(outDir: string): Promise<Manifest> {
  return JSON.parse(await readFile(join(outDir, ".vite/manifest.json"), "utf8")) as Manifest;
}

/** Manifest keys a launch loads: the HTML entry, the renderer entry and their static imports. */
async function startupKeys(manifest: Manifest, outDir: string): Promise<Set<string>> {
  const closure = new Set<string>();
  const visit = (key: string) => {
    if (closure.has(key)) return;
    if (!manifest[key]) throw new Error(`Production manifest has no entry for ${key}`);
    closure.add(key);
    for (const imported of manifest[key].imports ?? []) visit(imported);
  };
  const html = await readFile(join(outDir, "index.html"), "utf8");
  for (const [, src] of html.matchAll(/<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/g)) {
    const file = src?.replace(/^\.?\//, "");
    const entry = Object.keys(manifest).find((key) => manifest[key]?.file === file);
    if (!entry) throw new Error(`Production manifest has no entry for ${src}`);
    visit(entry);
  }
  visit(rendererEntryKey(manifest));
  return closure;
}

const dynamicEntries = (manifest: Manifest) =>
  Object.keys(manifest)
    .filter((key) => manifest[key]?.isDynamicEntry)
    .sort();

test("the production build ships the startup closure as a few groups and keeps every on-demand chunk", async () => {
  const out = await mkdtemp(join(tmpdir(), "ork-startup-chunks-"));
  try {
    const grouped = join(out, "grouped");
    const ungrouped = join(out, "default");
    const built = await viteBuild(web, grouped, { timeout: RENDERER_BUILD_MS });
    expect(built.exit, built.output).toBe(0);
    const reference = await viteBuild(web, ungrouped, {
      grouping: "off",
      timeout: RENDERER_BUILD_MS,
    });
    expect(reference.exit, reference.output).toBe(0);

    const [manifest, defaultManifest] = await Promise.all([
      readManifest(grouped),
      readManifest(ungrouped),
    ]);
    const startup = await startupKeys(manifest, grouped);
    expect(startup.size).toBeLessThanOrEqual(STARTUP_CHUNK_LIMIT);
    expect((await startupKeys(defaultManifest, ungrouped)).size).toBeGreaterThan(
      STARTUP_CHUNK_LIMIT * 4,
    );
    const groupNames = [...startup].map((key) => manifest[key]?.name);
    for (const group of STARTUP_GROUPS) expect(groupNames).toContain(group);

    // Grouping moves only startup modules: every lazy boundary of the default
    // split is still a chunk of its own, and none loads at startup. The
    // exceptions are the renderer entry, which ships in `startup-app`, and what
    // the lazy groups (`vite-plugin-lazy-chunks.ts`) merge: Monaco's tokenizer
    // grammars and its language features (`monaco-language-features`), the
    // workspace shell with everything it loads, and the small domain contracts.
    const grammars = dynamicEntries(defaultManifest).filter((key) => MONACO_LANGUAGES.test(key));
    expect(grammars.length).toBeGreaterThan(50);
    const languageModes = dynamicEntries(defaultManifest).filter((key) =>
      MONACO_LANGUAGE_MODE.test(key),
    );
    expect(languageModes.map((key) => key.split("/").at(-1)).sort()).toEqual([
      "cssMode.js",
      "htmlMode.js",
      "jsonMode.js",
      "tsMode.js",
    ]);
    const mergedContracts = dynamicEntries(defaultManifest).filter(
      (key) => DOMAIN_CONTRACT.test(`/${key}`) && !manifest[key],
    );
    expect(mergedContracts).toContain("../../packages/protocol/src/contract/domains/mcp/index.ts");
    expect(dynamicEntries(manifest)).toEqual(
      dynamicEntries(defaultManifest).filter(
        (key) =>
          !MONACO_LANGUAGES.test(key) &&
          !languageModes.includes(key) &&
          !mergedContracts.includes(key) &&
          key !== RENDERER_ENTRY_MODULE &&
          key !== WORKSPACE_SHELL_MODULE,
      ),
    );
    expect(Object.values(manifest).filter(({ name }) => name === "workspace-shell")).toHaveLength(
      1,
    );
    for (const group of ["monaco-languages", "monaco-language-features"]) {
      expect(Object.values(manifest).some((chunk) => chunk.name === group)).toBe(true);
    }
    const contracts = Object.keys(manifest).filter(
      (key) => manifest[key]?.name === "domain-contracts",
    );
    expect(contracts).toHaveLength(1);
    expect(startup.has(contracts[0]!)).toBe(false);
    expect(dynamicEntries(manifest).length).toBeGreaterThan(50);
    for (const key of dynamicEntries(manifest)) {
      expect(startup.has(key)).toBe(false);
      expect(STARTUP_GROUPS.some((group) => manifest[key]?.name === group)).toBe(false);
    }
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 400_000);

test("an unused startup barrel export stays lazy, and a grouping rule that forces it in fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "ork-startup-chunks-fixture-"));
  try {
    await mkdir(join(root, "src"));
    await Promise.all([
      writeFile(
        join(root, "index.html"),
        '<!doctype html><html><body><script type="module" src="/src/main.ts"></script></body></html>',
      ),
      writeFile(join(root, "src/main.ts"), 'void import("./renderer-entry.tsx");\n'),
      writeFile(
        join(root, "src/renderer-entry.tsx"),
        'import { app } from "./barrel";\napp();\nexport const open = () => import("./lazy");\n',
      ),
      writeFile(join(root, "src/app.ts"), 'export const app = () => console.log("app");\n'),
      writeFile(
        join(root, "src/barrel.ts"),
        'export { app } from "./app";\nexport { helper } from "./feature-helper";\n',
      ),
      writeFile(
        join(root, "src/feature-helper.ts"),
        'export const helper = () => "feature-helper-marker";\n',
      ),
      writeFile(
        join(root, "src/lazy.ts"),
        'import { helper } from "./feature-helper";\nexport const lazy = () => console.log(helper());\n',
      ),
    ]);
    const plugin = JSON.stringify(join(web, "vite-plugin-startup-chunks.ts"));
    const config = (extraGroups: string) =>
      `import { startupChunksPlugin } from ${plugin};
export default {
  plugins: [startupChunksPlugin()],
  build: { rolldownOptions: { output: { codeSplitting: { groups: [${extraGroups}] } } } },
};
`;
    await writeFile(join(root, "sound.config.mjs"), config(""));
    for (const grouping of ["off", "on"] as const) {
      const out = join(root, grouping);
      const sound = await viteBuild(root, out, { config: "sound.config.mjs", grouping });
      expect(sound.exit, sound.output).toBe(0);
      const manifest = await readManifest(out);
      expect(manifest["src/lazy.ts"]?.isDynamicEntry).toBe(true);
      const lazy = await readFile(join(out, manifest["src/lazy.ts"]!.file), "utf8");
      expect(lazy).toContain("feature-helper-marker");
      for (const key of await startupKeys(manifest, out)) {
        const source = await readFile(join(out, manifest[key]!.file), "utf8");
        expect(source).not.toContain("feature-helper-marker");
      }
    }

    // Both a lazy entry and its tree-shaken helper must be rejected if a
    // higher-priority rule overrides the mechanically derived membership.
    for (const module of ["lazy", "feature-helper"]) {
      const file = `${module}.config.mjs`;
      await writeFile(
        join(root, file),
        config(
          `{ name: "startup-app", priority: 100, test: (id) => id.endsWith("/src/${module}.ts") }`,
        ),
      );
      const drifted = await viteBuild(root, join(root, `drifted-${module}`), { config: file });
      expect(drifted.exit).not.toBe(0);
      expect(drifted.output).toContain(
        `src/${module}.ts is in the startup-app chunk but is not in the startup closure`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
