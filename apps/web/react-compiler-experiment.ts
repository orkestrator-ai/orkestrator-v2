/**
 * Efficiency item 3002 (U-3): an opt-in React Compiler experiment.
 *
 * Off by default. The default build, dev server and test suites never load
 * anything from here except the check that the opt-in is unset, and the
 * committed lockfile gains no dependency. Setting
 * `ORKESTRATOR_REACT_COMPILER=annotation` runs React Compiler 1.0 through
 * `@rolldown/plugin-babel` in annotation mode on the three transcript
 * components the plan names, the way `@vitejs/plugin-react` 6.3 documents its
 * Babel route (its `reactCompilerPreset`, which needs the compiler resolvable
 * from the plugin's own directory, so this file builds the equivalent plugin
 * list itself).
 *
 * The packages are not in the workspace: install them into a scratch directory
 * (git-ignored `output/`) and point `ORKESTRATOR_REACT_COMPILER_DEPS` at it,
 * or use the default path below:
 *
 *   mkdir -p output/react-compiler-experiment/deps && cd $_ &&
 *   echo '{"private":true}' > package.json &&
 *   bun add babel-plugin-react-compiler@1.0.0 @babel/core@7.29.17 @rolldown/plugin-babel@0.3.1
 *
 * Babel 7, not the Babel 8 the desktop package already uses: under
 * `@babel/core` 8.1.3 the compiler 1.0.0 rejects every component whose props
 * destructure with a default ("Expected object property value to be an LVal,
 * got: AssignmentPattern"), so nothing compiles.
 *
 * Annotation mode compiles only functions whose body starts with `"use memo"`.
 * The shipped sources carry no directive, so the experiment adds it at
 * transform time to the named functions (`useMemoDirectivePlugin`). Landing
 * the compiler would put the directive in the source instead.
 *
 * Figures and the decision: plans/efficiency/3002-react-compiler-decision.md.
 */
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Plugin } from "vite";

export const REACT_COMPILER_EXPERIMENT_ENV = "ORKESTRATOR_REACT_COMPILER";
export const REACT_COMPILER_DEPS_ENV = "ORKESTRATOR_REACT_COMPILER_DEPS";
/** Optional comma-separated subset of the target function names, to bisect a difference. */
export const REACT_COMPILER_ONLY_ENV = "ORKESTRATOR_REACT_COMPILER_ONLY";
/** When set, compiler events are appended to this file as JSON lines. */
export const REACT_COMPILER_EVENTS_ENV = "ORKESTRATOR_REACT_COMPILER_EVENTS";

const REPOSITORY_ROOT = path.resolve(import.meta.dirname, "../..");
const DEFAULT_DEPS_DIR = path.join(REPOSITORY_ROOT, "output/react-compiler-experiment/deps");

/** The transcript components the plan names, by file and function. */
export const REACT_COMPILER_TARGETS: Readonly<Record<string, readonly string[]>> = {
  "src/components/native-agent/AgentNativeTab.controller.tsx": ["SharedNativeAgentController"],
  "src/components/chat/NativeChatShell.tsx": ["NativeChatShell"],
  "src/components/chat/NativeComposeBar.tsx": ["NativeComposeBar"],
};

const WEB_ROOT = path.resolve(import.meta.dirname);

/** The target function names for a module id, or undefined when it is not a target. */
export function reactCompilerTargetFunctions(id: string): readonly string[] | undefined {
  const file = id.split("?")[0]!.replaceAll("\\", "/");
  for (const [relative, names] of Object.entries(REACT_COMPILER_TARGETS)) {
    if (file === path.join(WEB_ROOT, relative).replaceAll("\\", "/")) return names;
  }
  return undefined;
}

/** Matches exactly the target files, for Babel's `include` and Bun's `onLoad` filter. */
export const REACT_COMPILER_TARGET_FILTER = new RegExp(
  `(?:${Object.keys(REACT_COMPILER_TARGETS)
    .map((relative) => relative.replace(/^src\//, "/src/").replaceAll(/[.]/g, "\\."))
    .join("|")})$`,
);

export function reactCompilerExperimentMode(
  env: Record<string, string | undefined> = process.env,
): "annotation" | undefined {
  const value = env[REACT_COMPILER_EXPERIMENT_ENV];
  if (value === undefined || value === "" || value === "off" || value === "0") return undefined;
  if (value === "annotation") return "annotation";
  throw new Error(
    `${REACT_COMPILER_EXPERIMENT_ENV}=${value} is not supported; use "annotation" or leave it unset`,
  );
}

export function reactCompilerDepsDir(env: Record<string, string | undefined> = process.env) {
  const dir = path.resolve(env[REACT_COMPILER_DEPS_ENV] ?? DEFAULT_DEPS_DIR);
  if (!existsSync(path.join(dir, "node_modules/babel-plugin-react-compiler"))) {
    throw new Error(
      `${REACT_COMPILER_EXPERIMENT_ENV} is set but babel-plugin-react-compiler is not installed ` +
        `under ${dir}; see apps/web/react-compiler-experiment.ts for the install command`,
    );
  }
  return dir;
}

/** Imports a package installed in the scratch directory, never from the workspace. */
export async function importExperimentPackage<T>(dir: string, name: string): Promise<T> {
  const manifest = path.join(dir, "node_modules", name, "package.json");
  const require = (await import("node:module")).createRequire(manifest);
  return (await import(pathToFileURL(require.resolve(name)).href)) as T;
}

/** The subset of Babel's plugin API this file uses. */
interface BabelApi {
  types: {
    directive(value: unknown): unknown;
    directiveLiteral(value: string): unknown;
  };
}
interface FunctionNode {
  type: string;
  id?: { name: string } | null;
  body: { type: string; directives?: { value: { value: string } }[] };
}
interface ProgramPath {
  node: { body: { type: string; declaration?: FunctionNode | null }[] };
}
interface BabelFile {
  opts: { filename?: string | null };
}

/**
 * Puts `"use memo"` at the start of each named target function, before the
 * compiler's own `Program` visitor runs (plugins listed earlier visit first).
 */
export function useMemoDirectivePlugin({ types: t }: BabelApi) {
  return {
    name: "orkestrator-react-compiler-experiment-directives",
    visitor: {
      Program(programPath: ProgramPath, state: { file: BabelFile }) {
        const names = reactCompilerTargetFunctions(state.file.opts.filename ?? "");
        if (!names) return;
        const selection = process.env[REACT_COMPILER_ONLY_ENV]?.trim();
        const only = selection ? selection.split(",").map((name) => name.trim()) : undefined;
        const missing = new Set(names);
        for (const statement of programPath.node.body) {
          const fn =
            statement.type === "FunctionDeclaration"
              ? (statement as unknown as FunctionNode)
              : statement.type === "ExportNamedDeclaration" &&
                  statement.declaration?.type === "FunctionDeclaration"
                ? statement.declaration
                : undefined;
          if (!fn?.id || !missing.has(fn.id.name) || fn.body.type !== "BlockStatement") continue;
          missing.delete(fn.id.name);
          if (only && !only.includes(fn.id.name)) continue;
          const directives = (fn.body.directives ??= []);
          if (!directives.some((directive) => directive.value.value === "use memo")) {
            directives.unshift(
              t.directive(t.directiveLiteral("use memo")) as { value: { value: string } },
            );
          }
        }
        if (missing.size > 0) {
          throw new Error(
            `React Compiler experiment: ${[...missing].join(", ")} not found as a top-level ` +
              `function in ${state.file.opts.filename}; update REACT_COMPILER_TARGETS`,
          );
        }
      },
    },
  };
}

export interface CompilerEventRecord {
  filename: string | null;
  kind: string;
  fnName?: string | null;
  /** First line of the function the event is about. */
  fnLine?: number;
  /** Line of the construct a bail-out names. */
  line?: number;
  detail?: string;
  memoSlots?: number;
  memoBlocks?: number;
}

interface SourceLocation {
  start?: { line?: number };
}

function lineOf(loc: unknown): number | undefined {
  return (loc as SourceLocation | null | undefined)?.start?.line;
}

/** Compiler options for annotation mode, with optional diagnostics. */
export function reactCompilerOptions(onEvent?: (event: CompilerEventRecord) => void) {
  return {
    compilationMode: "annotation",
    target: "19",
    // The default: a function the compiler cannot handle is left as written.
    panicThreshold: "none",
    logger: onEvent && {
      logEvent(filename: string | null, event: Record<string, unknown>) {
        const kind = String(event.kind);
        if (kind === "Timing") return;
        const detail = event.detail as
          { reason?: string; loc?: unknown; primaryLocation?: () => unknown } | undefined;
        onEvent({
          filename,
          kind,
          fnName: (event.fnName as string | null | undefined) ?? null,
          fnLine: lineOf(event.fnLoc),
          line: lineOf(detail?.primaryLocation?.() ?? detail?.loc ?? event.loc),
          detail:
            detail !== undefined
              ? String(detail.reason ?? detail)
              : event.reason !== undefined
                ? String(event.reason)
                : undefined,
          memoSlots: event.memoSlots as number | undefined,
          memoBlocks: event.memoBlocks as number | undefined,
        });
      },
    },
  };
}

/** Appends compiler events to the file `ORKESTRATOR_REACT_COMPILER_EVENTS` names, if any. */
export function compilerEventSink(
  env: Record<string, string | undefined> = process.env,
): ((event: CompilerEventRecord) => void) | undefined {
  const file = env[REACT_COMPILER_EVENTS_ENV];
  if (file) return (event) => appendFileSync(file, `${JSON.stringify(event)}\n`);
}

/**
 * The Vite plugins the experiment adds: none unless the opt-in is set.
 * `@rolldown/plugin-babel` is `enforce: "pre"`, so the compiler sees the
 * TypeScript source before Vite's own JSX transform and Fast Refresh.
 */
export async function reactCompilerExperimentPlugins(
  env: Record<string, string | undefined> = process.env,
): Promise<Plugin[]> {
  if (!reactCompilerExperimentMode(env)) return [];
  const dir = reactCompilerDepsDir(env);
  const { default: babel } = await importExperimentPackage<{
    default: (options: Record<string, unknown>) => Promise<Plugin>;
  }>(dir, "@rolldown/plugin-babel");
  const compilerPlugin = path.join(dir, "node_modules/babel-plugin-react-compiler");
  return [
    {
      // What plugin-react's `reactCompilerPreset` adds: compiled modules import
      // the runtime, and pre-bundling it up front avoids a re-optimise and a
      // full reload the first time one loads in the dev server.
      name: "orkestrator-react-compiler-experiment-runtime",
      config: () => ({ optimizeDeps: { include: ["react/compiler-runtime"] } }),
    },
    await babel({
      include: REACT_COMPILER_TARGET_FILTER,
      plugins: [
        useMemoDirectivePlugin,
        [compilerPlugin, reactCompilerOptions(compilerEventSink(env))],
      ],
    }),
  ];
}
