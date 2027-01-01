import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/execution-policy.js";
import { openCode2PolicyRules, openCode2SteadyRules, openCode2TurnRules } from "./permissions.js";
import { OPENCODE_REVIEW_GIT_COMMANDS, OPENCODE_REVIEW_PROGRAMS } from "./policy-rules.js";
import {
  REVIEW_SHELL_DENIED_BY_RULES,
  REVIEW_SHELL_READS,
  REVIEW_SHELL_REFUSED_BY_GUARD,
} from "./review-shell-cases.test-support.js";
import {
  buildOpenCode2ReviewShellPluginSource,
  reviewShellRefusal,
} from "./review-shell-plugin.js";

const ALLOWED = { programs: OPENCODE_REVIEW_PROGRAMS, git: OPENCODE_REVIEW_GIT_COMMANDS };
const refusal = (command: string) => reviewShellRefusal(command, ALLOWED);

describe("reviewShellRefusal", () => {
  test.each(REVIEW_SHELL_READS.map(([command]) => [command]))("reads: %s", (command) => {
    expect(refusal(command)).toBeNull();
  });

  test.each([...REVIEW_SHELL_DENIED_BY_RULES, ...REVIEW_SHELL_REFUSED_BY_GUARD].map((c) => [c]))(
    "refuses: %s",
    (command) => {
      expect(refusal(command)).toBeString();
    },
  );

  test("quoted operators and option look-alikes are only text", () => {
    for (const command of [
      "rg 'a|b;c&d>e<f`g$(h)' src",
      'git grep "price: $" -- a.txt',
      "git log --oneline --text --output-indicator-new=+ -3",
      "git rev-list --filter=blob:none HEAD",
      "git show HEAD@{1} && git log 'HEAD@{upstream}..'",
      "git diff HEAD~1 -- *.ts",
      "git grep -eOther a.txt",
      "rg foo src/*.ts # where is it used",
      "cd docs && ls",
      "git log -1 \\\n  --stat",
      "",
    ]) {
      expect({ command, refusal: refusal(command) }).toEqual({ command, refusal: null });
    }
  });

  test("names what was refused", () => {
    expect(refusal("git show HEAD; touch x")).toBe("touch");
    expect(refusal("echo x; git push")).toBe("git push");
    expect(refusal("export A=1; git diff")).toBe("export");
    expect(refusal("A=1; git diff")).toBe("a variable assignment");
    expect(refusal("git show HEAD 2>/dev/null")).toContain("redirection");
    expect(refusal("sed 5q a.txt")).toContain("sed");
    expect(refusal("git diff --output=x")).toBe("git with --output");
    expect(refusal("rg foo *.ts")).toContain("quote it");
    expect(refusal("git log --format=%G?")).toContain("git with");
  });

  test("refuses what it cannot read to its end", () => {
    for (const command of ["echo 'a", 'echo "a', "{ git log; }", "(git log)", "cat {a{b},c}"]) {
      expect(refusal(command)).toBeString();
    }
    expect(refusal(`echo ${"a".repeat(20_000)}`)).toBeString();
  });
});

describe("the plugin", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  const AUTO: NativeAgentExecutionPolicy = resolveNativeAgentExecutionPolicy(
    { environmentType: "local", networkAccessMode: "full" },
    "automated-review",
  );
  const base = openCode2PolicyRules(AUTO);
  const turn = (policy: NativeAgentExecutionPolicy) =>
    openCode2TurnRules(base, "ses_a", { readOnly: true, reviewPolicy: policy });

  /** The source as OpenCode loads it, called for one command of a session. */
  async function call(
    get: () => Promise<{ permissions?: unknown }>,
    command: unknown,
    tool = "shell",
  ) {
    const root = await mkdtemp(path.join(tmpdir(), "ork-review-shell-plugin-"));
    roots.push(root);
    const file = path.join(root, "index.ts");
    await writeFile(file, buildOpenCode2ReviewShellPluginSource());
    const plugin = (await import(file)).default as {
      setup(ctx: unknown): Promise<void>;
    };
    let before: ((event: unknown) => Promise<void>) | undefined;
    await plugin.setup({
      session: { get },
      tool: {
        hook: async (_name: string, callback: typeof before) => {
          before = callback;
        },
      },
    });
    return before!({ tool, sessionID: "ses_a", input: { command } }).then(
      () => null,
      (error: Error) => error.message,
    );
  }

  const EXPORT = "export GIT_EXTERNAL_DIFF=x; git diff";

  test("refuses with a reason in a reviewer's turn", async () => {
    const reviewer = async () => ({ permissions: turn(AUTO) });
    const message = await call(reviewer, EXPORT);
    expect(message).toContain("does not run export.");
    expect(message).toContain("Git itself is not refused");
    expect(await call(reviewer, REVIEW_SHELL_READS[0]![0])).toBeNull();
    expect(await call(reviewer, 7)).toContain("not text");
    expect(await call(reviewer, EXPORT, "read")).toBeNull();
  });

  test("leaves every other session to its rules", async () => {
    for (const permissions of [
      // Between a reviewer's turns, a plain read-only turn, and a reviewer without a shell.
      openCode2SteadyRules(base, "ses_a"),
      openCode2TurnRules(base, "ses_a", { readOnly: true }),
      turn({ ...AUTO, toolPolicy: { deny: ["shell"] } }),
      undefined,
    ]) {
      expect(await call(async () => ({ permissions }), EXPORT)).toBeNull();
    }
    expect(await call(() => Promise.reject(new Error("gone")), EXPORT)).toBeNull();
  });
});
