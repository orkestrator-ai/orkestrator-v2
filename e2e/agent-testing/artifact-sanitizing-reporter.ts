import type { FullConfig, Reporter, TestCase, TestResult } from "@playwright/test/reporter";
import { sanitizeRunArtifacts, type ArtifactSuite } from "./global-teardown";
import { networkChurnReport } from "./network-churn-report";
import { stepTimesReport } from "./step-times-report";

/**
 * Redacts the suite's artifacts once every reporter has written its output.
 *
 * Global teardown runs before reporters finish, so it never sees the JSON
 * reporter's `results.json`, whose error call logs carry the gateway cookie of
 * a request that failed (a backend that went away mid-test, for example).
 * `onExit` runs after every reporter's `onEnd`. List this reporter last.
 *
 * It also says where each failed case spent its time, as soon as the case ends.
 */
export default class ArtifactSanitizingReporter implements Reporter {
  private readonly suite: ArtifactSuite;

  constructor(options: { suite?: ArtifactSuite } = {}) {
    this.suite = options.suite ?? "browser";
  }

  printsToStdio(): boolean {
    return false;
  }

  private artifactsDirectory = "";

  onBegin(config: FullConfig): void {
    this.artifactsDirectory = config.projects[0]?.outputDir ?? "";
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const report = stepTimesReport(test, result);
    if (report) console.log(`\n${report}`);
  }

  async onExit(): Promise<void> {
    await sanitizeRunArtifacts(this.suite);
    const report = this.artifactsDirectory ? networkChurnReport(this.artifactsDirectory) : null;
    if (report) console.log(report);
  }
}
