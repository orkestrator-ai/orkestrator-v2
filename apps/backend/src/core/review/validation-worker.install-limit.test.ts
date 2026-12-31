import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { installReport, NOISY_STEP, SYSTEM_SHELLS } from "./package-install-test-support.js";
import { cleanupReviewValidationFixtures } from "./validation-worker-test-support.js";

// A real install against a real time limit, which a busy host could use up before
// the slow command starts. This file is therefore in the slow tier, by its name;
// everything else about installs is in package-install.test.ts.

afterEach(cleanupReviewValidationFixtures);

for (const shell of SYSTEM_SHELLS) {
  test.skipIf(!existsSync(shell))(
    `${shell} names the setup command that took too long, whatever the commands print`,
    async () => {
      const steps = [NOISY_STEP, NOISY_STEP, `${NOISY_STEP}; sleep 60`, "true"];
      expect(await installReport(shell, steps, 5_000)).toContain(
        "setup command 3 of 4 did not finish within 5 seconds.",
      );
    },
    60_000,
  );
}
