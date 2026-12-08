import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Manifest } from "vite";
import { STARTUP_CHUNK_LIMIT, STARTUP_GROUPS } from "../../vite-plugin-startup-chunks";

const web = resolve(import.meta.dir, "../..");

async function viteBuild(
  root: string,
  outDir: string,
  options: { config?: string; env?: Record<string, string> } = {},
) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(web, "node_modules/vite/bin/vite.js"),
      "build",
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
      env: { ...process.env, NODE_ENV: "production", ...options.env },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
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
function startupKeys(manifest: Manifest): Set<string> {
  const closure = new Set<string>();
  const visit = (key: string) => {
    if (closure.has(key)) return;
    if (!manifest[key]) throw new Error(`Production manifest has no entry for ${key}`);
    closure.add(key);
    for (const imported of manifest[key].imports ?? []) visit(imported);
  };
  visit("index.html");
  visit("src/renderer-entry.tsx");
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
    const built = await viteBuild(web, grouped);
    expect(built.exit, built.output).toBe(0);
    const reference = await viteBuild(web, ungrouped, {
      env: { ORKESTRATOR_STARTUP_CHUNK_GROUPS: "off" },
    });
    expect(reference.exit, reference.output).toBe(0);

    const [manifest, defaultManifest] = await Promise.all([
      readManifest(grouped),
      readManifest(ungrouped),
    ]);
    const startup = startupKeys(manifest);
    expect(startup.size).toBeLessThanOrEqual(STARTUP_CHUNK_LIMIT);
    expect(startupKeys(defaultManifest).size).toBeGreaterThan(STARTUP_CHUNK_LIMIT * 4);
    const groupNames = [...startup].map((key) => manifest[key]?.name);
    for (const group of STARTUP_GROUPS) expect(groupNames).toContain(group);

    // Grouping moves only startup modules: every lazy boundary of the default
    // split is still a chunk of its own, and none loads at startup.
    expect(dynamicEntries(manifest)).toEqual(dynamicEntries(defaultManifest));
    expect(dynamicEntries(manifest).length).toBeGreaterThan(50);
    for (const key of dynamicEntries(manifest)) {
      if (key === "src/renderer-entry.tsx") continue;
      expect(startup.has(key)).toBe(false);
      expect(STARTUP_GROUPS.some((group) => manifest[key]?.name === group)).toBe(false);
    }
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 150_000);

test("a build whose startup group captures on-demand code fails and names the module", async () => {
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
        'import { app } from "./app";\napp();\nexport const open = () => import("./lazy");\n',
      ),
      writeFile(join(root, "src/app.ts"), 'export const app = () => console.log("app");\n'),
      writeFile(join(root, "src/lazy.ts"), 'export const lazy = () => console.log("lazy");\n'),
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
    // A hand rule that drifted: it admits a module only \`import()\` reaches.
    await writeFile(
      join(root, "drifted.config.mjs"),
      config('{ name: "startup-app", priority: 100, test: /lazy/ }'),
    );

    const sound = await viteBuild(root, join(root, "sound"), { config: "sound.config.mjs" });
    expect(sound.exit, sound.output).toBe(0);
    const manifest = await readManifest(join(root, "sound"));
    expect(manifest["src/lazy.ts"]?.isDynamicEntry).toBe(true);
    expect(manifest["src/lazy.ts"]?.name).toBe("lazy");

    const drifted = await viteBuild(root, join(root, "drifted"), { config: "drifted.config.mjs" });
    expect(drifted.exit).not.toBe(0);
    expect(drifted.output).toContain(
      "src/lazy.ts is in the startup-app chunk but is not in the startup closure",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
