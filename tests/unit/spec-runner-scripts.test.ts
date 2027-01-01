import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The shell wrappers behind `test:agent:electron` and `test:preview:browser`
 * decide which display and which browser builds the specs get. Every program
 * they could start is a stub here: nothing is launched or downloaded.
 */
const root = path.resolve(import.meta.dir, "..", "..");
let bin: string;
let calls: string;

function stub(name: string, body: string): void {
  writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
}

/** Record the call and the variables the wrappers choose. */
function record(name: string, after = ""): void {
  stub(
    name,
    `echo "${name} $* DISPLAY=\${DISPLAY-unset} WAYLAND=\${WAYLAND_DISPLAY-unset} HINT=\${ELECTRON_OZONE_PLATFORM_HINT-unset} BROWSERS=\${PLAYWRIGHT_BROWSERS_PATH-unset}" >> "$CALLS"\n${after}`,
  );
}

function run(script: string, env: Record<string, string>, args: string[] = []) {
  const result = spawnSync("/bin/bash", [path.join(root, "scripts", script), ...args], {
    env: { PATH: bin, CALLS: calls, ...env },
    encoding: "utf8",
  });
  return { ...result, calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) };
}

beforeEach(() => {
  bin = mkdtempSync(path.join(os.tmpdir(), "ork-spec-runner-"));
  calls = path.join(bin, "calls.txt");
  writeFileSync(calls, "");
  for (const tool of ["env", "dirname"]) symlinkSync(Bun.which(tool)!, path.join(bin, tool));
  record("bunx");
});

afterEach(() => rmSync(bin, { recursive: true, force: true }));

describe("scripts/test-agent-electron.sh", () => {
  const specs = "playwright test --config e2e/agent-testing/playwright.electron.config.ts";
  const electron = (env: Record<string, string>, args: string[] = []) =>
    run("test-agent-electron.sh", env, ["bunx", ...specs.split(" "), ...args]);
  const network = "bun scripts/loopback-network.ts --caller-user --";
  const desktop = {
    DISPLAY: ":0",
    WAYLAND_DISPLAY: "wayland-1",
    ELECTRON_OZONE_PLATFORM_HINT: "wayland",
  };

  beforeEach(() => {
    stub("uname", "echo Linux");
    // The network wrapper: it runs what follows `--`.
    record("bun", 'while [[ "$1" != -- ]]; do shift; done\nshift\nexec "$@"');
    record(
      "xvfb-run",
      'while [[ "$1" == -* ]]; do [[ "$1" == -s ]] && shift; shift; done\nexec "$@"',
    );
  });

  test("a Wayland desktop shell gets a private X display and passes its arguments on", () => {
    const result = electron(desktop, ["--grep", "two words"]);
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([
      `${network} xvfb-run -a -s -screen 0 1280x800x24 bunx ${specs} --grep two words DISPLAY=unset WAYLAND=unset HINT=unset BROWSERS=unset`,
      `xvfb-run -a -s -screen 0 1280x800x24 bunx ${specs} --grep two words DISPLAY=unset WAYLAND=unset HINT=unset BROWSERS=unset`,
      `bunx ${specs} --grep two words DISPLAY=unset WAYLAND=unset HINT=unset BROWSERS=unset`,
    ]);
    expect(result.stderr).toContain("using a private X display");
  });

  test("a shell with no display gets a private X display too", () => {
    const shells: Array<Record<string, string>> = [{}, { DISPLAY: "", WAYLAND_DISPLAY: "" }];
    for (const env of shells) {
      writeFileSync(calls, "");
      const result = electron(env);
      expect(result.status).toBe(0);
      expect(result.calls).toEqual([
        `${network} xvfb-run -a -s -screen 0 1280x800x24 bunx ${specs} DISPLAY=unset WAYLAND=unset HINT=unset BROWSERS=unset`,
        `xvfb-run -a -s -screen 0 1280x800x24 bunx ${specs} DISPLAY=unset WAYLAND=unset HINT=unset BROWSERS=unset`,
        `bunx ${specs} DISPLAY=unset WAYLAND=unset HINT=unset BROWSERS=unset`,
      ]);
      expect(result.stderr).toContain("using a private X display");
    }
  });

  test("a caller's own X display, a requested desktop and a Mac are left alone", () => {
    const direct = (env: Record<string, string>) => electron(env).calls.at(-1);
    expect(direct({ DISPLAY: ":99" })).toBe(
      `bunx ${specs} DISPLAY=:99 WAYLAND=unset HINT=unset BROWSERS=unset`,
    );
    expect(direct({ ...desktop, ORKESTRATOR_AGENT_TEST_ELECTRON_DISPLAY: "desktop" })).toBe(
      `bunx ${specs} DISPLAY=:0 WAYLAND=wayland-1 HINT=wayland BROWSERS=unset`,
    );
    stub("uname", "echo Darwin");
    writeFileSync(calls, "");
    const mac = electron(desktop);
    expect(mac.calls).toEqual([
      `bunx ${specs} DISPLAY=:0 WAYLAND=wayland-1 HINT=wayland BROWSERS=unset`,
    ]);
  });

  test("the container cases and a display on another host keep the host network", () => {
    const isolated = (env: Record<string, string>) =>
      electron(env).calls.some((call) => call.startsWith(network));
    expect(isolated({ DISPLAY: ":99" })).toBe(true);
    writeFileSync(calls, "");
    expect(isolated({ ...desktop, ORKESTRATOR_AGENT_TEST_ELECTRON_CONTAINER: "1" })).toBe(false);
    writeFileSync(calls, "");
    expect(isolated({ DISPLAY: "localhost:10.0" })).toBe(false);
  });

  test("without xvfb-run it says that the desktop is used", () => {
    rmSync(path.join(bin, "xvfb-run"));
    const result = electron(desktop);
    expect(result.stderr).toContain("xvfb-run is not installed");
    expect(result.calls.at(-1)).toBe(
      `bunx ${specs} DISPLAY=:0 WAYLAND=wayland-1 HINT=wayland BROWSERS=unset`,
    );
  });

  test("without xvfb-run or a display it says so and leaves the refusal to the specs", () => {
    rmSync(path.join(bin, "xvfb-run"));
    const result = electron({});
    expect(result.stderr).toContain("this shell has no display");
    expect(result.calls.at(-1)).toBe(
      `bunx ${specs} DISPLAY=unset WAYLAND=unset HINT=unset BROWSERS=unset`,
    );
  });

  test("without a command it starts nothing", () => {
    const result = run("test-agent-electron.sh", desktop);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Usage:");
    expect(result.calls).toEqual([]);
  });
});

describe("scripts/test-preview-browser.sh", () => {
  const specs = "playwright test --config e2e/preview/playwright.preview.config.ts";
  const install = "playwright install --no-remove --no-progress chromium firefox webkit";
  const named = (calls: string[]) =>
    calls.map((call) => call.replace(/ DISPLAY=\S+ WAYLAND=\S+ HINT=\S+/, ""));

  beforeEach(() => {
    stub("uname", 'echo "Linux x86_64"');
    record("bun", "echo /private/browsers");
  });

  test("Linux without apt gets the three engines and the private WebKit directory", () => {
    const result = run("test-preview-browser.sh", {}, ["--project=webkit"]);
    expect(result.status).toBe(0);
    expect(named(result.calls)).toEqual([
      `bunx ${install} BROWSERS=unset`,
      "bun scripts/playwright-webkit-host-libs.ts --print-path BROWSERS=unset",
      `bunx ${specs} --project=webkit BROWSERS=/private/browsers`,
    ]);
  });

  test("a host Playwright supports needs only the engines", () => {
    stub("apt-get", "exit 0");
    expect(named(run("test-preview-browser.sh", {}).calls)).toEqual([
      `bunx ${install} BROWSERS=unset`,
      `bunx ${specs} BROWSERS=unset`,
    ]);
  });

  test("a prepared browsers directory is used as it is", () => {
    const result = run("test-preview-browser.sh", { PLAYWRIGHT_BROWSERS_PATH: "/mine" });
    expect(named(result.calls)).toEqual([`bunx ${specs} BROWSERS=/mine`]);
  });

  test("a WebKit that cannot be prepared stops the run", () => {
    record("bun", "exit 1");
    const result = run("test-preview-browser.sh", {});
    expect(result.status).toBe(1);
    expect(result.calls.some((call) => call.includes(specs))).toBe(false);
  });
});
