/** What the review commands hand on to the code behind them. */
import { afterAll, expect, test } from "bun:test";
import {
  commit,
  git,
  removeRepositories,
  repositoryOf,
} from "../test-selection/scan-test-support.js";
import type { ChangeTestScan } from "../test-selection/scanner.js";
import type { CommandContext } from "./context.js";
import { createCommandRegistry } from "./registry.js";

afterAll(removeRepositories);

test("scan_change_tests looks for what rules out a part of the files it is given", async () => {
  const BIG = "src/big.test.ts";
  const { root } = repositoryOf({
    "package.json": '{"name":"made-up-shop"}',
    [BIG]: 'import { open } from "./test-helper";\n',
    "src/test-helper.ts": "export const open = 1;\n",
  });
  git(root, "update-ref", "refs/remotes/origin/main", "main");
  commit(root, { "src/test-helper.ts": "export const open = 2;\n" });
  const context = {
    appRoot: "",
    resourceRoot: "",
    toolchainBinDir: "",
    storage: {
      getEnvironment: async () => ({ id: "e1", environmentType: "local", worktreePath: root }),
    },
  } as unknown as CommandContext;
  const scan = async (more: { parts?: string[] }) =>
    (await createCommandRegistry().get("scan_change_tests")!(
      { environmentId: "e1", targetBranch: "main", listed: [BIG], since: [], ...more },
      context,
    )) as ChangeTestScan;
  expect((await scan({ parts: [BIG] })).parts).toEqual([{ file: BIG, via: "src/test-helper.ts" }]);
  expect(await scan({})).not.toHaveProperty("parts");
});
