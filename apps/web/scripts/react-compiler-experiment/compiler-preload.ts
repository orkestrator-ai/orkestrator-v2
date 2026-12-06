/**
 * Efficiency item 3002: applies the React Compiler experiment to web tests.
 *
 * `bun test` does not run Vite plugins, so the opt-in Vite plugin in
 * `react-compiler-experiment.ts` cannot reach the web suite. This preload
 * registers a Bun loader for the same three target files and runs the same
 * Babel plugins over them (the `"use memo"` directive, then React Compiler 1.0
 * in annotation mode). Every other module loads as usual.
 *
 *   ORKESTRATOR_REACT_COMPILER=annotation \
 *     bun test --preload ./scripts/react-compiler-experiment/compiler-preload.ts src
 *
 * It refuses to load without the opt-in, so a stray preload cannot change a
 * normal run.
 */
import { plugin } from "bun";
import {
  compilerEventSink,
  importExperimentPackage,
  REACT_COMPILER_EXPERIMENT_ENV,
  REACT_COMPILER_TARGET_FILTER,
  reactCompilerDepsDir,
  reactCompilerExperimentMode,
  reactCompilerOptions,
  useMemoDirectivePlugin,
} from "../../react-compiler-experiment";
import path from "node:path";

if (!reactCompilerExperimentMode()) {
  throw new Error(`compiler-preload needs ${REACT_COMPILER_EXPERIMENT_ENV}=annotation`);
}

const dir = reactCompilerDepsDir();
const babel = await importExperimentPackage<{
  transformAsync(
    code: string,
    options: Record<string, unknown>,
  ): Promise<{ code?: string | null } | null>;
}>(dir, "@babel/core");
const compilerPlugin = path.join(dir, "node_modules/babel-plugin-react-compiler");
const options = reactCompilerOptions(compilerEventSink());

plugin({
  name: "orkestrator-react-compiler-experiment",
  setup(build) {
    build.onLoad({ filter: REACT_COMPILER_TARGET_FILTER }, async ({ path: file }) => {
      const source = await Bun.file(file).text();
      const result = await babel.transformAsync(source, {
        filename: file,
        babelrc: false,
        configFile: false,
        // A source map, not `retainLines`, so a failing test's stack points at
        // the source: `retainLines` moves regenerated JSX onto other lines,
        // and a JSX text that then ends in a line break loses its trailing
        // space ("Completed in 45s" rendered as "Completed in45s").
        sourceMaps: "inline",
        parserOpts: { plugins: ["typescript", "jsx"] },
        plugins: [useMemoDirectivePlugin, [compilerPlugin, options]],
      });
      if (!result?.code) throw new Error(`React Compiler experiment produced no code for ${file}`);
      return { contents: result.code, loader: "tsx" };
    });
  },
});
