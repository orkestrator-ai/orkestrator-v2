import { describe, expect, test } from "bun:test";
import { knownOutput } from "./known-output.js";

/** Stands in for any code or prompt: no kept line may hold it. */
const PRIVATE = "secretSauce";

describe("known results and errors", () => {
  test("Bun, Rust, Python, pytest and diffs lose their code and keep what failed", () => {
    const kept = knownOutput(
      [
        `12 | const ${PRIVATE} = 1;`,
        "       ^",
        "error: expect(received).toBe(expected)",
        "Expected: 2",
        "  --> src/lib.rs:8:43",
        `8 |     let ${PRIVATE} = 1;`,
        "  |         ^^^^",
        '  File "/work/test_a.py", line 8, in test_a',
        `    ${PRIVATE}(1)`,
        "AssertionError: 1 != 2",
        "____________ Returns.test_late ____________",
        "",
        "    def test_late(self):",
        `>       ${PRIVATE}(1)`,
        "E       AssertionError: 1 != 2",
        "",
        "test_a.py:8: AssertionError",
        "=========== 1 failed in 0.1s ===========",
        "@@ -1,2 +1,2 @@",
        `-${PRIVATE}`,
        `+${PRIVATE}2`,
        "1 file differs",
      ].join("\n"),
    );
    expect(kept).not.toContain(PRIVATE);
    for (const line of [
      "error: expect(received).toBe(expected)",
      "Expected: 2",
      "AssertionError: 1 != 2",
      "E       AssertionError: 1 != 2",
      "test_a.py:8: AssertionError",
      "=========== 1 failed in 0.1s ===========",
      "1 file differs",
    ])
      expect(kept).toContain(line);
  });

  test("a Node syntax error keeps its place and message, not the line of code", () => {
    const kept = knownOutput(
      [
        "/work/src/app.js:3",
        `const ${PRIVATE} = ;`,
        "                    ^",
        "SyntaxError: Unexpected token ';'",
        "    at wrapSafe (node:internal/modules/cjs/loader:1378:20)",
      ].join("\n"),
    );
    expect(kept).not.toContain(PRIVATE);
    expect(kept).toContain("/work/src/app.js:3");
    expect(kept).toContain("SyntaxError: Unexpected token ';'");
  });

  test("a printed prompt goes whole, also the lines that look like an error", () => {
    expect(
      knownOutput(
        [
          "(pass) starts [1.00ms]",
          "System prompt:",
          `You are ${PRIVATE}.`,
          "",
          `error: ${PRIVATE}`,
          "(fail) answers [2.00ms]",
        ].join("\n"),
      ),
    ).toBe("(pass) starts [1.00ms]\n…\n(fail) answers [2.00ms]");
  });

  test("any other line shows as one mark, however many there are", () => {
    expect(knownOutput(`connecting ${PRIVATE}\nanswer ${PRIVATE}\n\n27 passed\n`)).toBe(
      "…\n27 passed\n",
    );
  });
});
