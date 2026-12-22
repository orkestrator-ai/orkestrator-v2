import { describe, expect, test } from "bun:test";
import { ignoredShardInputs, type ShardSourceTree } from "./ci-shard-inputs";

function tree(sources: Record<string, string>): ShardSourceTree {
  return { files: new Set(Object.keys(sources)), read: (file) => sources[file] };
}

const inputs = (flag: Parameters<typeof ignoredShardInputs>[0], sources: Record<string, string>) =>
  [...ignoredShardInputs(flag, tree(sources)).keys()].sort();

const POLICY = "apps/web/src/lib/policy.ts";

describe("ignoredShardInputs", () => {
  test("follows the runtime @/ imports of a web module the backend runs, not the type-only ones", () => {
    expect(
      inputs("test-backend", {
        "apps/backend/tests/fixture.ts": `await import(path.join(dir, "../../web/src/lib/policy.ts"));`,
        [POLICY]: [
          `import { INTERVAL } from "@/lib/interval";`,
          `import type { Demand } from "@/lib/demand";`,
          `import {\n  type Other,\n} from "@/lib/other-types";`,
          `export const interval = (demand: Demand & Other) => INTERVAL;`,
        ].join("\n"),
        "apps/web/src/lib/interval.ts": `export { INTERVAL } from "@/lib/constants";`,
        "apps/web/src/lib/constants/index.ts": `export const INTERVAL = 1;`,
        "apps/web/src/lib/demand.ts": "export type Demand = {};",
        "apps/web/src/lib/other-types.ts": "export type Other = {};",
      }),
    ).toEqual(["apps/web/src/lib/constants/index.ts", "apps/web/src/lib/interval.ts", POLICY]);
  });

  test("a runtime @/ import that resolves to nothing is an error, not a silent gap", () => {
    expect(() =>
      inputs("test-backend", {
        "apps/backend/src/a.test.ts": `import { p } from "../../web/src/lib/policy";`,
        [POLICY]: `export { p } from "@/lib/gone";`,
      }),
    ).toThrow("@/lib/gone");
  });

  test("a file read only as text does not pull in its @/ imports, unless something also runs it", () => {
    const sources = {
      "apps/backend/tests/a.test.ts": `readFile(path.join(dir, "../../web/src/lib/backend.ts"));`,
      "apps/web/src/lib/backend.ts": `export * from "./backend/kanban";`,
      "apps/web/src/lib/backend/kanban.ts": `export { store } from "@/stores/kanban";`,
      "apps/web/src/stores/kanban.ts": "export const store = 1;",
    };
    const text = ["apps/web/src/lib/backend.ts", "apps/web/src/lib/backend/kanban.ts"];
    expect(inputs("test-backend", sources)).toEqual(text);
    expect(
      inputs("test-backend", {
        ...sources,
        "apps/backend/tests/b.test.ts": `import { store } from "../../web/src/lib/backend/kanban";`,
      }),
    ).toEqual([...text, "apps/web/src/stores/kanban.ts"]);
  });

  test("follows a file outside every ignored tree to the ignored files it names", () => {
    expect(
      inputs("test-workspace", {
        "apps/web/src/a.test.ts": `import { guide } from "../../../scripts/guide";`,
        "scripts/guide.ts": `export const guide = read("../docs/development/guide.md");`,
        "docs/development/guide.md": "",
      }),
    ).toEqual(["docs/development/guide.md"]);
  });

  test("sees a root file named by a relative literal or joined to a repository root", () => {
    const root = { "AGENTS.md": "", "README.md": "", "DESIGN.md": "" };
    expect(
      inputs("test-workspace", {
        ...root,
        "apps/web/src/a.test.ts": [
          `const file = "../../../AGENTS.md";`,
          `read(resolve(REPOSITORY_ROOT, "README.md"));`,
          `read(join(repoRoot, "DESIGN.md"));`,
        ].join("\n"),
      }),
    ).toEqual(["AGENTS.md", "DESIGN.md", "README.md"]);
    // A fixture's own README, and a comment, are not the repository's.
    expect(
      inputs("test-workspace", {
        ...root,
        "apps/web/src/a.test.ts": `write(join(root, "README.md"));\n// see "../../../AGENTS.md"`,
      }),
    ).toEqual([]);
  });

  test("the gateway fixture's policy constant is a backend shard input", () => {
    expect(ignoredShardInputs("test-backend").get("apps/web/src/lib/data-saving-policy.ts")).toBe(
      "apps/web/src/lib/native-session-read-policy.ts",
    );
  });
});
