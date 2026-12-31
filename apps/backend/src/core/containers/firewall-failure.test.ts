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

  test("a lookup that failed before the fetch is a DNS problem, not a connection one", () => {
    for (const line of [
      `${FETCH}: api.github.com did not resolve`,
      "ERROR: Firewall verification failed - api.github.com did not resolve through the name checks",
    ]) {
      expect(firewallFailureReason(`${line}\n`), line).toContain("Check this machine's DNS");
    }
  });

  test("a check that gave no answer is not reported as a firewall that let traffic out", () => {
    const verification = "ERROR: Firewall verification failed - ";
    for (const line of [
      "the blocked-host probe did not record a valid status",
      "the name-check probe did not finish",
      "the DNS check gave no result (the reply could not be read)",
      "the DNS check gave no result (dig failed with status 10)",
    ]) {
      expect(firewallFailureReason(`${verification}${line}\n`), line).toBe(
        "The firewall's own check did not finish. Retry the start.",
      );
    }
    expect(
      firewallFailureReason(
        `${verification}the name checks gave no answer to 3 DNS questions (the last: the question was rejected)\n`,
      ),
    ).toBe(
      "The gateway's name checks did not answer, so the firewall could not be checked. Retry the start.",
    );
    for (const line of [
      "was able to reach https://example.com",
      // An image from before the answer was in the line.
      "a name off the allowlist was not refused by DNS",
      "a name off the allowlist was not refused by DNS (it answered NXDOMAIN)",
      "an allowed address accepted a name off the allowlist",
    ]) {
      const reason = firewallFailureReason(`${verification}${line}\n`);
      expect(reason, line).toContain("not blocking");
      expect(reason, line).toContain("Retry the start");
    }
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
    const notFinal = [
      // Each is followed by the fetch's own final line, which names the cause.
      "ERROR: GitHub API response missing required fields",
      "ERROR: Invalid CIDR range in GitHub ranges: $cidr",
      // Only a refresh of a firewall that is already up prints it.
      "ERROR: no GitHub ranges recorded",
    ];
    const printed = ["init-firewall.sh", "network-policy-entrypoint.sh", "firewall-domains.sh"]
      .flatMap((name) => [
        ...readFileSync(path.join(docker, name), "utf8").matchAll(
          /echo "((?:ERROR: |Invalid )[^"]*)"/g,
        ),
      ])
      .map((match) =>
        match[1]!
          .replace("$1", "12")
          .replace("${#ORK_DOMAIN_LIST[@]}", "300")
          .replace("$ORK_MAX_DOMAINS", "256"),
      );
    // An exception that no script prints any more hides nothing; remove it.
    expect(notFinal.filter((line) => !printed.includes(line))).toEqual([]);
    const lines = printed.filter((line) => !notFinal.includes(line));
    expect(lines).toContain("ERROR: 300 allowed domains exceed the limit of 256");
    expect(firewallFailureReason("ERROR: 300 allowed domains exceed the limit of 256")).toContain(
      "allows more than 256 domains",
    );
    expect(lines.length).toBeGreaterThan(13);
    expect(lines.filter((line) => firewallFailureReason(line) === null)).toEqual([]);
  });
});
