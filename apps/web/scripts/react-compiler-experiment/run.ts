/**
 * Efficiency item 3002: measures the React Compiler experiment, off and on.
 *
 *   bun scripts/react-compiler-experiment/run.ts [captures|costs|all] [--repeat N]
 *
 * Run from `apps/web` after installing the experiment's packages (see
 * `react-compiler-experiment.ts`). Writes
 * `output/react-compiler-experiment/<timestamp>/report.json` at the
 * repository root and prints a summary. Nothing here touches a data directory,
 * a profile or a provider: the captures are the web suite's own fixtures and
 * the costs are Vite runs on loopback.
 *
 * - **captures**: the fixtures that report `[3002 capture]` lines, under the
 *   render probe, with the compiler off and then on.
 * - **costs**: dev-server cold start and hot update (a child process per mode,
 *   see `dev-costs.ts`), production build time, and the startup closure and
 *   native-tab chunk sizes of each build.
 */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import {
  REACT_COMPILER_EVENTS_ENV,
  REACT_COMPILER_EXPERIMENT_ENV,
  REACT_COMPILER_ONLY_ENV,
  REACT_COMPILER_TARGETS,
  type CompilerEventRecord,
} from "../../react-compiler-experiment";

const WEB_ROOT = path.resolve(import.meta.dirname, "../..");
const REPOSITORY_ROOT = path.resolve(WEB_ROOT, "../..");
const PROBE = "./scripts/react-compiler-experiment/render-probe-preload.ts";
const COMPILER = "./scripts/react-compiler-experiment/compiler-preload.ts";
const CAPTURE_FILES = [
  "src/components/native-agent/AgentNativeTab.row-identity.test.tsx",
  "src/components/native-agent/AgentNativeTab.render-count.test.tsx",
  "src/components/sidebar/HierarchicalSidebar.render-count.test.tsx",
];
const MODES = ["off", "on"] as const;
type Mode = (typeof MODES)[number];

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { repeat: { type: "string", default: "3" } },
});
const what = positionals[0] ?? "all";
const repeat = Number(values.repeat);
if (
  positionals.length > 1 ||
  !["all", "captures", "costs"].includes(what) ||
  !/^\d+$/.test(values.repeat) ||
  !Number.isSafeInteger(repeat) ||
  repeat < 1
) {
  throw new Error("Usage: run.ts [all|captures|costs] [--repeat <positive integer>]");
}
const outputRoot = path.join(REPOSITORY_ROOT, "output/react-compiler-experiment");
mkdirSync(outputRoot, { recursive: true });
const outDir = mkdtempSync(
  path.join(outputRoot, new Date().toISOString().replaceAll(/[:.]/g, "-") + "-"),
);
const runId = path.basename(outDir);

function modeEnv(mode: Mode, step?: "captures" | "build-diagnostics"): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [REACT_COMPILER_EXPERIMENT_ENV]: mode === "on" ? "annotation" : "off",
    [REACT_COMPILER_ONLY_ENV]: "",
    [REACT_COMPILER_EVENTS_ENV]:
      mode === "on" && step ? path.join(outDir, `compiler-events-${step}.jsonl`) : "",
  };
  if (step === "captures") {
    env.NODE_ENV = "test";
    env.REACT_RENDER_CAPTURE = "1";
  }
  return env;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

async function run(
  command: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  const started = performance.now();
  const child = Bun.spawn(command, { cwd: WEB_ROOT, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr, ms: performance.now() - started };
}

async function captures() {
  const result: Record<Mode, Record<string, unknown>[]> = { off: [], on: [] };
  for (const mode of MODES) {
    const preloads = ["--preload", PROBE, ...(mode === "on" ? ["--preload", COMPILER] : [])];
    const ran = await run(
      ["bun", "test", "--parallel=2", ...preloads, ...CAPTURE_FILES],
      modeEnv(mode, "captures"),
    );
    if (ran.code !== 0) {
      writeFileSync(path.join(outDir, `captures-${mode}.log`), ran.stdout + ran.stderr);
      throw new Error(`capture run (${mode}) failed; see captures-${mode}.log`);
    }
    for (const line of (ran.stdout + ran.stderr).split("\n")) {
      const at = line.indexOf("[3002 capture] ");
      if (at >= 0) result[mode].push(JSON.parse(line.slice(at + "[3002 capture] ".length)));
    }
  }
  return result;
}

interface BuildFigures {
  ms: number;
  closure: string;
  nativeTabChunkBytes: number;
  nativeTabChunkGzip: number;
  totalJsBytes: number;
  compilerRuntimeImports: number;
  evalLike: number;
}

function buildFigures(dir: string, ms: number): BuildFigures {
  const manifest = JSON.parse(
    readFileSync(path.join(dir, ".vite/manifest.json"), "utf8"),
  ) as Record<string, { file: string }>;
  const closure = Bun.spawnSync(["bun", "scripts/startup-closure.ts", dir, "0"], { cwd: WEB_ROOT });
  const closureSummary = closure.stdout.toString().trim();
  if (closure.exitCode !== 0 || !closureSummary) {
    throw new Error(
      `Could not measure the startup closure for ${dir} (exit ${closure.exitCode}): ${closure.stderr.toString().trim() || "no summary"}`,
    );
  }
  // The native tab's lazy chunk and the shared chunk it imports hold the
  // three target modules.
  const tabFiles = new Set(
    Object.entries(manifest)
      .filter(
        ([key]) =>
          key === "src/components/native-agent/index.ts" || key.startsWith("_native-agent-"),
      )
      .map(([, entry]) => entry.file),
  );
  if (tabFiles.size === 0) throw new Error(`no native tab chunk in ${dir}`);
  let nativeTabChunkBytes = 0;
  let nativeTabChunkGzip = 0;
  for (const file of tabFiles) {
    const chunk = readFileSync(path.join(dir, file));
    nativeTabChunkBytes += chunk.byteLength;
    nativeTabChunkGzip += gzipSync(chunk).byteLength;
  }
  let totalJsBytes = 0;
  let compilerRuntimeImports = 0;
  let evalLike = 0;
  for (const chunk of new Set(Object.values(manifest).map((entry) => entry.file))) {
    if (!chunk.endsWith(".js")) continue;
    const text = readFileSync(path.join(dir, chunk), "utf8");
    totalJsBytes += Buffer.byteLength(text);
    compilerRuntimeImports +=
      text.match(/compiler-runtime|react\.memo_cache_sentinel/g)?.length ?? 0;
    evalLike += text.match(/\beval\(|new Function\(/g)?.length ?? 0;
  }
  return {
    ms,
    closure: closureSummary,
    nativeTabChunkBytes,
    nativeTabChunkGzip,
    totalJsBytes,
    compilerRuntimeImports,
    evalLike,
  };
}

interface DevFigures {
  listenMs: number;
  coldTargetTransformMs: number;
  updates: { kind: "hmr" | "full-reload"; ms: number }[];
}

function viteBuild(dist: string, env: NodeJS.ProcessEnv) {
  return run(
    [
      "bunx",
      "vite",
      "build",
      "--bypass-lock",
      "--manifest",
      "--emptyOutDir",
      "--outDir",
      dist,
      "--logLevel",
      "warn",
    ],
    { ...env, NODE_ENV: "production" },
  );
}

async function verifyCompilerActivity() {
  // Run after the timed comparison so diagnostic I/O and its caches don't
  // enter either mode's samples.
  const build = await viteBuild(
    path.join(outDir, "dist-diagnostics"),
    modeEnv("on", "build-diagnostics"),
  );
  if (build.code !== 0) throw new Error(`compiler diagnostic build failed:\n${build.stderr}`);
  const events = readFileSync(path.join(outDir, "compiler-events-build-diagnostics.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as CompilerEventRecord);
  for (const target of Object.keys(REACT_COMPILER_TARGETS)) {
    if (
      !events.some(
        (event) =>
          event.filename === path.join(WEB_ROOT, target) &&
          (event.kind === "CompileSuccess" || event.kind === "CompileError"),
      )
    ) {
      throw new Error(`No compile or bailout event for ${target}`);
    }
  }
}

async function costs() {
  const result: Record<Mode, { dev: DevFigures[]; builds: BuildFigures[] }> = {
    off: { dev: [], builds: [] },
    on: { dev: [], builds: [] },
  };
  for (let round = 0; round < repeat; round++) {
    // Alternate the order so neither mode always runs on a warmer disk cache.
    for (const mode of round % 2 ? [...MODES].reverse() : MODES) {
      const dev = await run(
        ["bun", "scripts/react-compiler-experiment/dev-costs.ts"],
        modeEnv(mode),
      );
      if (dev.code !== 0) throw new Error(`dev-costs (${mode}) failed:\n${dev.stderr}`);
      result[mode].dev.push(JSON.parse(dev.stdout.trim().split("\n").at(-1)!));

      const dist = path.join(outDir, `dist-${mode}-${round}`);
      const build = await viteBuild(dist, modeEnv(mode));
      if (build.code !== 0) throw new Error(`vite build (${mode}) failed:\n${build.stderr}`);
      result[mode].builds.push(buildFigures(dist, build.ms));
    }
  }
  await verifyCompilerActivity();
  const summary = Object.fromEntries(
    MODES.map((mode) => {
      const { dev } = result[mode];
      const updates = dev.flatMap((entry) => entry.updates);
      const hmr = updates.filter(({ kind }) => kind === "hmr");
      const reloads = updates.filter(({ kind }) => kind === "full-reload");
      return [
        mode,
        {
          devListenMs: median(dev.map((entry) => entry.listenMs)),
          devColdTargetTransformMs: median(dev.map((entry) => entry.coldTargetTransformMs)),
          hotUpdateMs: median(hmr.map(({ ms }) => ms)),
          hotUpdateSamples: hmr.length,
          targetReloadMs: median(reloads.map(({ ms }) => ms)),
          targetReloadSamples: reloads.length,
          buildMs: median(result[mode].builds.map((entry) => entry.ms)),
          closure: result[mode].builds[0]!.closure,
          nativeTabChunkBytes: result[mode].builds[0]!.nativeTabChunkBytes,
          nativeTabChunkGzip: result[mode].builds[0]!.nativeTabChunkGzip,
          totalJsBytes: result[mode].builds[0]!.totalJsBytes,
          compilerRuntimeImports: result[mode].builds[0]!.compilerRuntimeImports,
          evalLike: result[mode].builds[0]!.evalLike,
        },
      ];
    }),
  );
  return { repeat, summary, detail: result };
}

const report: Record<string, unknown> = { runId, host: process.platform };
if (what === "captures" || what === "all") report.captures = await captures();
if (what === "costs" || what === "all") report.costs = await costs();
writeFileSync(path.join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(
  `${JSON.stringify(report.costs ? (report.costs as { summary: unknown }).summary : {}, null, 2)}\n`,
);
process.stdout.write(
  `report: ${path.relative(REPOSITORY_ROOT, path.join(outDir, "report.json"))}\n`,
);
