import { describe, expect, test } from "bun:test";
import { OUTPUT_READ_BYTES, redactOutput, safeOutputEnd } from "./safe-output.js";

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
    ["a session cookie after another", "Cookie: theme=dark; session=hunter2hunter2"],
    ["a list of cookies", `"set-cookie": ["theme=dark", "sid=hunter2hunter2"]`],
    ["a short password name", "DB_PASS=hunter2hunter2"],
    ["a password in YAML", "SMTP_PASS: hunter2hunter2"],
    ["a name that goes on after the secret", "SECRET_KEY_BASE=hunter2hunter2"],
    ["a bare value", `connected with ${RANDOM} to the server`],
    ["a hex key", `signing with ${"0a1b2c3d".repeat(8)}`],
    ["a database address", "postgres://admin:hunter2hunter2@db.internal/app"],
    ["a coloured value", `API_TOKEN=\u001b[33m${RANDOM}\u001b[0m`],
  ])("%s", (_name, line) => {
    const { text } = end(`1 passed\nerror: ${line}\nOK\n`);
    expect(text).toStartWith("1 passed\nerror: ");
    expect(text).toEndWith("\nOK");
    expect(text).toContain("[redacted]");
    for (const secret of [RANDOM, "hunter2", "0a1b2c3d"]) expect(text).not.toContain(secret);
  });

  test("a private key, also when its start or end is missing", () => {
    const body = "MIIEmadeupmadeupmadeup\nq83vEjRWeJA\n";
    const whole = `a\n-----BEGIN RSA PRIVATE KEY-----\n${body}-----END RSA PRIVATE KEY-----\nb`;
    expect(redactOutput(whole)).toBe("a\n[redacted]\nb");
    expect(redactOutput(`${body}-----END RSA PRIVATE KEY-----\nb`)).toBe("[redacted]\nb");
    expect(redactOutput(`a\n-----BEGIN PRIVATE KEY-----\n${body}`)).toBe("a\n[redacted]");
    // The end of one key, then a whole one.
    expect(redactOutput(`${body}-----END RSA PRIVATE KEY-----\nb\n${whole}`)).toBe(
      "[redacted]\nb\na\n[redacted]\nb",
    );
  });

  test("keeps ordinary names, paths and results", () => {
    const text = [
      "test tests::a_name_that_goes_on_for_rather_a_long_while_01 ... ok",
      "apps/backend/src/core/work-history/safe-output.test.ts:",
      "TestParsesHeadersWithContinuationFramesV2",
      "Ran 27 tests in 0.001s",
      "PASS: test_parser",
      "pass: 27",
    ].join("\n");
    expect(redactOutput(text)).toBe(text);
  });
});

describe("the end that is kept", () => {
  test("whole lines within the limit, and whether anything was cut", () => {
    const lines = Array.from({ length: 100 }, (_, index) => `test case_${index} ... ok`).join("\n");
    const cut = end(lines, 64);
    expect(Buffer.byteLength(cut.text)).toBeLessThanOrEqual(64);
    expect(cut.text).toEndWith("test case_99 ... ok");
    expect(cut.text).toMatch(/^test case_\d+ \.\.\. ok\n/);
    expect(cut.cut).toBe(true);
    expect(end("OK\n")).toEqual({ text: "OK", cut: false });
  });

  test("a value is removed whole before the cut, and a line without its start is dropped", () => {
    // Cut naively, the limit would fall inside the value.
    expect(end(`error: TOKEN=${RANDOM}${RANDOM}\nOK`, 30).text).toBe("error: TOKEN=[redacted]\nOK");
    expect(end(`${RANDOM.slice(3)}\nOK`, 4_096, false)).toEqual({ text: "OK", cut: true });
    const long = `${"x".repeat(OUTPUT_READ_BYTES)}\nOK`;
    expect(end(long).text).toBe("OK");
  });

  test("never splits a character", () => {
    expect(end(`✓ ${"é".repeat(100)}`, 33).text).toBe("é".repeat(16));
  });
});
