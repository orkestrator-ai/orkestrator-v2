import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { firewallFailureReason } from "./firewall-failure.js";

const FETCH = "ERROR: Failed to fetch GitHub IP ranges";

describe("firewall failure reasons", () => {
  test("a spent hourly limit says so and when to try again, rounded up to the minute", () => {
    expect(
      firewallFailureReason(
        `Processing GitHub IPs...\n${FETCH}: hourly limit used up, resets 2026-12-30T14:04:01Z\n`,
      ),
    ).toBe(
      "GitHub's hourly limit for calls without a sign-in is used up, so its address ranges could not be fetched. Try again after 2026-12-30 14:05 UTC, when the limit resets.",
    );
    expect(firewallFailureReason(`${FETCH}: hourly limit used up\n`)).toContain(
      "GitHub did not say when it resets; try again in an hour.",
    );
  });

  test("an older image's bare line is read with curl's status, and claims no more than it shows", () => {
    const curl = "curl: (22) The requested URL returned error: 403\n";
    expect(firewallFailureReason(`${FETCH}\n`, curl)).toContain("is probably used up");
    expect(firewallFailureReason(`${FETCH}\n`)).toContain("could not be fetched");
  });

  test("the last known line wins, and stderr only stands in for a missing cause", () => {
    const generic = "ERROR: Firewall setup command failed at line 12\n";
    expect(firewallFailureReason(`${FETCH}: GitHub answered HTTP 503\n`, generic)).toContain(
      "HTTP 503",
    );
    expect(firewallFailureReason("Fetching...\n", generic)).toContain("A firewall command failed");
  });

  test("the log's own text is never passed on", () => {
    expect(firewallFailureReason("ERROR: token=fixture-secret at 203.0.113.9\n")).toBeNull();
    const reason = firewallFailureReason(
      "ERROR: Firewall verification failed - was able to reach https://private.example\n",
    );
    expect(reason).toContain("not blocking");
    expect(reason).not.toContain("private.example");
    expect(firewallFailureReason("")).toBeNull();
  });

  test("every line that ends a firewall boot has a reason", () => {
    const docker = path.resolve(import.meta.dir, "../../../../../docker");
    const lines = ["init-firewall.sh", "network-policy-entrypoint.sh"]
      .flatMap((name) => [
        ...readFileSync(path.join(docker, name), "utf8").matchAll(
          /echo "((?:ERROR: |Invalid )[^"]*)"/g,
        ),
      ])
      .map((match) => match[1]!.replace("$1", "12"))
      // Followed by the fetch's own final line, which names the cause.
      .filter((line) => line !== "ERROR: GitHub API response missing required fields");
    expect(lines.length).toBeGreaterThan(12);
    expect(lines.filter((line) => firewallFailureReason(line) === null)).toEqual([]);
  });
});
