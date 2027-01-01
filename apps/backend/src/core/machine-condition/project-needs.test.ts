import { describe, expect, test } from "bun:test";

import type { CommandContext } from "../commands/context.js";
import { buildTicketChecks } from "../test-selection/index.js";
import { PREREQUISITES as P } from "./prerequisites.js";
import {
  needsOfChecks,
  parseProjectMachineNeeds,
  readProjectMachineNeeds,
} from "./project-needs.js";

const ticket = (checks: string) =>
  buildTicketChecks({
    taskSnapshot: { title: "t", description: `## Checks\n${checks}\n`, acceptanceCriteria: "" },
  } as never);
const names = (checks: string, rules: Parameters<typeof needsOfChecks>[1] = { checks: [] }) => [
  ...needsOfChecks(ticket(checks), rules).keys(),
];

describe("what a project names itself", () => {
  test("names and the checks they belong to", () => {
    const machine = { needs: [" ffmpeg "], checks: [{ when: ["test:video"], needs: ["sox"] }] };
    expect(parseProjectMachineNeeds(JSON.stringify({ runners: [], machine }))).toEqual({
      needs: ["ffmpeg"],
      checks: [{ when: ["test:video"], needs: ["sox"] }],
      problem: null,
    });
    for (const text of ["", "{}"])
      expect(parseProjectMachineNeeds(text)).toEqual({ needs: [], checks: [], problem: null });
  });

  test("a mistake is reported and nothing of the part is used", () => {
    for (const machine of [
      [],
      { needs: "ffmpeg" },
      { needs: ["x".repeat(200)] },
      { needs: Array(33).fill("a") },
      { needs: ["a"], checks: [{ when: [], needs: ["b"] }] },
      { checks: [{ when: ["a"] }] },
    ]) {
      const read = parseProjectMachineNeeds(JSON.stringify({ machine }));
      expect(read).toMatchObject({ needs: [], checks: [] });
      expect(read.problem).toContain(".orkestrator-change-tests.json");
    }
    expect(parseProjectMachineNeeds("{").problem).not.toBeNull();
  });

  test("read from the default branch; without a checkout it says so", async () => {
    const context = (project: unknown) =>
      ({
        storage: {
          getProject: async () => project,
          getRepositoryConfig: async () => ({ defaultBranch: "main" }),
        },
      }) as unknown as Pick<CommandContext, "storage">;
    const blob = async (_path: string, ref: string) =>
      ref === "refs/remotes/origin/main" ? '{"machine":{"needs":["sox"]}}' : null;
    const project = { id: "p", localPath: "/repo" };
    expect(await readProjectMachineNeeds("p", context(project), blob)).toMatchObject({
      needs: ["sox"],
      problem: null,
    });
    const unread = await readProjectMachineNeeds("p", context(project), async () => null);
    expect(unread.problem).toContain("could not be read");
    expect((await readProjectMachineNeeds("p", context({ id: "p" }), blob)).problem).not.toBeNull();
    await expect(readProjectMachineNeeds("p", context(null), blob)).rejects.toThrow("not found");
  });
});

describe("what a ticket's checks need", () => {
  test("says it by the tools the commands name", () => {
    expect(names("- `docker buildx build .`")).toEqual([P.docker, P.buildx]);
    expect(names("- `docker compose up -d`")).toEqual([P.docker, P.compose]);
    expect(names("- `cargo test && just lint`")).toEqual(["cargo", "just"]);
    expect(names("- `npx playwright test`")).toEqual([P.chromium]);
    expect(names("- `npx playwright test --project=webkit`")).toEqual([P.webkit]);
    expect(names("- `xcodebuild test -scheme App`")).toEqual([P.xcodeTools, P.xcodeSetup]);
    expect(names("- `./scripts/check.sh`")).toEqual([]);
  });

  test("a project's own rule matches text, in a line that is no command as well", () => {
    const rules = { checks: [{ when: ["Desktop App"], needs: [P.electron, "sox"] }] };
    const needs = needsOfChecks(ticket("- Look at the desktop app's start screen"), rules);
    expect([...needs.keys()]).toEqual([P.electron, "sox"]);
    expect(needs.get("sox")).toContain("desktop app");
  });
});
