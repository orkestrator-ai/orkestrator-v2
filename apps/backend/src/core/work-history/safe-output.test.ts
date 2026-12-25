import { describe, expect, test } from "bun:test";
import {
  OUTPUT_READ_BYTES,
  redactOutput,
  safeOutputEnd,
  withoutSourceLines,
} from "./safe-output.js";

const end = (text: string, limit = 4_096, start = true) =>
  safeOutputEnd(new TextEncoder().encode(text), start, limit);

/** Made-up values in the shapes real ones have. */
const RANDOM = "Zk3Qp8Lm2Xv7Rt5Wy9Bn4Hc6";

describe("redaction", () => {
  test.each([
    ["an environment dump", `AWS_SECRET_ACCESS_KEY=${RANDOM}`],
    ["a quoted setting", `"dbPassword": "hunter2 with spaces"`],
    ["a bearer header", `Authorization: Bearer ${RANDOM}`],
    ["a cookie", `set-cookie: ${RANDOM}`],
    ["a bare value", `connected with ${RANDOM} to the server`],
    ["a hex key", `signing with ${"0a1b2c3d".repeat(8)}`],
    ["a database address", "postgres://admin:hunter2hunter2@db.internal/app"],
    ["a coloured value", `API_TOKEN=\u001b[33m${RANDOM}\u001b[0m`],
  ])("%s", (_name, line) => {
    const { text } = end(`before\n${line}\nafter\n`);
    expect(text).toContain("before");
    expect(text).toContain("after");
    expect(text).toContain("[redacted]");
    for (const secret of [RANDOM, "hunter2", "0a1b2c3d"]) expect(text).not.toContain(secret);
  });

  test("a private key, also when its start or end is missing", () => {
    const body = "MIIEmadeupmadeupmadeup\nq83vEjRWeJA\n";
    const whole = `a\n-----BEGIN RSA PRIVATE KEY-----\n${body}-----END RSA PRIVATE KEY-----\nb`;
    expect(redactOutput(whole)).toBe("a\n[redacted]\nb");
    expect(redactOutput(`${body}-----END RSA PRIVATE KEY-----\nb`)).toBe("[redacted]\nb");
    expect(redactOutput(`a\n-----BEGIN PRIVATE KEY-----\n${body}`)).toBe("a\n[redacted]");
  });

  test("keeps ordinary names, paths and results", () => {
    const text = [
      "test tests::a_name_that_goes_on_for_rather_a_long_while_01 ... ok",
      "apps/backend/src/core/work-history/safe-output.test.ts:",
      "TestParsesHeadersWithContinuationFramesV2",
      "Ran 27 tests in 0.001s",
    ].join("\n");
    expect(redactOutput(text)).toBe(text);
  });
});

describe("source lines", () => {
  test("Bun, Rust, Python, pytest and diffs lose their code and keep what failed", () => {
    const kept = withoutSourceLines(
      [
        "12 | const secretSauce = 1;",
        "       ^",
        "error: expect(received).toBe(expected)",
        "Expected: 2",
        "  --> src/lib.rs:8:43",
        "8 |     let secretSauce = 1;",
        "  |         ^^^^",
        '  File "/work/test_a.py", line 8, in test_a',
        "    secretSauce(1)",
        "AssertionError: 1 != 2",
        "____________ Returns.test_late ____________",
        "",
        "    def test_late(self):",
        ">       secretSauce(1)",
        "E       AssertionError: 1 != 2",
        "",
        "test_a.py:8: AssertionError",
        "=========== 1 failed in 0.1s ===========",
        "@@ -1,2 +1,2 @@",
        "-secretSauce",
        "+secretSauce2",
        "1 file differs",
      ].join("\n"),
    );
    expect(kept).not.toContain("secretSauce");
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
});

describe("the end that is kept", () => {
  test("whole lines within the limit, and whether anything was cut", () => {
    const lines = Array.from({ length: 100 }, (_, index) => `line ${index}`).join("\n");
    const cut = end(lines, 64);
    expect(Buffer.byteLength(cut.text)).toBeLessThanOrEqual(64);
    expect(cut.text).toEndWith("line 99");
    expect(cut.text).toMatch(/^line \d+\n/);
    expect(cut.cut).toBe(true);
    expect(end("short\n")).toEqual({ text: "short", cut: false });
  });

  test("a value is removed whole before the cut, and a line without its start is dropped", () => {
    // Cut naively, the limit would fall inside the value.
    expect(end(`TOKEN=${RANDOM}${RANDOM}\nok`, 30).text).not.toMatch(/[A-Z]\d[A-Z][a-z]\d/);
    expect(end(`${RANDOM.slice(3)}\nok`, 4_096, false)).toEqual({ text: "ok", cut: true });
    const long = `${"x".repeat(OUTPUT_READ_BYTES)}\nok`;
    expect(end(long).text).toBe("ok");
  });

  test("never splits a character", () => {
    expect(end("é".repeat(100), 33).text).toBe("é".repeat(16));
  });
});
