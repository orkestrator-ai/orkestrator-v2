import { describe, expect, test } from "bun:test";
import { bunFailureFingerprint } from "./validation-bun-diagnostics.js";

const hash = (text: string) => `hash of ${text}`;
const print = (...lines: string[]) => bunFailureFingerprint(lines, hash);
const at = (checkout: string) => `      at run (/work/${checkout}/src/launcher.ts:4:21)`;

/** What Bun prints when a matcher without an argument received an error. */
const received = (checkout: string, reason: string, line = 12) => [
  "error: expect(received).toBeUndefined()",
  "",
  `Received: ${line - 1} | const options = {};`,
  `${line} |   start(options);`,
  `${" ".repeat(String(line).length)}     ^`,
  `error: The launcher failed: ${reason}`,
  ' errorClass: "launch"',
  "",
  at(checkout),
  "",
  "",
  at(checkout),
  "",
];

describe("bunFailureFingerprint", () => {
  test("an error inside another one is compared whole, without its stacks", () => {
    const here = print(...received("branch", "bubblewrap is not installed"));
    expect(here).toContain("bubblewrap is not installed");
    expect(here).toContain('errorClass: "launch"');
    expect(here).not.toContain("/work/");
    expect(print(...received("base", "bubblewrap is not installed"))).toBe(here);
    expect(print(...received("base", "no room left"))).not.toBe(here);
  });

  test("lines the branch adds above the error do not make it another one", () => {
    const here = print(...received("branch", "bubblewrap is not installed", 12));
    expect(print(...received("base", "bubblewrap is not installed", 13))).toBe(here);
    // One digit more moves the rest of the excerpt as well.
    expect(print(...received("base", "bubblewrap is not installed", 101))).toBe(here);
    expect(print(...received("base", "no room left", 13))).not.toBe(here);
  });

  test("a matcher without an argument names what it expected", () => {
    const one = (value: string) =>
      print("error: expect(received).toBeUndefined()", "", `Received: ${value}`, "", at("branch"));
    expect(one('"left"')).toBeDefined();
    expect(one('"left"')).not.toBe(one('"right"'));
    expect(
      print("error: expect(received).not.toBeNull()", "", "Received: null", at("branch")),
    ).toBeDefined();
  });

  test("an assertion that shows one side only is still no evidence", () => {
    expect(print("error: expect(received).toBeUndefined()", at("branch"))).toBeUndefined();
    expect(
      print("error: expect(received).toEqual(expected)", "", "Received: 1", at("branch")),
    ).toBeUndefined();
    expect(print("no error here")).toBeUndefined();
  });
});
