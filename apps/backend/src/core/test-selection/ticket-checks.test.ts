import { describe, expect, test } from "bun:test";
import { isCheckCommand, ticketNamedChecks } from "./ticket-checks.js";

const checks = (body: string, heading = "## Checks") =>
  ticketNamedChecks({
    description: `Fix it.\n\n${heading}\n\n${body}\n\n## Delivery\n\nPolicy: open-pr`,
  });

describe("the checks a ticket names", () => {
  test("reads each listed command in order, once", () => {
    expect(
      checks(
        [
          "- python3 -m pytest tests/test_docs.py -q",
          "- `python3 -m unittest discover`",
          "- [ ] git diff --check",
          "- Run `mise run lint`",
          "- Unit tests: `npm test`",
          "- Types: mise run typecheck",
          "- mise run guards — nothing new",
          "- ./scripts/check.sh (from the root).",
          "- CI=1 custom-runner --all",
          "- npm test",
        ].join("\n"),
      ),
    ).toEqual({
      commands: [
        "python3 -m pytest tests/test_docs.py -q",
        "python3 -m unittest discover",
        "git diff --check",
        "mise run lint",
        "npm test",
        "mise run typecheck",
        "mise run guards",
        "./scripts/check.sh",
        "CI=1 custom-runner --all",
      ],
      notRunnable: [],
    });
  });

  test("keeps a line that is no command, with the reason", () => {
    const { commands, notRunnable } = checks(
      [
        "- Open the page and look at it",
        "- make sure the menu opens",
        "- test that `src/app.ts` still builds",
        "- mise run test:files -- <path>",
        "- None",
      ].join("\n"),
    );
    expect(commands).toEqual([]);
    expect(notRunnable).toEqual([
      { text: "Open the page and look at it", why: "it is not a command Orkestrator can run" },
      { text: "make sure the menu opens", why: "it is not a command Orkestrator can run" },
      {
        text: "test that `src/app.ts` still builds",
        why: "it is not a command Orkestrator can run",
      },
      { text: "mise run test:files -- <path>", why: "it holds a placeholder to fill in" },
    ]);
  });

  test("reads code blocks, nested lists and several commands in one line", () => {
    expect(
      checks("Run these:\n\n```sh\n# all\n$ npm ci\nnpm test -- \\\n  --ci\n```").commands,
    ).toEqual(["npm ci", "npm test -- --ci"]);
    expect(checks("- Both:\n  - `npm test`\n  - `npm run e2e`").commands).toEqual([
      "npm test",
      "npm run e2e",
    ]);
    expect(checks("- mise run lint and mise run test").commands).toEqual([
      "mise run lint",
      "mise run test",
    ]);
    expect(checks("```\nfor f in a b; do\n  node $f\ndone\n```").commands).toEqual([
      "for f in a b; do\n  node $f\ndone",
    ]);
  });

  test("reads the section however another tracker writes its heading", () => {
    for (const heading of ["# Checks", "### Required checks", "**Checks**", "Checks:"]) {
      expect(
        ticketNamedChecks({
          description: `Text.\n\n${heading}\n- pytest -q\n\n# Notes\n- npm test`,
        }).commands,
      ).toEqual(["pytest -q"]);
    }
    expect(ticketNamedChecks({ description: "Run npm test." })).toEqual({
      commands: [],
      notRunnable: [],
    });
    expect(ticketNamedChecks({})).toEqual({ commands: [], notRunnable: [] });
  });
});

describe("a command that only checks", () => {
  test.each([
    "npx tsc --noEmit",
    "npm run lint",
    "bun run --cwd apps/web typecheck",
    "mise run format:check",
    "mise run test:logged -- --name web -- bun run --cwd apps/web typecheck",
    "cd web && eslint . && prettier --check .",
    "python3 -m mypy src",
    "uv run ruff check .",
    "cargo clippy -- -D warnings",
    "git diff --check origin/main",
    "yarn lint",
  ])("%s", (command) => {
    expect(isCheckCommand(command)).toBe(true);
  });

  test.each([
    "npm test",
    "npm run build",
    "npm run lint && npm test",
    "mise run test:files -- src/lint.test.ts",
    "bun test src/format.test.ts",
    "npm run test:types",
    "cargo test",
    "python3 -m pytest",
    "make check",
    "cd web",
  ])("not %s", (command) => {
    expect(isCheckCommand(command)).toBe(false);
  });
});
