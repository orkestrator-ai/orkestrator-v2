import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DESKTOP_PACKAGE_VERSION } from "../electron/app-version";

const electronDir = new URL("../electron/", import.meta.url);

/**
 * Every value the main-process sources import from "electron", so the stub
 * below keeps resolving when main gains an Electron import.
 */
function electronValueImports(): string[] {
  const names = new Set<string>();
  for (const file of readdirSync(electronDir)) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const source = readFileSync(new URL(file, electronDir), "utf8");
    for (const match of source.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+"electron"/g)) {
      if (match[1]) continue;
      for (const specifier of match[2]!.split(",")) {
        const name = specifier.trim().split(/\s+as\s+/)[0]!;
        if (name && !name.startsWith("type ")) names.add(name);
      }
    }
  }
  return [...names].sort();
}

describe("main process startup switches", () => {
  // The last two columns: whether the launcher asked for hidden windows, and the
  // activation policies main then set. Only an agent-test profile on macOS
  // honours the request.
  for (const [flavor, platform, switches, hidden, policies] of [
    ["agent-test", "darwin", ["use-mock-keychain"], false, []],
    ["agent-test", "darwin", ["use-mock-keychain"], true, ["accessory"]],
    ["agent-test", "linux", [], false, []],
    ["agent-test", "linux", [], true, []],
    ["development", "darwin", [], true, []],
    ["production", "darwin", [], false, []],
  ] as const) {
    test(`${flavor} on ${platform}${hidden ? " asked for hidden windows" : ""} appends its switches during module loading`, () => {
      // Isolate Electron's module mock and process.platform from other suites.
      // Stop at setPath, before logging, locks, backend processes or windows can
      // touch user state. Moving the switch wiring past this boundary must fail.
      const source = `
        import { mock } from "bun:test";
        import net from "node:net";
        // Bun has no native setter. Supply one so startup must actually wrap
        // the shared Socket.prototype, even on runtimes without this API.
        const originalSetter = function () { return this; };
        net.Socket.prototype.setTypeOfService = originalSetter;
        const runtimePath = ${JSON.stringify(fileURLToPath(new URL("../electron/runtime-profile.ts", import.meta.url)))};
        const runtime = await import(runtimePath);
        mock.module(runtimePath, () => ({
          ...runtime,
          runtimeProfileFromEnvironment: () => ({
            flavor: ${JSON.stringify(flavor)},
            electronTitle: "Startup test",
            dataDir: "/isolated-startup-test",
          }),
        }));
        Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
        const calls = [];
        const policies = [];
        let aboutPanel;
        const boundary = new Error("startup boundary");
        mock.module("electron", () => ({
          ...Object.fromEntries(${JSON.stringify(electronValueImports())}.map((name) => [name, {}])),
          app: {
            isPackaged: false,
            getVersion() { return "45.0.0"; },
            setName() {},
            setAboutPanelOptions(options) { aboutPanel = options; },
            setDesktopName() {},
            setActivationPolicy(policy) { policies.push(policy); },
            commandLine: { appendSwitch(name) { calls.push(name); } },
            setPath() { throw boundary; },
            whenReady() { throw new Error("readiness reached before startup boundary"); },
          },
        }));
        let stopped = false;
        const streams = [process.stdout, process.stderr];
        const unguarded = streams.map((stream) => stream.listenerCount("error"));
        try {
          await import(${JSON.stringify(fileURLToPath(new URL("../electron/main.ts", import.meta.url)))});
        } catch (error) {
          if (error !== boundary) throw error;
          stopped = true;
        }
        if (!stopped) throw new Error("startup boundary was not reached");
        const installedSetter = net.Socket.prototype.setTypeOfService;
        if (installedSetter === originalSetter ||
            !installedSetter[Symbol.for("orkestrator.socketTypeOfServiceGuard")]) {
          throw new Error("socket guard was not installed before startup side effects");
        }
        if (streams.some((stream, index) => stream.listenerCount("error") <= unguarded[index])) {
          throw new Error("standard streams were not guarded before startup side effects");
        }
        process.stdout.write(JSON.stringify({ calls, policies, aboutPanel }));
      `;
      const env = { ...process.env };
      delete env.ORKESTRATOR_AGENT_TEST_HIDDEN_WINDOWS;
      if (hidden) env.ORKESTRATOR_AGENT_TEST_HIDDEN_WINDOWS = "1";
      const output = execFileSync(process.execPath, ["--eval", source], {
        cwd: new URL("..", import.meta.url),
        env,
        encoding: "utf8",
        timeout: 20_000,
        maxBuffer: 64 * 1024,
      });
      const result = JSON.parse(output);
      expect(result.calls).toEqual(switches);
      expect(result.policies).toEqual(policies);
      // Set before ready, with the profile's title and the package version,
      // not Electron's own. main.ts runs from source here rather than from
      // the emitted bundle, so only the icon's unpackaged branch is checked;
      // about-panel.test.ts pins the exact paths.
      expect(result.aboutPanel).toMatchObject({
        applicationName: "Startup test",
        applicationVersion: DESKTOP_PACKAGE_VERSION,
        version: DESKTOP_PACKAGE_VERSION,
      });
      expect(result.aboutPanel.iconPath).toEndWith(path.join("electron", "resources", "icon.png"));
    });
  }
});

test("the standard streams are guarded before anything can log to them", () => {
  const source = readFileSync(new URL("main.ts", electronDir), "utf8");
  const guard = source.indexOf("\ninstallStandardStreamGuard();");
  expect(guard).toBeGreaterThan(0);
  expect(source.indexOf("\nconfigureLoggerFromEnvironment(")).toBeGreaterThan(guard);
  expect(source.search(/= createLogger\(/)).toBeGreaterThan(guard);
});

// These are composition-root guards: testing the individual factories cannot
// catch main accidentally giving one the unwrapped Electron constructor.
describe("main hidden-window wiring", () => {
  const source = readFileSync(new URL("main.ts", electronDir), "utf8");

  test("every window factory receives the wrapped constructor", () => {
    const constructors = Array.from(
      source.matchAll(/\bBrowserWindowCtor:\s*(\w+)/g),
      (match) => match[1],
    );
    // Main, dialog host, toolchain progress, platform chooser and startup failure.
    expect(constructors.length).toBeGreaterThanOrEqual(5);
    expect(constructors.every((constructor) => constructor === "WindowCtor")).toBe(true);
    expect(source).not.toMatch(/new\s+BrowserWindow\s*\(/);
    expect(source).toContain(
      "const WindowCtor = hiddenWindows ? hiddenWindowConstructor(BrowserWindow) : BrowserWindow;",
    );
  });

  test("every main window, the startup one included, leaves DevTools to the runtime flavor", () => {
    const mainOptions = Array.from(
      source.matchAll(/createMainWindow\(\{([\s\S]*?)beforeLoad/g),
      (match) => match[1]!,
    );
    // The usual window and the startup window opened while the backend starts.
    expect(mainOptions).toHaveLength(2);
    for (const options of mainOptions) {
      expect(options).toMatch(/BrowserWindowCtor: WindowCtor/);
      expect(options).toMatch(/openDevTools: opensDevToolsForRuntime\(runtimeFlavor\)/);
    }
  });

  test("native dialogs receive the same hidden-mode gate", () => {
    const dialogOptions = source.match(
      /createNativeDialogs<BrowserWindow>\(\{([\s\S]*?)\n\}\);/,
    )?.[1];
    expect(dialogOptions).toBeDefined();
    expect(dialogOptions).toMatch(/\bhiddenWindows,/);
    expect(dialogOptions).toMatch(/BrowserWindowCtor: WindowCtor/);
  });

  test("native dialogs and their host factory share main's quit state", () => {
    // The quit guard itself is unit-tested in native-dialogs.test.ts; this
    // pins that main hands both of them the real quit state and lets the host
    // report its window before it loads (6303, retired).
    const dialogOptions = source.match(
      /createNativeDialogs<BrowserWindow>\(\{([\s\S]*?)\n\}\);/,
    )?.[1];
    expect(dialogOptions).toBeDefined();
    expect(dialogOptions).toMatch(/^  quitting: quitReopen\.isQuitting,$/m);
    const factory = dialogOptions?.match(
      /createHostWindow: quitGuardedHostWindowFactory<BrowserWindow>\(\{([\s\S]*?)\n {2}\}\),/,
    )?.[1];
    expect(factory).toBeDefined();
    expect(factory).toMatch(/whenReady: \(\) => app\.whenReady\(\),/);
    expect(factory).toMatch(/quitting: quitReopen\.isQuitting,/);
    expect(factory).toMatch(/createDialogHostWindow\(\{[^}]*\bonCreated\b[^}]*\}\)/);
  });
});
