import { describe, expect, test } from "bun:test";

import type { CommandContext } from "../commands/context.js";
import { buildTicketChecks } from "../test-selection/index.js";
import { gitFileReader } from "../setup-approval.js";
import { namesToLookFor, PREREQUISITES as P } from "./prerequisites.js";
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

    // Git that fails to read the file is not a project that needs nothing.
    const git = (listed: string) =>
      gitFileReader("rules.json", {
        unreadable: "throw",
        run: async (_command, args) => {
          if (args.includes("cat-file")) throw new Error("timed out");
          return { stdout: args.includes("ls-tree") ? listed : "" };
        },
      });
    const failed = await readProjectMachineNeeds("p", context(project), git("rules.json\n"));
    expect(failed.problem).toContain("could not be read");
    expect(await readProjectMachineNeeds("p", context(project), git(""))).toEqual({
      needs: [],
      checks: [],
      problem: null,
    });
  });
});

describe("the names one read asks for", () => {
  test("its own names up to the limit, without what every machine answers unasked", () => {
    const own = Array.from({ length: 33 }, (_, index) => `tool${index}`);
    const { lookFor, beyond } = namesToLookFor([P.docker, ...own, "tool0", P.xcodeTools]);
    // Only a Mac has this one in its list, so it has to be asked for.
    expect(lookFor).toEqual([P.xcodeTools, ...own.slice(0, 31)]);
    expect(beyond).toBe(2);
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
    expect(names("- `npx playwright test --project='Mobile Safari' --project=chromium`")).toEqual([
      P.chromium,
      P.webkit,
    ]);
    expect(names("- `CI=1 pnpm exec electron .`")).toEqual([P.electron, P.display, "pnpm"]);
    expect(names("- `cd web && docker ps`")).toEqual([P.docker]);
    expect(names("- `./scripts/check.sh`")).toEqual([]);
  });

  test("a tool's name in a path, an argument or prose is not that tool", () => {
    expect(names("- apps/x/docker-unavailable.test.ts")).toEqual([]);
    expect(names("- `bun test apps/x/docker-unavailable.test.ts`")).toEqual(["bun"]);
    expect(names("- `npx playwright test e2e/webkit.spec.ts`")).toEqual([P.chromium]);
    expect(names("- The electron window opens beside docker")).toEqual([]);
  });

  test("a project's many names leave the built-in ones in place", () => {
    const own = Array.from({ length: 32 }, (_, index) => `tool${index}`);
    const rules = { checks: [{ when: ["buildx"], needs: own }] };
    expect(names("- `docker buildx build .`", rules)).toEqual([...own, P.docker, P.buildx]);
  });

  test("a project's own rule matches text, in a line that is no command as well", () => {
    const rules = { checks: [{ when: ["Desktop App"], needs: [P.electron, "sox"] }] };
    const needs = needsOfChecks(ticket("- Look at the desktop app's start screen"), rules);
    expect([...needs.keys()]).toEqual([P.electron, "sox"]);
    expect(needs.get("sox")).toContain("desktop app");
  });
});
