import { describe, expect, test } from "bun:test";
import { MISSING_TOOL_LIMITATION, missingToolLimitation, shownToolName } from "./missing-tool.js";

describe("telling a missing tool from a failure", () => {
  test.each([
    [127, "pytest -q", "sh: 1: pytest: not found\n", "pytest"],
    [127, "npm test", "> jest\n\nsh: jest: command not found\n", "jest"],
    [127, "cargo test", "bash: line 1: cargo: command not found", "cargo"],
    [127, "go test ./...", "zsh:1: command not found: go\n", "go"],
    [127, "./run.sh", "./run.sh: line 3: jq: command not found\n", "jq"],
    [127, "./tool.py", "/usr/bin/env: ‘python3’: No such file or directory\n", "python3"],
    [1, "python3 -m pytest", "/usr/bin/python3: No module named pytest\n", "pytest"],
    [2, "make test", "sh: 1: ctest: not found\nmake: *** [Makefile:3: test] Error 127\n", "ctest"],
  ])("exit %i of %s names the tool", (exitCode, command, output, tool) => {
    const said = missingToolLimitation(exitCode, command, output);
    expect(said).toBe(`The tool \`${tool}\` is missing on this machine.`);
    expect(said).toMatch(MISSING_TOOL_LIMITATION);
  });

  test("a silent exit 127 is one too, without a name", () => {
    const said = missingToolLimitation(127, "custom", "");
    expect(said).toBe("A tool this command needs is missing on this machine.");
    expect(said).toMatch(MISSING_TOOL_LIMITATION);
  });

  test.each([
    [0, "npm test", "sh: 1: jest: not found\n"],
    [null, "npm test", "sh: 1: jest: not found\n"],
    [1, "npm test", "sh: 1: git-lfs: not found\n1 failed\n"],
    [1, "python3 -m app.tests", "/usr/bin/python3: No module named app.tests\n"],
    [127, "./scripts/test.sh", "sh: 1: ./scripts/test.sh: not found\n"],
    [127, "./scripts/test.sh", ""],
    [126, "./scripts/test.sh", "sh: 1: ./scripts/test.sh: Permission denied\n"],
  ])("exit %p of %s stays the command's own result", (exitCode, command, output) => {
    expect(missingToolLimitation(exitCode, command, output)).toBeNull();
  });
});

test("a shown path never names the user whose home folder it is in", () => {
  for (const [name, home, shown] of [
    ["ffmpeg", "/home/alice", "ffmpeg"],
    ["/opt/browsers/webkit-1/pw_run.sh", "/home/alice", "webkit-1/pw_run.sh"],
    ["/home/alice/ffmpeg", "/home/alice", "~/ffmpeg"],
    ["/home/alice/ffmpeg", "", "~/ffmpeg"],
    ["/Users/alice/tools/bin/ffmpeg", "", "bin/ffmpeg"],
    ["/srv/people/alice/ffmpeg", "/srv/people/alice/", "~/ffmpeg"],
    ["/srv/alice-tools/ffmpeg", "/srv/alice", "alice-tools/ffmpeg"],
  ] as const) {
    expect([name, shownToolName(name, home)]).toEqual([name, shown]);
  }
});
