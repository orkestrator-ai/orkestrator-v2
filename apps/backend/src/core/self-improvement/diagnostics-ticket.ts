/**
 * The ticket text for a new diagnostics signal. The reader may not know the
 * code, so the ticket opens with what happened and what it costs someone
 * using the app (`explain.ts`), then gives the figures, what each means, and
 * where to start; the target a later run checks closes it.
 *
 * The ticket's `## …` headings are the board's own sections
 * (`@orkestrator/protocol/ticket-sections`): text before the first heading is
 * the summary.
 */
import type { DigestRecord, DigestSignal } from "./ledger.js";
import { IMPROVED_RATIO } from "./ledger.js";
import { diagnosticLiteral, explainSignal } from "./explain.js";
import type { SignalCategory } from "./signals.js";

const CATEGORY_NOUN: Readonly<Record<SignalCategory, string>> = {
  crash: "A crash",
  data: "A problem with saved data",
  error: "An error",
  fault: "A repeating fault",
  performance: "A slowdown",
  resource: "High resource use",
  warning: "A warning",
  insight: "A theme",
};

function formatValue(value: number | null, unit: string): string {
  return value === null ? "–" : `${value} ${unit}`.trim();
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function day(at: string | null): string | null {
  return at ? at.slice(0, 10) : null;
}

function rounded(value: number): number {
  return Math.round(value * 10) / 10;
}

function formatWindow(days: number): string {
  return days < 1 ? plural(rounded(days * 24), "hour") : plural(rounded(days), "day");
}

export function ticketFor(
  signal: DigestSignal,
  digest: DigestRecord,
): { title: string; description: string; criteria: string } {
  const explanation = explainSignal(signal);
  const versions = Object.entries(signal.versions)
    .map(([version, slice]) => `${version}: ${slice.value ?? slice.count}`)
    .join(", ");
  const machines = typeof signal.evidence.machines === "string" ? signal.evidence.machines : null;
  const target = `at most ${Math.round(signal.measure.value * IMPROVED_RATIO * 1000) / 1000} ${signal.measure.unit}`;
  const last = day(signal.lastAt);
  const first = day(signal.firstAt);
  const window = formatWindow(digest.window.days);
  const signature = diagnosticLiteral(signal.signature);
  const howOften =
    signal.measure.kind === "rate"
      ? `Seen ${plural(signal.count, "time")} on ${plural(signal.activeDays, "day")} over the last ${window} (about ${formatValue(signal.measure.value, signal.measure.unit)})${last ? `, most recently on ${last}` : ""}${machines ? `, on ${machines}` : ""}.`
      : `At worst ${formatValue(signal.measure.value, signal.measure.unit)}, seen ${plural(signal.count, "time")} over the last ${window}${machines ? `, on ${machines}` : ""}.`;

  const description = [
    `${CATEGORY_NOUN[signal.category]} in the app's own diagnostics. ${howOften}`,
    "",
    `Found by self-improvement (Settings → Self-improvement) in digest ${digest.id}, on app ${digest.bundle.appVersion}.`,
    "",
    "## Problem",
    explanation.what,
    "",
    `Why it matters: ${explanation.impact}`,
    "",
    "## Context",
    ...(explanation.background ? ["### Background", explanation.background, ""] : []),
    "### What the app recorded",
    ...explanation.recorded.map((line) => `- ${line}`),
    "",
    "### How often and where",
    `- ${howOften}`,
    first && first !== last ? `- First seen on ${first}.` : null,
    signal.lastAt ? `- Last observed at ${signal.lastAt}.` : null,
    versions ? `- By app version: ${versions}.` : null,
    ...explanation.details.map((line) => `- ${line}`),
    `- Signature: ${signature} (${signal.category}, from the ${signal.source}). Self-improvement tracks the problem by this name.`,
    "",
    "### Where to start",
    ...explanation.lookFirst.map((line) => `- ${line}`),
    "- The diagnostics say what happened, where and how often, not why. Reproduce it before changing code (docs/development/testing-guide.md, Reproduce before fixing).",
    "",
    "## Notes",
    "When this ticket is done, the next self-improvement run marks the signal fixed, and later runs check the acceptance criterion on the newer app versions. They comment here with the result.",
  ]
    .filter((line) => line !== null)
    .join("\n");
  const criteria = `On the release that carries the fix, ${signature} is ${target} over at least a day of use (self-improvement checks this).`;
  return { title: explanation.title.slice(0, 140), description, criteria };
}
