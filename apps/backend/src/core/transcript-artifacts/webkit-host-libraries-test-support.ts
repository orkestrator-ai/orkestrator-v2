/**
 * Launches WebKit for the engine qualification on a machine that lacks the
 * libraries Playwright's build needs (a Linux distribution Playwright does not
 * support, such as Arch).
 *
 * There an installed WebKit refuses to start, so merely installing it used to
 * turn skipped cases into unexplained failures. The cases now run for real from
 * the private copy `scripts/playwright-webkit-host-libs.ts` prepares, which is
 * made on first use. When no copy can be made, the failure names the missing
 * libraries and the command that supplies them; it is never a skip.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const REPOSITORY_ROOT = path.resolve(import.meta.dir, "../../../../..");

/** What a person runs to supply the libraries; also what this module runs itself. */
export const WEBKIT_LIBRARIES_COMMAND = "mise run test:preview:webkit-libs";

/** How long one WebKit launch may take; the same bound the other engines have. */
export const WEBKIT_LAUNCH_TIMEOUT_MS = 60_000;

/** How long making the copy may take: about 25 MB of downloads the first time, then under a second. */
export const WEBKIT_PREPARE_TIMEOUT_MS = 240_000;

/** A refused launch, the preparation and the launch from the copy. */
export const WEBKIT_HOOK_TIMEOUT_MS =
  2 * WEBKIT_LAUNCH_TIMEOUT_MS + WEBKIT_PREPARE_TIMEOUT_MS + 15_000;

/**
 * What Playwright says is missing when it refuses to start a browser, or `null`
 * when `error` is about something else. It names either the libraries or, where
 * it knows them, the Ubuntu packages that hold them.
 */
export function missingHostLibraries(error: unknown): string[] | null {
  const text = error instanceof Error ? error.message : String(error);
  if (!text.includes("Host system is missing dependencies")) return null;
  // Playwright draws a box around the message.
  const plain = text.replace(/[║╔╗╚╝═]/g, " ");
  const listed =
    /Missing libraries:\s*([\s\S]*)$/.exec(plain)?.[1] ??
    /apt-get install((?:[^\n]*\\\s*\n)*[^\n]*)/.exec(plain)?.[1] ??
    "";
  return listed.split(/[\s\\]+/).filter(Boolean);
}

/** Runs the preparation script and returns the browsers directory it prepared. */
export function prepareWebkitLibraries(
  timeoutMs = WEBKIT_PREPARE_TIMEOUT_MS,
  command: readonly string[] = [
    path.join(REPOSITORY_ROOT, "scripts/playwright-webkit-host-libs.ts"),
    "--print-path",
    // The caller launches it next.
    "--no-launch-check",
  ],
  /** Stops the script early, as the limit does, so a test need not wait for the limit. */
  stopWhen?: Promise<unknown>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, command, {
      cwd: REPOSITORY_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    // SIGTERM, so the script gives up its lock and partial copy.
    const stop = () => {
      timedOut = true;
      child.kill("SIGTERM");
    };
    const timer = setTimeout(stop, timeoutMs);
    void stopWhen?.then(stop);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const directory = stdout.trim();
      if (code === 0 && directory) return resolve(directory);
      const said = stderr.trim();
      reject(
        new Error(
          timedOut
            ? `it did not finish within ${timeoutMs / 1000} s; it last said: ${said || "nothing"}`
            : said || `it exited with code ${code}`,
        ),
      );
    });
  });
}

function unavailable(missing: readonly string[], reason: unknown): Error {
  return new Error(
    `WebKit is installed but cannot start: this machine lacks ${
      missing.join(", ") || "libraries it needs"
    }.\n` +
      `A copy with those libraries could not be used: ${
        reason instanceof Error ? reason.message : String(reason)
      }\n` +
      `To supply them, run \`${WEBKIT_LIBRARIES_COMMAND}\` (Linux x64, changes nothing system-wide) ` +
      "and run this test again. On Ubuntu or Debian, `bunx playwright install-deps webkit` installs them instead.",
    { cause: reason },
  );
}

/**
 * Launches WebKit with `launch`, from the installed build or, when this machine
 * lacks its libraries, from the prepared copy. Any other launch failure is
 * thrown unchanged.
 */
export async function launchWebkit<T>(options: {
  /** The installed build's executable, as Playwright names it. */
  executablePath: string;
  /** Launches the installed build, or `executablePath` when given. */
  launch: (executablePath?: string) => Promise<T>;
  prepare?: () => Promise<string>;
  log?: (message: string) => void;
}): Promise<T> {
  const { executablePath, launch, prepare = prepareWebkitLibraries } = options;
  const log =
    options.log ??
    ((message: string) => void process.stderr.write(`[content-server.engines] ${message}\n`));
  try {
    return await launch();
  } catch (error) {
    const missing = missingHostLibraries(error);
    if (!missing) throw error;
    log(
      `webkit: this machine lacks ${missing.join(", ") || "libraries it needs"}; ` +
        `using a private copy that has them (\`${WEBKIT_LIBRARIES_COMMAND}\`)`,
    );
    try {
      const directory = await prepare();
      // `webkit-<revision>/<launcher>`, laid out as in the shared cache.
      const prepared = path.join(directory, ...executablePath.split(path.sep).slice(-2));
      if (!existsSync(prepared)) throw new Error(`${prepared} does not exist`);
      return await launch(prepared);
    } catch (reason) {
      throw unavailable(missing, reason);
    }
  }
}
