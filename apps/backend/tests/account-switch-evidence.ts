import { USAGE_LIMIT_RESEND_MARKER } from "@orkestrator/protocol/agent-account-auto-switch";

import type { ModelCall, StackEvidence } from "./account-switch-stack";

const WORKFLOW_RESEND_WORDS = "weekly usage limit ran out, and this session has moved";

function resendKind(prompt: string | undefined): "resend-marker" | "workflow-resend" | undefined {
  if (prompt?.includes(USAGE_LIMIT_RESEND_MARKER)) return "resend-marker";
  if (prompt?.includes(WORKFLOW_RESEND_WORDS)) return "workflow-resend";
}

export function isResendTurn(call: ModelCall): boolean {
  return resendKind(call.userTexts.at(-1)) !== undefined;
}

function lastUserKind(
  call: ModelCall,
  previouslyRefused: ReadonlySet<string>,
): StackEvidence["calls"][number]["lastUser"] {
  const prompt = call.userTexts.at(-1);
  if (prompt === undefined) return "none";
  if (call.refused) return "refused";
  return resendKind(prompt) ?? (previouslyRefused.has(prompt) ? "stopped-prompt" : "other");
}

export function summarizeModelCalls(calls: readonly ModelCall[]): StackEvidence["calls"] {
  const refusedPrompts = calls.flatMap((call) => (call.refused && call.userTexts.at(-1)) || []);
  const previouslyRefused = new Set<string>();
  return calls.map((call) => {
    const lastUser = lastUserKind(call, previouslyRefused);
    const prompt = call.userTexts.at(-1);
    if (call.refused && prompt !== undefined) previouslyRefused.add(prompt);
    return {
      account: call.account,
      refused: call.refused,
      resendTurn: isResendTurn(call),
      // One copy can come from the transcript; two indicate duplicate delivery.
      stoppedPromptCopies: Math.max(
        0,
        ...refusedPrompts.map(
          (text) => call.userTexts.filter((message) => message === text).length,
        ),
      ),
      plan: prompt?.includes("You are in Orkestrator plan mode") === true,
      lastUser,
      userMessages: call.userTexts.length,
    };
  });
}

/**
 * How much of each host stream a failure keeps. A single 4,000-character tail
 * of stdout and stderr joined was too little to show why a reviewer's resend
 * never reached the model (flakes 9967 and 9968), so each stream now keeps
 * its own, still bounded, tail.
 */
export const FAILURE_OUTPUT_TAIL_CHARS = 24_000;

/** The bounded tails a failed scenario reports, one per stream, labelled. */
export function scenarioFailureOutput(stdout: string, stderr: string): string {
  const tail = (label: string, text: string) => {
    if (text.length <= FAILURE_OUTPUT_TAIL_CHARS) return `--- ${label} ---\n${text}`;
    const dropped = text.length - FAILURE_OUTPUT_TAIL_CHARS;
    return `--- ${label} (last ${FAILURE_OUTPUT_TAIL_CHARS} of ${text.length} characters; ${dropped} dropped) ---\n${text.slice(-FAILURE_OUTPUT_TAIL_CHARS)}`;
  };
  return `${tail("stdout", stdout)}\n${tail("stderr", stderr)}`;
}
