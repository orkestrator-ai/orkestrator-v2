import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../electron/main.ts", import.meta.url), "utf8");

test("main leaves for a running installer before it logs, locks or starts anything", () => {
  const start = source.indexOf("const macUpdateInstall =");
  const line = "if (macUpdateInstall?.yieldToInstall()) app.exit(0);";
  const end = source.indexOf(line) + line.length;
  expect(start).toBeGreaterThan(source.indexOf("app.setPath("));
  expect(end).toBeGreaterThan(start);
  for (const later of ["registerSchemesAsPrivileged(", "= claimDesktopLogging("]) {
    expect(source.indexOf(later)).toBeGreaterThan(end);
  }
  // Runs the actual lines: importing all of main would start host services.
  const run = new Function(
    "autoUpdateSupported",
    "createDesktopMacInstall",
    "app",
    "productName",
    source.slice(start, end),
  );
  const exits = (supported: boolean, installing: boolean) => {
    const codes: number[] = [];
    run(
      () => supported,
      () => ({ yieldToInstall: () => installing }),
      { exit: (code: number) => codes.push(code) },
      "Example",
    );
    return codes;
  };
  expect(exits(true, true)).toEqual([0]);
  expect(exits(true, false)).toEqual([]);
  // A development or test build has no updater, so it never looks for an installer.
  expect(exits(false, true)).toEqual([]);
});

test("main records an update for the installer only once Squirrel.Mac has accepted it", () => {
  const staged = source.indexOf(
    'nativeUpdater.on("update-downloaded", () => macUpdateInstall.recordStaged())',
  );
  // electron-updater listens from its creation, and quits in a listener it adds
  // on Restart Now: this one has to run between the two.
  expect(staged).toBeGreaterThan(source.indexOf("autoUpdate = createAutoUpdateController("));
  expect(source.indexOf("autoUpdate.start();")).toBeGreaterThan(staged);
});

test("main announces the install when it quits, and reports a failed one when it starts", () => {
  expect(source).toContain('app.on("will-quit", () => macUpdateInstall?.announceQuit());');
  expect(source).toContain('powerMonitor.on("shutdown", () => macUpdateInstall.stayQuiet())');
  expect(source).toContain("{ macInstall: macUpdateInstall }");
  expect(source).toContain("{ installAdvice: macInstallAdvice(productName) }");
  expect(source).toMatch(/autoUpdate\.start\(\);[\s\S]{0,200}autoUpdate\.reportFailedInstall\(\)/);
});
