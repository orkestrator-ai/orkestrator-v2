import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { childEnvironment } from "../../../tests/helpers/child-environment.js";

// Each real subprocess has a 15 s bound; allow it to report before the test budget.
setDefaultTimeout(30_000);

function run(scenario: string): string[] {
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dir, "testing/main-startup-probe.ts"), scenario],
    {
      encoding: "utf8",
      timeout: 15_000,
      env: childEnvironment({ NODE_ENV: "test" }),
    },
  );
  expect(result.error).toBeUndefined();
  if (result.status !== 0) throw new Error(`Startup probe failed: ${result.stderr.slice(-4000)}`);
  const last = result.stdout.trim().split("\n").at(-1)!;
  const events = JSON.parse(last).events as string[];
  if (!scenario.endsWith("fails") && events.includes("exit:1")) {
    throw new Error(
      `Unexpected startup failure: ${result.stdout.slice(-4000)} ${result.stderr.slice(-4000)}`,
    );
  }
  return events;
}

describe("main.ts service composition", () => {
  test.each([
    ["stop-path", 0],
    ["preflight-fails", 1],
  ])("cancels pending PATH discovery for %s and does not start services", (scenario, code) => {
    expect(run(scenario)).toEqual([
      "path:started",
      "watchdog:armed",
      "ownership:acquired",
      "node-log:install",
      "gateway-port-policy",
      "path:cancelled",
      "logging:stop+node-log",
      "node-log:stopped",
      `exit:${code}`,
    ]);
  });
  test("publishes before readiness and updater start; releases preview, gateway, descriptor, backend", () => {
    expect(run("success")).toEqual([
      "path:started",
      "watchdog:armed",
      "ownership:acquired",
      "node-log:install",
      "gateway-port-policy",
      "path:settled",
      "ssh-agent:discovery",
      "backend:init",
      "gateway:start",
      "preview:start",
      "descriptor:identity",
      "descriptor:publish",
      "stdout:ready",
      "maintenance:ready",
      "updater:start",
      "planned-stop:recorded",
      "preview:dispose",
      "gateway:stop",
      "descriptor:close",
      "backend:shutdown",
      "logging:stop+node-log",
      "node-log:stopped",
      "exit:0",
    ]);
  });
  test("missing agent tools are installed once ready, and never by an isolated test profile", () => {
    const events = run("production");
    expect(events.filter((event) => event === "tool-installs:start")).toHaveLength(1);
    expect(events.indexOf("tool-installs:start")).toBeGreaterThan(events.indexOf("stdout:ready"));
    expect(run("success")).not.toContain("tool-installs:start");
  });
  test("an update's restart is recorded once, before anything stops", () => {
    const events = run("updater-restarts");
    expect(events.filter((event) => event === "planned-stop:recorded")).toHaveLength(1);
    expect(events.indexOf("planned-stop:recorded")).toBeLessThan(events.indexOf("preview:dispose"));
  });
  test("a parent that died is a crash: no planned stop, also when a signal follows", () => {
    const events = run("parent-dies");
    expect(events).not.toContain("planned-stop:recorded");
    expect(events).toContain("backend:shutdown");
  });
  test("a failed descriptor publication leaves the standalone updater pending", () => {
    expect(run("descriptor-fails")).toEqual([
      "path:started",
      "watchdog:armed",
      "ownership:acquired",
      "node-log:install",
      "gateway-port-policy",
      "path:settled",
      "ssh-agent:discovery",
      "backend:init",
      "gateway:start",
      "preview:start",
      "descriptor:identity",
      "descriptor:publish",
      "stdout:ready",
      "planned-stop:recorded",
      "preview:dispose",
      "gateway:stop",
      "descriptor:close",
      "backend:shutdown",
      "logging:stop+node-log",
      "node-log:stopped",
      "exit:0",
    ]);
  });
  test("stopping during publication releases acquired stages and never announces ready", () => {
    expect(run("stop-preview")).toEqual([
      "path:started",
      "watchdog:armed",
      "ownership:acquired",
      "node-log:install",
      "gateway-port-policy",
      "path:settled",
      "ssh-agent:discovery",
      "backend:init",
      "gateway:start",
      "preview:start",
      "planned-stop:recorded",
      "preview:dispose",
      "gateway:stop",
      "backend:shutdown",
      "logging:stop+node-log",
      "node-log:stopped",
      "exit:0",
    ]);
  });
  test("gateway failure releases the gateway and backend without later stages", () => {
    expect(run("gateway-fails")).toEqual([
      "path:started",
      "watchdog:armed",
      "ownership:acquired",
      "node-log:install",
      "gateway-port-policy",
      "path:settled",
      "ssh-agent:discovery",
      "backend:init",
      "gateway:start",
      "gateway:stop",
      "backend:shutdown",
      "logging:stop+node-log",
      "node-log:stopped",
      "exit:1",
    ]);
  });
  test("init failure still shuts down the backend without publishing or starting the gateway", () => {
    expect(run("init-fails")).toEqual([
      "path:started",
      "watchdog:armed",
      "ownership:acquired",
      "node-log:install",
      "gateway-port-policy",
      "path:settled",
      "ssh-agent:discovery",
      "backend:init",
      "backend:shutdown",
      "logging:stop+node-log",
      "node-log:stopped",
      "exit:1",
    ]);
  });
});
