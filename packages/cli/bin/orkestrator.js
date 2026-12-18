#!/usr/bin/env bun

import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = await Bun.file(path.join(packageRoot, "package.json")).json();
const version = typeof manifest.version === "string" ? manifest.version : "0.0.0";

// A supervisor started before runtime switching was introduced keeps the
// install-time Bun in memory across self-updates. Re-exec before loading even
// the client bundle, preserving the PID it watches for readiness. Only trust
// the service owning this installed entry, never a caller's --data-dir.
function followServiceBun() {
  if (process.env.ORKESTRATOR_PORTABLE_WORKER === "1") return;
  const [, , command, subcommand] = process.argv;
  if (
    !(command === "serve" && process.argv.includes("--standalone-updater")) &&
    !(command === "toolchain" && subcommand === "install")
  )
    return;
  const root = path.resolve(packageRoot, "../../../..");
  if (packageRoot !== path.join(root, "releases", version, "node_modules", "orkestrator")) return;
  const current = path.join(root, "current");
  if (!existsSync(current) || realpathSync(current) !== path.resolve(packageRoot, "../..")) return;
  const file = path.join(root, "service.json");
  let service;
  try {
    service = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return; // No usable service record: run as installed, as before.
  }
  if (!service || typeof service !== "object") return;
  const previous = path.join(root, "previous");
  const target = service.rollbackTarget;
  if (
    target?.version === version &&
    typeof target.bun === "string" &&
    typeof target.bunVersion === "string" &&
    existsSync(previous) &&
    realpathSync(previous) === realpathSync(current) &&
    service.bun !== target.bun
  ) {
    service.bun = target.bun;
    service.bunVersion = target.bunVersion;
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(service, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, file);
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {}
    }
  }
  const bun = service.bun;
  if (typeof bun !== "string" || !path.isAbsolute(bun) || !existsSync(bun)) return;
  let same;
  try {
    same = bun === process.execPath || realpathSync(bun) === realpathSync(process.execPath);
  } catch {
    return;
  }
  if (!same) process.execve(bun, [bun, ...process.argv.slice(1)], process.env);
}
followServiceBun();

// Decide service versus client before the backend is imported: help, version,
// --fix and client commands must never initialize storage, listeners, or bridges.
const client = await import("../dist/client.js");
const argv = process.argv.slice(2);
const invocation = client.classifyInvocation(argv);

if (invocation.mode === "serve") {
  // `serve` is an explicit spelling of the historical no-subcommand form; the
  // backend's own parser reads the remaining service options from argv.
  process.argv.splice(2, process.argv.length - 2, ...invocation.args);
  // The standalone bundle is deliberately laid out like the desktop resources,
  // but it lives in Bun's package cache instead of an application bundle. Make
  // those roots authoritative before main.ts calculates any path defaults.
  process.env.NODE_ENV ??= "production";
  process.env.ORKESTRATOR_APP_ROOT ??= packageRoot;
  process.env.ORKESTRATOR_RESOURCE_ROOT ??= path.join(packageRoot, "resources");
  process.env.ORKESTRATOR_VERSION ??= version;
  await import("../dist/main.js");
} else if (invocation.mode === "client") {
  process.exitCode = await client.runClientProcess(invocation.argv, version);
} else if (invocation.mode === "fix") {
  // Opens a coding agent to help report a problem; no backend is started.
  process.exitCode = await client.runFixProcess(invocation.argv, version);
} else {
  process.exitCode = client.renderInvocationError(argv, invocation.message);
}
