import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { FullResult, Reporter, TestResult } from "@playwright/test/reporter";

/** Authenticated failures can carry request headers. Publish only fixed statuses and counts. */
export default class InteractionTimingReporter implements Reporter {
  private readonly counts = { passed: 0, failed: 0, timedOut: 0, skipped: 0, interrupted: 0 };

  constructor(private readonly options: { outputFile: string }) {}

  printsToStdio(): boolean {
    return true;
  }

  onTestEnd(_test: unknown, result: TestResult): void {
    this.counts[result.status]++;
  }

  async onEnd(result: FullResult): Promise<void> {
    const report = { status: result.status, counts: this.counts };
    await mkdir(path.dirname(this.options.outputFile), { recursive: true });
    await writeFile(this.options.outputFile, JSON.stringify(report) + "\n");
    console.log(`[interaction-timing] Playwright: ${JSON.stringify(report)}`);
  }
}
