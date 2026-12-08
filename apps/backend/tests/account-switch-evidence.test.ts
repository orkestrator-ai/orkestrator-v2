import { expect, test } from "bun:test";
import { USAGE_LIMIT_RESEND_MARKER } from "@orkestrator/protocol/agent-account-auto-switch";

import {
  FAILURE_OUTPUT_TAIL_CHARS,
  scenarioFailureOutput,
  summarizeModelCalls,
} from "./account-switch-evidence";
import type { ModelCall } from "./account-switch-stack";

test("labels a refusal separately from a later verbatim resend", () => {
  const call = (userTexts: string[], refused = false): ModelCall => ({
    account: refused ? "soonest" : "later",
    userTexts,
    refused,
  });
  const prompt = "draft the outline";
  const evidence = summarizeModelCalls([
    call([prompt]),
    call([prompt], true),
    call([prompt]),
    call([prompt, USAGE_LIMIT_RESEND_MARKER]),
    call([prompt, "Your weekly usage limit ran out, and this session has moved."]),
    call([prompt, "follow-up"]),
    call([]),
  ]);
  expect(evidence.map(({ lastUser }) => lastUser)).toEqual([
    "other",
    "refused",
    "stopped-prompt",
    "resend-marker",
    "workflow-resend",
    "other",
    "none",
  ]);
  expect(evidence.map(({ resendTurn }) => resendTurn)).toEqual([
    false,
    false,
    false,
    true,
    true,
    false,
    false,
  ]);
  expect(evidence.map(({ userMessages }) => userMessages)).toEqual([1, 1, 1, 2, 2, 2, 0]);
  expect(JSON.stringify(evidence)).not.toContain(prompt);
});

test("keeps below-limit and exact-limit scenario output in full", () => {
  const exact = "e".repeat(FAILURE_OUTPUT_TAIL_CHARS);
  expect(scenarioFailureOutput("short", exact)).toBe(
    `--- stdout ---\nshort\n--- stderr ---\n${exact}`,
  );
});

test("truncates each scenario stream independently and reports how much it dropped", () => {
  const limit = FAILURE_OUTPUT_TAIL_CHARS;
  const stdoutTail = "o".repeat(limit);
  const stderrTail = "e".repeat(limit);
  expect(scenarioFailureOutput(`drop${stdoutTail}`, `discard${stderrTail}`)).toBe(
    `--- stdout (last ${limit} of ${limit + 4} characters; 4 dropped) ---\n${stdoutTail}\n` +
      `--- stderr (last ${limit} of ${limit + 7} characters; 7 dropped) ---\n${stderrTail}`,
  );
});
