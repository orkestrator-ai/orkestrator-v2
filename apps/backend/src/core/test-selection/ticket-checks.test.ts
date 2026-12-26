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
      refused: [],
      notRunnable: [],
    });
  });

  test("keeps a line that is no command, with the reason", () => {
    const { commands, refused, notRunnable } = checks(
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
    ]);
    // This one is a command, only not a finished one.
    expect(refused).toEqual([
      { text: "mise run test:files -- <path>", why: "it holds a placeholder to fill in" },
    ]);
  });

  test.each([
    ["cargo test passes", ["cargo test"]],
    ["npm test passes.", ["npm test"]],
    ["mise run lint is green", ["mise run lint"]],
    ["npm test && npm run lint should pass", ["npm test && npm run lint"]],
    ["mise run lint and mise run test pass", ["mise run lint", "mise run test"]],
    ['pytest -k "a and not b" passes', ['pytest -k "a and not b"']],
    ["go test ./...", ["go test ./..."]],
    ["`go test ./...`", ["go test ./..."]],
    ["go test ./pkg/... -race", ["go test ./pkg/... -race"]],
    ["cd web && npm test", ["cd web && npm test"]],
    ["swift test --filter Menu", ["swift test --filter Menu"]],
    ["make", ["make"]],
    ["test: npm test", ["npm test"]],
    ["`npm test` and `runtests docs`", ["npm test", "runtests docs"]],
    ["npm test, `npm run e2e`", ["npm test", "npm run e2e"]],
    ["`npm test`, pytest -q and `mise run lint`", ["npm test", "pytest -q", "mise run lint"]],
    ["npm test -- `src/a.test.ts`", ["npm test -- src/a.test.ts"]],
  ])("%s runs exactly its commands", (line, commands) => {
    expect(checks(`- ${line}`)).toEqual({ commands, refused: [], notRunnable: [] });
  });

  test.each([
    ["npm test, then open the page", ["npm test"], "open the page"],
    ["`npm test` passes and the page opens", ["npm test"], "the page opens"],
    ["Run `npm test` in `web`", ["npm test"], "web"],
  ])("%s runs its command and keeps the rest", (line, commands, rest) => {
    const found = checks(`- ${line}`);
    expect(found.commands).toEqual(commands);
    expect(found.refused).toEqual([]);
    expect(found.notRunnable.map(({ text }) => text)).toEqual([rest]);
  });

  test.each([
    ["npm test doesn't print warnings", [], ["npm test doesn't print warnings"]],
    ["cargo test must pass on Linux", [], ["cargo test must pass on Linux"]],
    ["pytest in the api folder", [], ["pytest in the api folder"]],
    ["`runtests`", [], ["runtests"]],
    ["npm test ...", [], ["npm test ..."]],
    ["cargo test, clippy and fmt", ["cargo test"], ["clippy", "fmt"]],
    ["cargo test `foo` and `npm run lint`", ["npm run lint"], ["cargo test"]],
  ])("%s does not guess at a command", (line, commands, refused) => {
    const found = checks(`- ${line}`);
    expect(found.commands).toEqual(commands);
    expect(found.refused.map(({ text }) => text)).toEqual(refused);
  });

  test.each([
    "test coverage does not drop",
    "just look at it",
    "go live in docs",
    "Look at npm, yarn and pnpm",
    "Press the `Save` button",
    "bundle the app",
  ])("%s is for a person", (line) => {
    expect(checks(`- ${line}`)).toEqual({
      commands: [],
      refused: [],
      notRunnable: [{ text: line, why: "it is not a command Orkestrator can run" }],
    });
  });

  test("a command over the limits is refused, not dropped", () => {
    const long = checks(`- npm test -- ${"a".repeat(1_100)}`);
    expect(long.commands).toEqual([]);
    expect(long.refused[0]).toMatchObject({ why: "it is too long to run" });
    const many = checks(
      Array.from({ length: 53 }, (_, index) => `- npm run test:${index}`).join("\n"),
    );
    expect(many.commands).toHaveLength(50);
    expect(many.refused).toHaveLength(3);
  });

  test("marks round nothing name no command, and the line is kept as a note", () => {
    const { commands, refused, notRunnable } = checks("- ` `\n- `npm test` and ` `");
    expect(commands).toEqual(["npm test"]);
    expect(refused).toEqual([]);
    expect(notRunnable.map(({ text }) => text)).toEqual(["` `"]);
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
      refused: [],
      notRunnable: [],
    });
    expect(ticketNamedChecks({})).toEqual({ commands: [], refused: [], notRunnable: [] });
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
