import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  REACT_COMPILER_DEPS_ENV,
  REACT_COMPILER_EXPERIMENT_ENV,
  REACT_COMPILER_ONLY_ENV,
  REACT_COMPILER_TARGET_FILTER,
  REACT_COMPILER_TARGETS,
  reactCompilerExperimentPlugins,
  reactCompilerTargetFunctions,
  useMemoDirectivePlugin,
} from "../../react-compiler-experiment";

const webRoot = path.resolve(import.meta.dir, "../..");
const composeFile = path.join(webRoot, "src/components/chat/NativeComposeBar.tsx");
let previousSelection: string | undefined;

beforeEach(() => {
  previousSelection = process.env[REACT_COMPILER_ONLY_ENV];
  delete process.env[REACT_COMPILER_ONLY_ENV];
});

afterEach(() => {
  if (previousSelection === undefined) delete process.env[REACT_COMPILER_ONLY_ENV];
  else process.env[REACT_COMPILER_ONLY_ENV] = previousSelection;
});

test.each([undefined, "", "off", "0"])("opt-in %p leaves Vite plugin-free", async (mode) => {
  const env = {
    [REACT_COMPILER_EXPERIMENT_ENV]: mode,
    [REACT_COMPILER_DEPS_ENV]: path.join(webRoot, "missing-compiler-scratch-directory"),
  };
  expect(await reactCompilerExperimentPlugins(env)).toEqual([]);
});

test("an unknown opt-in fails before loading scratch packages", async () => {
  await expect(
    reactCompilerExperimentPlugins({ [REACT_COMPILER_EXPERIMENT_ENV]: "unexpected" }),
  ).rejects.toThrow("is not supported");
});

test("only the transcript targets match and their committed sources carry no directive", () => {
  for (const [relative, functions] of Object.entries(REACT_COMPILER_TARGETS)) {
    const file = path.join(webRoot, relative);
    expect(REACT_COMPILER_TARGET_FILTER.test(file)).toBe(true);
    expect(reactCompilerTargetFunctions(`${file}?t=123`)).toEqual(functions);
    expect(readFileSync(file, "utf8")).not.toMatch(/^\s*["']use memo["'];?\s*$/m);
  }
  const otherFile = path.join(webRoot, "src/components/chat/ComposeBar.tsx");
  expect(REACT_COMPILER_TARGET_FILTER.test(otherFile)).toBe(false);
  expect(reactCompilerTargetFunctions(otherFile)).toBeUndefined();
});

const visitProgram = useMemoDirectivePlugin({
  types: {
    directive: (value) => ({ value }),
    directiveLiteral: (value) => ({ value }),
  },
}).visitor.Program;

function functionDeclaration(name: string) {
  return {
    type: "FunctionDeclaration",
    id: { name },
    body: { type: "BlockStatement", directives: [] as { value: { value: string } }[] },
  };
}

test.each([undefined, "", "Other, NativeComposeBar"])(
  "selection %p inserts one directive at the front of the named target",
  (selection) => {
    if (selection !== undefined) process.env[REACT_COMPILER_ONLY_ENV] = selection;
    const target = functionDeclaration("NativeComposeBar");
    const helper = functionDeclaration("ComposeBarHelper");
    target.body.directives.push({ value: { value: "use strict" } });
    const program = {
      node: { body: [helper, { type: "ExportNamedDeclaration", declaration: target }] },
    };
    const state = { file: { opts: { filename: composeFile } } };
    visitProgram(program, state);
    visitProgram(program, state);
    expect(target.body.directives.map((directive) => directive.value.value)).toEqual([
      "use memo",
      "use strict",
    ]);
    expect(helper.body.directives).toEqual([]);
  },
);

test("a subset excludes other targets and a missing declaration fails loudly", () => {
  process.env[REACT_COMPILER_ONLY_ENV] = "NativeChatShell";
  const target = functionDeclaration("NativeComposeBar");
  const state = { file: { opts: { filename: composeFile } } };
  visitProgram({ node: { body: [target] } }, state);
  expect(target.body.directives).toEqual([]);
  expect(() => visitProgram({ node: { body: [] } }, state)).toThrow(
    "NativeComposeBar not found as a top-level function",
  );
});
