import type { MacInstallFailureReason } from "@orkestrator/protocol/mac-install-failure";

/**
 * Reads what ShipIt, Squirrel.Mac's separate installer process, wrote to
 * `ShipIt_stderr.log`. Its lines are the only record of an install: ShipIt
 * reports nothing to the app, which is not running while it works.
 *
 * Only an error's domain and code leave this module. The rest of an error
 * quotes file paths.
 */

export type MacInstallError = { domain: string; code: number };

/** One run of ShipIt that was asked to install an update. */
export type MacInstallAttempt = {
  pid: number;
  /**
   * `waiting`: for the app to quit. `installing`: from the first copied file
   * until it reports an outcome, which it never does if it is killed.
   */
  phase: "waiting" | "installing" | "installed" | "failed";
  error: MacInstallError | null;
  reason: MacInstallFailureReason | null;
  /** When the installer reported an error, if it did and the time can be read. */
  failedAt: number | null;
};

const LINE = /^(\S+) (\S+) ShipIt\[(\d+):[^\]]*\] (.*)$/;
const ERROR = /Error Domain=([A-Za-z.]{1,64}) Code=(-?\d{1,10})\b/;

function classify(error: MacInstallError | null, text: string): MacInstallFailureReason {
  if (error?.domain === "SQRLInstallerErrorDomain" && error.code === -9) return "app-reopened";
  if (/NSPOSIXErrorDomain Code=28\b|NSCocoaErrorDomain Code=640\b/.test(text)) return "disk-full";
  if (/NSPOSIXErrorDomain Code=(?:1|13|30)\b|NSCocoaErrorDomain Code=(?:513|642)\b/.test(text))
    return "not-permitted";
  if (error?.domain === "SQRLInstallerErrorDomain" && error.code === -8) return "not-permitted";
  if (/NSPOSIXErrorDomain Code=2\b|NSCocoaErrorDomain Code=(?:4|260)\b/.test(text))
    return "update-missing";
  if (error?.domain === "SQRLCodeSignatureErrorDomain") return "not-verified";
  return "unknown";
}

const begun = (pid: number): MacInstallAttempt => ({
  pid,
  phase: "waiting",
  error: null,
  reason: null,
  failedAt: null,
});

/** Every install attempt in `text`, oldest first. Requests to launch the app are not attempts. */
export function parseMacInstallLog(text: string): MacInstallAttempt[] {
  const attempts: MacInstallAttempt[] = [];
  /** The failure whose error may continue on the next, unprefixed lines. */
  let failing: { attempt: MacInstallAttempt; text: string } | null = null;
  const settle = () => {
    if (failing) failing.attempt.reason = classify(failing.attempt.error, failing.text);
    failing = null;
  };
  for (const line of text.split("\n")) {
    const match = LINE.exec(line);
    if (!match) {
      if (failing) failing.text += `\n${line}`;
      continue;
    }
    settle();
    const pid = Number(match[3]);
    const message = match[4]!;
    if (message === "Detected this as an install request") {
      attempts.push(begun(pid));
      continue;
    }
    let attempt = attempts.findLast((candidate) => candidate.pid === pid);
    if (/^(?:Beginning installation|Resuming installation attempt \d+)$/.test(message)) {
      // The request line can lie before the part of the log that was read.
      if (!attempt) attempts.push((attempt = begun(pid)));
      attempt.phase = "installing";
      continue;
    }
    if (!attempt) continue;
    if (message === "Installation completed successfully") {
      attempt.phase = "installed";
    } else if (/^Installation (?:error|cancelled): /.test(message)) {
      const error = ERROR.exec(message);
      attempt.phase = "failed";
      attempt.error = error ? { domain: error[1]!, code: Number(error[2]) } : null;
      // Local time without a zone, which is how a date and time are parsed.
      attempt.failedAt = Date.parse(`${match[1]}T${match[2]}`) || null;
      failing = { attempt, text: message };
    } else if (/^Update bundle .* no longer exists, aborting update$/.test(message)) {
      attempt.phase = "failed";
      attempt.reason = "update-missing";
    } else if (message === "Too many attempts to install, aborting update") {
      // Why the earlier attempts failed says more than how many there were.
      const earlier = attempts.findLast((candidate) => candidate.error !== null);
      attempt.phase = "failed";
      attempt.error = earlier?.error ?? null;
      attempt.reason = earlier?.reason ?? "unknown";
    } else if (
      attempt.phase === "installing" &&
      message.startsWith("On main thread and launching")
    ) {
      // Written before the app is started, and before "completed successfully"
      // on another thread: the app it starts must not see an install under way.
      attempt.phase = "installed";
    }
  }
  settle();
  return attempts;
}

/** The attempt that decided how the installs in `attempts` ended; null when none was made. */
export function lastMadeAttempt(attempts: MacInstallAttempt[]): MacInstallAttempt | null {
  return attempts.findLast((attempt) => attempt.phase !== "waiting") ?? null;
}
