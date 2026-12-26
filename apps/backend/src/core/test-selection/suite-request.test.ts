/** Which quoted sentences ask for the full suite for a change, and which only for another one. */
import { describe, expect, test } from "bun:test";
import { asksForThisChange, sentenceAround } from "./suite-request.js";

const asks = (sentence: string, files: string[], dependencies: string[] = []): boolean =>
  asksForThisChange(
    sentence,
    { files, dependencies, isDocumentation: (file) => file.endsWith(".md") },
    ["npm test"],
  );
const BUTTON = ["apps/web/src/Button.tsx"];
const SCHEDULER = ["src/scheduler/queue.ts"];

describe("whether a sentence asks for the full suite for this change", () => {
  test.each([
    "Every PR in this repo must run the full suite, including docs-only changes.",
    "Run the full suite on every pull request, because scheduler changes often break it.",
    "We require all PRs to run the full test suite.",
    "Never commit unless the full suite passes.",
    "Do not open a pull request until the full suite passes.",
    "You must not use targeted runs: run the full suite on every PR.",
    "Run the full suite for every pull request, no matter how small.",
    "Before you hand off, run `npm test` and make sure it is green.",
    "The full test suite is mandatory for all changes.",
    "If your change touches code, run the full suite.",
    "Every feature branch must pass the full suite.",
    "Run the full suite on every pull request.",
    "Run the full suite before every pull request.",
    "Always run the full test suite before you open a PR.",
    "Every pull request must pass `npm test`.",
    "When you finish, run the full suite.",
    "When you finish a feature, run the full suite.",
    "Whenever you change code, run the full suite.",
    "Before opening a PR, update the changelog, run the linter and run the full suite.",
    "Never merge without running the full suite.",
    "Never skip the full suite.",
    "Run the full suite on every PR; if it fails, fix it.",
    "Run the full suite if possible.",
    "Run the full suite.",
    "For any change, run all tests.",
    "Every change needs the full suite.",
    "All tests must pass before merging.",
    "Run `npm test` in the root folder before every commit.",
    "The full suite must run on every pull request to main.",
    "Every change to this repository requires the full suite.",
    "Run the full suite on every pull request except documentation changes.",
    "Unless only docs changed, run the full suite.",
    "For every non-documentation change, run the full suite.",
    "| Every pull request | `npm test` |",
    "Run the full suite to catch regressions.",
    "On every pull request, run the full suite for all packages.",
    "CI requires the full suite.",
    "Please run the entire test suite and the linter before you push.",
    "Run everything before each pull request.",
    "Each PR needs a green full run.",
  ])("for every change: %s", (sentence) => {
    expect(asks(sentence, BUTTON)).toBe(true);
  });

  test.each([
    "Run the full suite for scheduler changes.",
    "Run the full suite when the scheduler changes.",
    "If you touch `src/scheduler/**`, run the full suite.",
    "If you change the scheduler or the store, run the full suite.",
    "Changes to `src/scheduler` require the full test suite.",
    "Scheduler changes need the full suite.",
    "On every pull request that touches the scheduler, run the full suite.",
    "Every change to the scheduler needs the full suite.",
    "After changing the scheduler, run `npm test`.",
    "Run the full suite only when you edit the scheduler.",
    "Always run the full suite for the scheduler.",
    "The scheduler needs the full suite.",
    "For scheduler work, run everything.",
    "Before merging scheduler changes, run the full suite.",
    "Pull requests touching the scheduler run the full suite.",
    "Do not run the full suite unless you change the scheduler.",
    "Do not run the full suite except for scheduler changes.",
    "| Scheduler | `npm test` |",
    "| Scheduler changes | the full suite |",
    "If your change affects the scheduler, all tests must pass.",
    "When a pull request changes files in `src/scheduler`, run the full suite before merging.",
    "For storage, scheduler and IPC changes, run the full suite.",
    "Run the full suite if a change touches the scheduler module.",
    "Once the scheduler changes, run the full suite.",
    "For changes in the scheduler: run the full suite.",
    "When opening a scheduler PR, run the full suite.",
  ])("for scheduler changes only: %s", (sentence) => {
    expect(asks(sentence, BUTTON)).toBe(false);
    expect(asks(sentence, SCHEDULER)).toBe(true);
    // One such file among others is enough.
    expect(asks(sentence, [...BUTTON, ...SCHEDULER])).toBe(true);
  });

  test.each([
    "Run the full suite whenever the change touches more than one package.",
    "Do not run the full suite on every pull request.",
    "The full suite runs nightly.",
    "Run the full suite before every release.",
    "The full suite is not required.",
    "If in doubt, run the full suite.",
    "Run the full suite only when impact cannot be scoped.",
    "Run the full suite for these.",
    "Run the full suite for database migrations.",
    "Run the full suite when dependencies change.",
    "For large refactors, run the full suite.",
  ])("not for these changes: %s", (sentence) => {
    expect(asks(sentence, BUTTON)).toBe(false);
    expect(asks(sentence, SCHEDULER)).toBe(false);
  });

  test("dependencies, by whether one changed", () => {
    const sentence = "Run the full suite when dependencies change.";
    expect(asks(sentence, ["package.json"], ["package.json"])).toBe(true);
    expect(asks(sentence, ["package.json"])).toBe(false);
  });

  test("a pattern or a file name", () => {
    expect(asks("If you edit `src/**/*.sql`, run the full suite.", ["src/db/a.sql"])).toBe(true);
    expect(asks("If you edit `src/**/*.sql`, run the full suite.", ["src/db/a.ts"])).toBe(false);
    expect(asks("Run the full suite when `package.json` changes.", ["package.json"])).toBe(true);
    expect(asks("Run the full suite when `package.json` changes.", BUTTON)).toBe(false);
  });

  test("a language", () => {
    expect(asks("Run the full suite for Python changes.", ["svc/app.py"])).toBe(true);
    expect(asks("Run the full suite for Python changes.", BUTTON)).toBe(false);
  });

  test.each([
    "Run the full suite on every pull request except documentation changes.",
    "Unless only docs changed, run the full suite.",
    "For every non-documentation change, run the full suite.",
  ])("an exception: %s", (sentence) => {
    expect(asks(sentence, ["docs/a.md"])).toBe(false);
    expect(asks(sentence, ["docs/a.md", ...BUTTON])).toBe(true);
  });
});

describe("the sentence a quote was taken from", () => {
  test("is whole, with its condition, and without its neighbours", () => {
    const text = "Keep it small. For scheduler\n changes, run the **full suite**. Then rest.";
    expect(sentenceAround("run the full suite", { text })).toBe(
      "For scheduler changes, run the **full suite**.",
    );
  });

  test("a list item is read with the line above its list", () => {
    expect(
      sentenceAround("Run the full suite", {
        text: "- Run the full suite",
        intro: "For scheduler changes:",
      }),
    ).toBe("For scheduler changes: Run the full suite");
  });
});
