import type { ResultCondition, TimedResult } from "./interaction-timing-probe";
import type { InteractionSample } from "./interaction-timing-reducer";

// MessageShell puts the transcript marker on the rounded user bubble and
// on the left-aligned assistant column.
const MESSAGE_ROWS = '[data-testid="transcript-region"] [data-transcript-item="message"]';

export function submittedUserRow(marker: string): ResultCondition {
  return { selector: `${MESSAGE_ROWS}.rounded-xl`, text: marker };
}

/** The same row while the tab still shows it as a read-only saved preview. */
export function provisionalUserRow(marker: string): ResultCondition {
  return {
    selector: `[data-testid="transcript-region"] [data-chat-message-key] [inert] [data-transcript-item="message"].rounded-xl`,
    text: marker,
  };
}

export function assistantRow(marker: string): string {
  return `${MESSAGE_ROWS}.justify-start:has-text("${marker}")`;
}

export function terminalShown(tabId: string): ResultCondition {
  return {
    selector: `[data-terminal-tab-id="${tabId}"]:not(.opacity-0) .xterm-rows > div`,
    text: terminalMarker(tabId),
  };
}

export function terminalMarker(tabId: string): string {
  return `TIMING-READY-${tabId}`;
}

function displayedDeltas(text: string, total: number): number[] {
  return Array.from(text.matchAll(new RegExp(`step (\\d+) of ${total}:`, "g")), (match) =>
    Number(match[1]),
  );
}

/** Number of the last fixture delta actually present in the assistant row. */
export function displayedDelta(text: string, total: number): number {
  return displayedDeltas(text, total).at(-1) ?? 0;
}

export function hasCompleteStream(text: string, total: number): boolean {
  const steps = displayedDeltas(text, total);
  return steps.length === total && steps.every((step, index) => step === index + 1);
}

export async function collectStreamTyping({
  total,
  readDelta,
  isActive,
  waitForDeltaAfter,
  type,
}: {
  total: number;
  readDelta: () => Promise<number>;
  isActive: () => Promise<boolean>;
  waitForDeltaAfter: (previous: number) => Promise<void>;
  type: () => Promise<TimedResult[]>;
}): Promise<TimedResult[]> {
  await waitForDeltaAfter(0);
  const before = await readDelta();
  if (before <= 0 || before >= total || !(await isActive())) return [];
  const timings = await type();
  if (!(await isActive())) return [];
  // Require visible progress after the final key and an unfinished stream.
  const atEnd = await readDelta();
  await waitForDeltaAfter(atEnd);
  const after = await readDelta();
  return after > atEnd && after < total && (await isActive()) ? timings : [];
}

export function timingSamples(run: number) {
  const samples: InteractionSample[] = [];
  const details: Array<{
    interaction: string;
    run: number;
    eventDurationMs: number | null;
    inputDelayMs: number | null;
  }> = [];
  const counts = new Map<string, number>();

  return {
    samples,
    details,
    record(names: readonly string[], timed: TimedResult, first = false) {
      const durations = first
        ? [
            timed.durationsMs.reduce<number | null>(
              (best, value) =>
                value === null ? best : best === null ? value : Math.min(best, value),
              null,
            ),
          ]
        : timed.durationsMs;
      for (const [index, interaction] of names.entries()) {
        const occurrence = (counts.get(interaction) ?? 0) + 1;
        counts.set(interaction, occurrence);
        samples.push({ interaction, run, occurrence, durationMs: durations[index] ?? null });
        details.push({
          interaction,
          run,
          eventDurationMs: timed.eventDurationMs,
          inputDelayMs: timed.inputDelayMs,
        });
      }
    },
  };
}
