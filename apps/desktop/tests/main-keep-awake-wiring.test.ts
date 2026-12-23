import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Importing all of main would create windows and host services, so these read
// its source and run only the composition call.
const source = readFileSync(new URL("../electron/main.ts", import.meta.url), "utf8");

/** The text from `open` to the first `close` after it. */
function block(open: string, close: string): string {
  const start = source.indexOf(open);
  expect(start, open).toBeGreaterThan(-1);
  const end = source.indexOf(close, start);
  expect(end, close).toBeGreaterThan(start);
  return source.slice(start, end + close.length);
}

test("main builds the keep-awake switch over Electron's own blocker and every window", () => {
  const app = {};
  const powerSaveBlocker = {};
  const windows = [{}, {}];
  let options: Record<string, unknown> = {};
  new Function(
    "createDesktopKeepAwake",
    "app",
    "powerSaveBlocker",
    "BrowserWindow",
    block("const keepAwake = createDesktopKeepAwake({", "\n});"),
  )(
    (given: Record<string, unknown>) => {
      options = given;
    },
    app,
    powerSaveBlocker,
    { getAllWindows: () => windows },
  );
  expect(Object.keys(options).sort()).toEqual(["app", "powerSaveBlocker", "windows"]);
  expect(options.app).toBe(app);
  expect(options.powerSaveBlocker).toBe(powerSaveBlocker);
  expect((options.windows as () => unknown)()).toBe(windows);
});

test("main hands the switch to its IPC handlers", () => {
  expect(block("  registerMainIpc({", "\n  });")).toMatch(/^ {4}keepAwake,$/m);
});

test("main restores the saved choice once windows can ask, before the first one opens", () => {
  const startup = block("async function startApplication()", "\n}\n");
  const position = (line: RegExp) => {
    const found = startup.search(line);
    expect(found, String(line)).toBeGreaterThan(-1);
    return found;
  };
  const registered = position(/^ {2}registerIpc\(\);$/m);
  const restored = position(/^ {2}void keepAwake\.restore\(\);$/m);
  const firstWindow = position(/^ {4}pendingWindow = await openStartupWindow</m);
  expect(restored).toBeGreaterThan(registered);
  expect(firstWindow).toBeGreaterThan(restored);
});
