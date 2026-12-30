/**
 * A machine can have WebKit installed and still lack the libraries it needs.
 * The engine cases then run from a prepared copy, or fail naming the libraries
 * and the command that supplies them. No browser is started here; the engine
 * parts themselves start the real one.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  launchWebkit,
  missingHostLibraries,
  prepareWebkitLibraries,
  WEBKIT_LIBRARIES_COMMAND,
} from "./webkit-host-libraries-test-support.js";

/** Playwright's refusal where it knows the Ubuntu packages, as printed on Arch. */
const PACKAGES_REFUSAL = `_wrapApiCall: 
╔══════════════════════════════════════════════════════╗
║ Host system is missing dependencies to run browsers. ║
║ Please install them with the following command:      ║
║                                                      ║
║     sudo npx playwright install-deps                 ║
║                                                      ║
║ Alternatively, use apt:                              ║
║     sudo apt-get install libicu74\\                   ║
║         libxml2                                      ║
║                                                      ║
║ <3 Playwright Team                                   ║
╚══════════════════════════════════════════════════════╝`;

/** Its refusal where it does not. */
const LIBRARIES_REFUSAL = `
╔══════════════════════════════════════════════════════╗
║ Host system is missing dependencies to run browsers. ║
║ Missing libraries:                                   ║
║     libicudata.so.74                                 ║
║     libxml2.so.2                                     ║
╚══════════════════════════════════════════════════════╝`;

const INSTALLED = "/shared/webkit-1/pw_run.sh";
let directory = "";

afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = "";
});

/** A prepared browsers directory holding the same revision. */
function preparedCopy(): string {
  directory = mkdtempSync(path.join(tmpdir(), "webkit-libraries-"));
  mkdirSync(path.join(directory, "webkit-1"));
  writeFileSync(path.join(directory, "webkit-1", "pw_run.sh"), "");
  return directory;
}

/** Launches record what they were asked to start; the installed build is refused. */
function refusing(message: string) {
  const launches: Array<string | undefined> = [];
  const launch = async (executablePath?: string) => {
    launches.push(executablePath);
    if (!executablePath) throw new Error(message);
    return `browser from ${executablePath}`;
  };
  return { launches, launch };
}

describe("WebKit on a machine without its libraries", () => {
  test("reads the missing packages or libraries out of Playwright's refusal", () => {
    expect(missingHostLibraries(new Error(PACKAGES_REFUSAL))).toEqual(["libicu74", "libxml2"]);
    expect(missingHostLibraries(new Error(LIBRARIES_REFUSAL))).toEqual([
      "libicudata.so.74",
      "libxml2.so.2",
    ]);
    expect(missingHostLibraries(new Error("Target page has been closed"))).toBeNull();
  });

  test("starts the installed build when it can, without preparing anything", async () => {
    let prepared = 0;
    const browser = await launchWebkit({
      executablePath: INSTALLED,
      launch: async (executablePath) => executablePath ?? "installed",
      prepare: async () => {
        prepared += 1;
        return "/unused";
      },
    });
    expect({ browser, prepared }).toEqual({ browser: "installed", prepared: 0 });
  });

  test("runs from the prepared copy, and says so", async () => {
    const copy = preparedCopy();
    const { launches, launch } = refusing(PACKAGES_REFUSAL);
    const log: string[] = [];
    await launchWebkit({
      executablePath: INSTALLED,
      launch,
      prepare: async () => copy,
      log: (message) => log.push(message),
    });
    expect(launches).toEqual([undefined, path.join(copy, "webkit-1", "pw_run.sh")]);
    expect(log.join("\n")).toContain("lacks libicu74, libxml2");
  });

  test("fails with the libraries, the reason and the command when no copy can be made", async () => {
    const { launches, launch } = refusing(LIBRARIES_REFUSAL);
    const failure = await launchWebkit({
      executablePath: INSTALLED,
      launch,
      prepare: async () => {
        throw new Error("could not download a verified libicu74");
      },
      log: () => {},
    }).then(
      () => "",
      (error: Error) => error.message,
    );
    expect(failure).toContain("this machine lacks libicudata.so.74, libxml2.so.2");
    expect(failure).toContain("could not download a verified libicu74");
    expect(failure).toContain(WEBKIT_LIBRARIES_COMMAND);
    expect(launches).toEqual([undefined]);
  });

  test("a launch that fails for any other reason is reported unchanged", async () => {
    const { launch } = refusing("Timeout 60000ms exceeded");
    await expect(
      launchWebkit({
        executablePath: INSTALLED,
        launch,
        prepare: async () => preparedCopy(),
        log: () => {},
      }),
    ).rejects.toThrow(/^Timeout 60000ms exceeded$/);
  });

  test("a preparation that fails or stalls reports what it last said", async () => {
    await expect(
      prepareWebkitLibraries(30_000, ["-e", "console.error('no such mirror'); process.exit(1)"]),
    ).rejects.toThrow("no such mirror");
    const spoken = path.join(preparedCopy(), "spoken");
    const hasSpoken = async () => {
      while (!existsSync(spoken)) await Bun.sleep(10);
    };
    // Stopped once the script has spoken, however slowly it started.
    await expect(
      prepareWebkitLibraries(
        30_000,
        [
          "-e",
          `const fs = require("fs"); fs.writeSync(2, "copying"); fs.writeFileSync(${JSON.stringify(spoken)}, ""); setInterval(() => {}, 1000)`,
        ],
        hasSpoken(),
      ),
    ).rejects.toThrow(/did not finish within 30 s; it last said: copying$/);
  }, 60_000);
});
