import { runCommand } from "../shell.js";

/**
 * Why a container's firewall refused, read from that container's own log.
 *
 * `docker/init-firewall.sh` ends a failed boot with one `ERROR:` line. Each
 * known line is answered with a fixed sentence and what to do; the log's own
 * text is never passed on, because it can name domains and addresses, so an
 * unknown line gives no reason. Reading the log rather than the firewall
 * report also covers containers of images built before this module.
 */

const LOG_TAIL_LINES = 200;
/** The log driver may store the last line just after the report was seen. */
const LOG_SETTLE_MS = 250;

/** `2026-12-30 14:05 UTC`, rounded up so that the limit has reset by then. */
function minuteAfter(iso: string): string | null {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const rounded = new Date(Math.ceil(at / 60_000) * 60_000).toISOString();
  return `${rounded.slice(0, 10)} ${rounded.slice(11, 16)} UTC`;
}

function limitUsedUp(resetsAt: string | undefined): string {
  const after = resetsAt ? minuteAfter(resetsAt) : null;
  return `GitHub's hourly limit for calls without a sign-in is used up, so its address ranges could not be fetched. ${
    after
      ? `Try again after ${after}, when the limit resets.`
      : "GitHub did not say when it resets; try again in an hour."
  }`;
}

const RANGES = String.raw`^ERROR: Failed to fetch GitHub IP ranges`;
const VERIFICATION = String.raw`^ERROR: Firewall verification failed - `;

const REASONS: readonly (readonly [RegExp, (match: RegExpExecArray) => string])[] = [
  [
    new RegExp(
      String.raw`${RANGES}: hourly limit used up(?:, resets (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z))?$`,
    ),
    (match) => limitUsedUp(match[1]),
  ],
  [
    new RegExp(`${RANGES}: GitHub answered HTTP (\\d{3})$`),
    (match) =>
      `GitHub answered HTTP ${match[1]} when asked for its address ranges. Retry in a few minutes.`,
  ],
  [
    new RegExp(`${RANGES}: the answer was `),
    () => "GitHub's answer was not a usable list of address ranges. Retry in a few minutes.",
  ],
  [
    new RegExp(
      `(?:${RANGES}: api\\.github\\.com did not resolve$|${VERIFICATION}api\\.github\\.com did not resolve)`,
    ),
    () => "api.github.com could not be looked up. Check this machine's DNS, then retry.",
  ],
  [
    new RegExp(RANGES),
    () =>
      "GitHub's address ranges could not be fetched. Check this machine's internet connection, then retry.",
  ],
  [
    /^ERROR: IPv6 is configured but ip6tables is unavailable$/,
    () => "The container has an IPv6 address, and Docker's host cannot filter IPv6.",
  ],
  [
    /^ERROR: (?:the name-check daemon did not start|no address to redirect to for the name checks)$/,
    () => "The gateway's name checks did not start. Retry the start.",
  ],
  [
    /^ERROR: Failed to detect host IP$/,
    () => "The gateway found no network route. Restart Docker's network or retry the start.",
  ],
  [
    /^ERROR: \d+ allowed domains exceed the limit of (\d+)$/,
    (match) =>
      `The environment allows more than ${match[1]} domains. Remove some in its network settings, then rebuild it.`,
  ],
  [
    new RegExp(`${VERIFICATION}unable to reach https://github\\.com$`),
    () => "github.com could not be reached. Check this machine's internet connection, then retry.",
  ],
  [
    // The check gave no answer either way: no evidence that anything got through.
    new RegExp(
      `${VERIFICATION}the (?:blocked-host probe did not record a valid status|name-check probe did not finish|DNS check gave no result \\(.*\\))$`,
    ),
    () => "The firewall's own check did not finish. Retry the start.",
  ],
  [
    // No answer is not a wrong answer. An image from before this line reports
    // both as a name DNS did not refuse, which stays with the leaks below.
    new RegExp(`${VERIFICATION}the name checks gave no answer to `),
    () =>
      "The gateway's name checks did not answer, so the firewall could not be checked. Retry the start.",
  ],
  [
    new RegExp(VERIFICATION),
    () =>
      "The firewall's own check found that it was not blocking as it should. Retry the start; if it fails again, rebuild the environment.",
  ],
  [
    /^ERROR: Firewall setup command failed at line \d+$/,
    () => "A firewall command failed. Check the container's logs, then retry.",
  ],
  [
    /^Invalid (?:network policy port list|network mode|network policy version|egress enforcement|root-owned network policy)$/,
    () => "The container's recorded network policy is not valid. Rebuild the environment.",
  ],
];

/** The last failure this log names, as a sentence safe to show; null when none is known. */
export function firewallFailureReason(stdout: string, stderr = ""): string | null {
  // An image from before the cause was in the line: curl named only the status.
  const refused = /^curl: \(22\) .*\b(403|429)\s*$/m.exec(stderr || stdout)?.[1];
  // stdout first: stderr's generic lines only stand in for a missing cause.
  for (const text of [stdout, stderr]) {
    for (const raw of text.split("\n").reverse()) {
      const line = raw.trim();
      if (refused && line === "ERROR: Failed to fetch GitHub IP ranges") {
        return `GitHub refused to give its address ranges (HTTP ${refused}). Its hourly limit for calls without a sign-in is probably used up; try again in an hour.`;
      }
      for (const [pattern, sentence] of REASONS) {
        const match = pattern.exec(line);
        if (match) return sentence(match);
      }
    }
  }
  return null;
}

/**
 * Reads the reason from the log a container wrote since `startedAt` (Docker's
 * `State.StartedAt`), so an earlier boot's failure is never reported as this
 * one's. Null when the log names none or cannot be read; never throws.
 */
export async function readFirewallFailure(
  containerId: string,
  startedAt: string,
): Promise<string | null> {
  if (!/^\d{4}-\d{2}-\d{2}T/.test(startedAt) || startedAt.startsWith("0001-")) return null;
  for (const last of [false, true]) {
    try {
      const { stdout, stderr } = await runCommand(
        "docker",
        ["logs", "--since", startedAt, "--tail", String(LOG_TAIL_LINES), containerId],
        { timeoutMs: 10_000 },
      );
      const reason = firewallFailureReason(stdout, stderr);
      if (reason) return reason;
    } catch {
      return null;
    }
    if (!last) await new Promise((resolve) => setTimeout(resolve, LOG_SETTLE_MS));
  }
  return null;
}
