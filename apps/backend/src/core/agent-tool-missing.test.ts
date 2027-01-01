import { describe, expect, mock, test } from "bun:test";
import { codedErrorParts } from "@orkestrator/protocol/contract/ipc-error";
import { missingAgentToolMessage } from "@orkestrator/protocol/agent-tools";
import { AgentToolMissingError, assertAgentToolPresent } from "./agent-tool-missing.js";
import { withMissingToolNotice } from "./commands/terminal-tool-missing.js";
import { runCommand, type lookUpCommand } from "./shell.js";

const lookUp = (result: Awaited<ReturnType<typeof lookUpCommand>>) =>
  mock(async (_command: string) => result);

describe("a missing agent tool", () => {
  test("is recognised by its code and platform, not its sentence", () => {
    expect(codedErrorParts(new AgentToolMissingError("antigravity"))).toEqual({
      code: "agent-tool-missing",
      details: { platform: "antigravity" },
      message: missingAgentToolMessage("antigravity"),
    });
  });

  test("refuses a bridge only when its command is definitely absent", async () => {
    await expect(
      assertAgentToolPresent("claude", "claude", lookUp("missing")),
    ).rejects.toMatchObject({ code: "agent-tool-missing", platform: "claude" });
    await assertAgentToolPresent("claude", "claude", lookUp("found"));
    await assertAgentToolPresent("codex", "codex", lookUp("stalled"));
    const managed = lookUp("missing");
    await assertAgentToolPresent("codex", "/tools/bin/codex", managed);
    expect(managed).not.toHaveBeenCalled();
  });
});

describe("a terminal tab whose agent is missing", () => {
  const context = { appRoot: "/absent", resourceRoot: "/absent" };

  test.each(["claude --dangerously-skip-permissions", "codex", "pi --model x", "grok\n"])(
    "%j says where to install it and still runs the line",
    async (line) => {
      const written = await withMissingToolNotice(context, line, lookUp("missing"));
      expect(written).toStartWith("command -v ");
      expect(written).toContain("Settings → ");
      expect(written).toEndWith(`; ${line}`);
    },
  );

  test("leaves every other line alone", async () => {
    expect(await withMissingToolNotice(context, "codex\n", lookUp("found"))).toBe("codex\n");
    expect(await withMissingToolNotice(context, "codex\n", lookUp("stalled"))).toBe("codex\n");
    const absent = lookUp("missing");
    expect(withMissingToolNotice(context, "codexify\n", absent)).toBe("codexify\n");
    expect(withMissingToolNotice(context, "npm test\n", absent)).toBe("npm test\n");
    expect(absent).not.toHaveBeenCalled();
  });

  test("a real shell prints the notice only when it cannot find the command either", async () => {
    const line = await withMissingToolNotice(context, "grok", lookUp("missing"));
    const missing = await runCommand("/bin/sh", ["-c", `PATH=/absent; ${line} || true`]);
    expect(missing.stdout.trim()).toBe(missingAgentToolMessage("grok"));
    const present = await runCommand("/bin/sh", ["-c", `grok() { echo ran; }; ${line}`]);
    expect(present.stdout.trim()).toBe("ran");
  });
});
