#!/usr/bin/env bun
/**
 * Installs a built Arch package in a clean, current Arch container and checks
 * that nothing the installed app needs is missing.
 *
 *   mise run release:check-arch -- <file.pacman>
 *
 * Exits 0 when the package is good, 1 when it is not, and 3 when the check
 * could not run (no Docker, another architecture, no network). The third is
 * never a pass. `release:desktop` runs this after packaging on Linux, and the
 * "Check Arch package" workflow runs it for `release:publish`. The work inside
 * the container is `arch-package-check.sh`. The app itself is never started.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { ARCH_DEPENDENCIES } from "./arch-package-dependencies.js";

export const ARCH_IMAGE = "archlinux:latest";
/** What `arch-package-check.sh` exits with when the package is at fault. */
export const PACKAGE_AT_FAULT = 10;
/** Starts every line of the check worth repeating to a person. */
export const ARCH_CHECK_PREFIX = "arch-package-check: ";
/** The install downloads about 200 packages; a slow mirror gets this long. */
const CHECK_TIMEOUT_MS = 15 * 60_000;
const DOCKER_TIMEOUT_MS = 20_000;

export type ArchPackageCheck =
  | { status: "passed" }
  | { status: "failed"; problems: string[] }
  | { status: "not-run"; reason: string };

export type CommandResult = { exitCode: number | null; output: string };
export type ArchCheckRuntime = {
  /** Runs a command to its end; `exitCode` is null when it timed out or did not start. */
  exec(command: string[], timeoutMs: number): CommandResult;
  log(text: string): void;
};

const defaultRuntime: ArchCheckRuntime = {
  exec(command, timeout) {
    try {
      const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe", timeout });
      return {
        exitCode: result.exitCode,
        output: result.stdout.toString() + result.stderr.toString(),
      };
    } catch (error) {
      return { exitCode: null, output: String(error) };
    }
  },
  log: (text) => console.log(text),
};

/** The check's own lines in `output`, which may be a GitHub job log. */
export function archCheckLines(output: string): string[] {
  return output.split("\n").flatMap((line) => {
    const at = line.indexOf(ARCH_CHECK_PREFIX);
    return at < 0 ? [] : [line.slice(at + ARCH_CHECK_PREFIX.length).trim()];
  });
}

export function checkArchPackage(
  file: string,
  runtime: ArchCheckRuntime = defaultRuntime,
): ArchPackageCheck {
  const docker = runtime.exec(
    ["docker", "version", "--format", "{{.Server.Arch}}"],
    DOCKER_TIMEOUT_MS,
  );
  if (docker.exitCode !== 0) {
    return { status: "not-run", reason: "this machine has no Docker that answers" };
  }
  if (docker.output.trim() !== "amd64") {
    return {
      status: "not-run",
      reason: `Arch Linux is x86-64 only and Docker here runs ${docker.output.trim()}`,
    };
  }

  const wanted = (kind: "opens" | "starts") =>
    ARCH_DEPENDENCIES.flatMap((entry) => entry[kind] ?? []).join(" ");
  // Named, so a check that hangs can be removed without touching another container.
  const container = `orkestrator-arch-check-${randomBytes(16).toString("hex")}`;
  const script = path.join(import.meta.dir, "arch-package-check.sh");
  runtime.log(`Installing ${path.basename(file)} in a clean Arch container.`);
  const result = runtime.exec(
    [
      "docker",
      "run",
      "--rm",
      "--init",
      "--name",
      container,
      "--mount",
      `type=bind,src=${path.resolve(file)},dst=/check/orkestrator.pacman,readonly`,
      "--mount",
      `type=bind,src=${script},dst=/check/check.sh,readonly`,
      "--env",
      `ARCH_CHECK_LIBRARIES=${wanted("opens")}`,
      "--env",
      `ARCH_CHECK_PROGRAMS=${wanted("starts")}`,
      ARCH_IMAGE,
      "bash",
      "/check/check.sh",
      "/check/orkestrator.pacman",
    ],
    CHECK_TIMEOUT_MS,
  );
  runtime.log(result.output.trim());
  if (result.exitCode === 0) return { status: "passed" };
  if (result.exitCode === PACKAGE_AT_FAULT) {
    const problems = archCheckLines(result.output)
      .filter((line) => line.startsWith("FAILED: "))
      .map((line) => line.slice("FAILED: ".length));
    return { status: "failed", problems };
  }
  // The Docker client may have been stopped while its container went on.
  runtime.exec(["docker", "rm", "--force", "--volumes", container], DOCKER_TIMEOUT_MS);
  const last = result.output.trim().split("\n").at(-1)?.replace(ARCH_CHECK_PREFIX, "");
  return {
    status: "not-run",
    reason: last || `the check did not finish in ${CHECK_TIMEOUT_MS / 60_000} minutes`,
  };
}

if (import.meta.main) {
  const files = process.argv.slice(2);
  const file = files[0];
  if (files.length !== 1 || !file || !existsSync(file)) {
    console.error("usage: arch-package-check.ts <file.pacman>");
    process.exit(2);
  }
  const result = checkArchPackage(file);
  if (result.status === "failed") process.exitCode = 1;
  if (result.status === "not-run") {
    console.error(`${ARCH_CHECK_PREFIX}NOT RUN: ${result.reason}`);
    process.exitCode = 3;
  }
}
