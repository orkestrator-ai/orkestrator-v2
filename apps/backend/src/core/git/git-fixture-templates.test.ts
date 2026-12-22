/**
 * The two builders of the Git repository fixtures copy: whatever template
 * directory the environment names, they need nothing from it and never write
 * through it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, git } from "../change-tracking/service-test-support.js";
import { copyCommittedCheckout } from "./checkout-template-test-support.js";

const saved = { template: process.env.GIT_TEMPLATE_DIR, tmp: process.env.TMPDIR };
let scratch = "";

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "ork-git-template-"));
  // Both builders keep one template per temporary directory.
  process.env.TMPDIR = join(scratch, "tmp");
  mkdirSync(process.env.TMPDIR);
  process.env.GIT_TEMPLATE_DIR = join(scratch, "template");
  mkdirSync(process.env.GIT_TEMPLATE_DIR);
});

afterEach(() => {
  restore("GIT_TEMPLATE_DIR", saved.template);
  restore("TMPDIR", saved.tmp);
});

const builders: Array<[string, (check: (repo: string) => void) => Promise<void>]> = [
  [
    "createHarness",
    async (check) => {
      const harness = createHarness();
      try {
        check(harness.repo);
      } finally {
        harness.cleanup();
      }
    },
  ],
  [
    "copyCommittedCheckout",
    async (check) => check(await copyCommittedCheckout(join(scratch, "checkout"))),
  ],
];

describe.each(builders)("%s", (_name, build) => {
  test("builds its commit from a template directory with no hooks", async () => {
    await build((repo) => {
      expect(git(repo, "rev-list", "--count", "HEAD").trim()).toBe("1");
      expect(git(repo, "status", "--porcelain")).toBe("");
      expect(existsSync(join(repo, ".git", "hooks"))).toBe(false);
    });
  });

  test("leaves the files behind a template's linked hooks directory alone", async () => {
    const shared = join(scratch, "shared-hooks");
    mkdirSync(shared);
    writeFileSync(join(shared, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    symlinkSync(shared, join(process.env.GIT_TEMPLATE_DIR!, "hooks"));
    await build((repo) => {
      expect(git(repo, "rev-list", "--count", "HEAD").trim()).toBe("1");
      expect(existsSync(join(repo, ".git", "hooks"))).toBe(false);
    });
    expect(readdirSync(shared)).toEqual(["pre-commit"]);
  });
});
