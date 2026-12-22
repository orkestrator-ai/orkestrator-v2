import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createUpdateHelperLink } from "./helper.js";

const script = path.resolve(import.meta.dir, "../../../../docker/portable/worker-helper");
let root: string;
let runtime: string;
let seed: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "ork-update-helper-"));
  runtime = path.join(root, "runtime");
  seed = path.join(root, "seed");
  mkdirSync(runtime);
  const release = path.join(seed, "node_modules", "orkestrator");
  mkdirSync(path.join(release, "bin"), { recursive: true });
  writeFileSync(path.join(release, "package.json"), JSON.stringify({ version: "2.43.0-beta" }));
  writeFileSync(path.join(release, "bin", "orkestrator.js"), "");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** What the helper runs in the worker through `docker exec`. */
function exchange(...args: string[]) {
  const result = Bun.spawnSync(["bash", script, ...args], {
    env: { PATH: process.env.PATH ?? "", XDG_RUNTIME_DIR: runtime },
  });
  return { exitCode: result.exitCode, output: result.stdout.toString() };
}

test("a request and the helper's report pass through the worker's own files", () => {
  const link = createUpdateHelperLink({ runtime, seed });
  expect(link.status()).toBeNull();
  expect(link.reading()).toEqual({ containerVersion: "2.43.0-beta", helper: false });

  // First contact: nothing was asked, and the helper is known from here on.
  expect(exchange("0", "-", "-", "-", "-", "")).toEqual({ exitCode: 0, output: "" });
  expect(link.status()).toEqual({ request: null });
  expect(link.reading().helper).toBe(true);

  link.ask("hostupd-1", false);
  expect(statSync(path.join(runtime, "helper", "request")).mode & 0o777).toBe(0o600);
  expect(exchange("0", "-", "-", "-", "-", "").output).toBe("update=hostupd-1 restart=no\n");
  // The same line is not handed out twice.
  const seen = "update=hostupd-1 restart=no";
  expect(exchange("0", seen, "hostupd-1", "ready", "2.43.1-beta", "").output).toBe("");
  expect(link.status()?.request).toEqual({
    id: "hostupd-1",
    state: "ready",
    version: "2.43.1-beta",
    message: null,
  });
  link.ask("hostupd-1", true);
  expect(exchange("0", seen, "hostupd-1", "ready", "2.43.1-beta", "").output).toBe(
    "update=hostupd-1 restart=yes\n",
  );
  exchange("0", "-", "hostupd-1", "failed", "-", "The new worker did not start.");
  expect(link.status()?.request).toEqual({
    id: "hostupd-1",
    state: "failed",
    version: null,
    message: "The new worker did not start.",
  });
  link.clear();
  expect(exchange("0", "-", "-", "-", "-", "").output).toBe("");

  exchange("off");
  expect(link.status()).toBeNull();
});

test("an exchange before the worker booted leaves the runtime directory to its entrypoint", () => {
  rmSync(runtime, { recursive: true });
  expect(exchange("0", "-", "-", "-", "-", "").exitCode).toBe(0);
  expect(() => statSync(runtime)).toThrow();
  expect(exchange("0", "-").exitCode).toBe(0);
  mkdirSync(runtime);
  expect(exchange("0", "-").exitCode).toBe(2);
  expect(exchange("forever", "-", "-", "-", "-", "").exitCode).toBe(2);
});

test("a stale, linked, oversized or unknown report is not a helper at work", () => {
  const link = createUpdateHelperLink({ runtime, seed });
  const status = path.join(runtime, "helper", "status");
  exchange("0", "-", "one", "ready", "2.43.1-beta", "");
  expect(link.status()?.request?.state).toBe("ready");
  const old = new Date(Date.now() - 5 * 60_000);
  utimesSync(status, old, old);
  expect(link.status()).toBeNull();

  writeFileSync(status, `one\nready\n2.43.1-beta\n${"x".repeat(5_000)}\n`);
  expect(link.status()).toBeNull();
  rmSync(status);
  symlinkSync("/etc/hostname", status);
  expect(link.status()).toBeNull();
  rmSync(status);

  writeFileSync(status, "one\nexploding\nlatest\n\n");
  expect(link.status()).toEqual({ request: null });
  writeFileSync(status, "one\nready\nnot a version\n\n");
  expect(link.status()?.request?.version).toBeNull();
});

test("an ID that would not survive the helper's check is never written", () => {
  const link = createUpdateHelperLink({ runtime, seed });
  for (const id of ["", "a b", "x\nupdate=y", "../x", "a".repeat(65)]) {
    expect(() => link.ask(id, true)).toThrow("no usable ID");
  }
  link.ask("ok", true);
  expect(readFileSync(path.join(runtime, "helper", "request"), "utf8")).toBe(
    "update=ok restart=yes\n",
  );
});

test("an image without a readable release has no container version", () => {
  const link = createUpdateHelperLink({ runtime, seed: path.join(root, "missing") });
  expect(link.reading()).toEqual({ containerVersion: null, helper: false });
});
