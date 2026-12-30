/** Steps kept per test (the oldest go first) and characters kept per step name. */
export const MAX_TIMED_STEPS = 64;
export const MAX_STEP_NAME_LENGTH = 80;

/**
 * Names each await of a test so a deadline miss says which one it was waiting
 * on. Bun's deadline fails the test without settling the body, so the report
 * comes from `onTestFinished`, which still runs then, and stays silent once
 * `passed()` was reached. It holds literal step names and times only: never a
 * command's arguments, output or error text, or a file's contents.
 */
export function createStepTimings(
  write: (report: string) => void = (report) => console.error(report),
  now: () => number = () => performance.now(),
) {
  type Step = { index: number; name: string; startedAt: number; ms?: number; rejected?: boolean };
  const startedAt = now();
  const steps: Step[] = [];
  let started = 0;
  let didPass = false;
  let reported = false;
  return {
    async step<T>(name: string, work: () => Promise<T>): Promise<T> {
      const record: Step = {
        index: ++started,
        name: name.slice(0, MAX_STEP_NAME_LENGTH),
        startedAt: now(),
      };
      steps.push(record);
      if (steps.length > MAX_TIMED_STEPS) steps.shift();
      try {
        return await work();
      } catch (error) {
        record.rejected = true;
        throw error;
      } finally {
        record.ms = now() - record.startedAt;
      }
    },
    passed() {
      didPass = true;
    },
    report() {
      if (didPass || reported) return;
      reported = true;
      const at = now();
      const waiting = steps.filter((step) => step.ms === undefined);
      const lines = steps.map((step) => {
        const state = step.ms === undefined ? "WAITING" : step.rejected ? "rejected" : "ok";
        const ms = Math.round(step.ms ?? at - step.startedAt);
        return `  #${step.index} ${state} ${ms} ms ${step.name}`;
      });
      const summary = waiting.length
        ? `waiting on ${waiting.map((step) => `#${step.index} ${step.name}`).join(", ")}`
        : "no step unfinished";
      const dropped = started - steps.length;
      write(
        [
          `[step timings] test did not pass after ${Math.round(at - startedAt)} ms; ${summary}`,
          ...(dropped > 0 ? [`  (${dropped} earlier steps dropped)`] : []),
          ...lines,
        ].join("\n"),
      );
    },
  };
}
