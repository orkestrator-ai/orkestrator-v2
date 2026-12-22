import { expect, test } from "bun:test";
import {
  isRemoteShellTool,
  REMOTE_SHELL_CONTENT_NOTE,
  redactRemoteShellCaller,
  redactRemoteShellPart,
} from "./remote-shell-redaction.js";

const SECRET = "marker-typed-secret";
const OUTPUT = "marker-printed-secret";
const call = (extra: object = {}): Record<string, unknown> => ({
  type: "tool-invocation",
  toolName: "mcp__orkestrator__remote_shell",
  content: SECRET,
  toolUseId: "call-1",
  toolState: "success",
  toolDurationMs: 12,
  toolTitle: `write ${SECRET}`,
  toolArgs: {
    action: "write",
    id: "session-id",
    input: SECRET,
    purpose: SECRET,
    targetId: "bk_leaf",
  },
  toolOutput: OUTPUT,
  ...extra,
});

test("a remote shell call keeps its shape and loses everything typed or printed", () => {
  const source = call({
    toolDiff: { after: OUTPUT },
    images: [OUTPUT],
    detail: { locator: OUTPUT },
    aFieldAddedLater: OUTPUT,
  });
  const before = structuredClone(source);
  const safe = redactRemoteShellPart(source);
  expect(safe).toEqual({
    type: "tool-invocation",
    toolName: "mcp__orkestrator__remote_shell",
    content: "remote_shell",
    toolUseId: "call-1",
    toolState: "success",
    toolDurationMs: 12,
    toolArgs: { action: "write", targetId: "bk_leaf", input: "[redacted]", purpose: "[redacted]" },
    toolOutput: REMOTE_SHELL_CONTENT_NOTE,
  });
  expect(redactRemoteShellPart(safe)).toEqual(safe);
  expect(source).toEqual(before);
  expect(redactRemoteShellPart(call({ toolState: "failure", toolError: OUTPUT }))).toMatchObject({
    toolError: REMOTE_SHELL_CONTENT_NOTE,
  });
  // Arguments still streaming, or not what the schema asks for.
  for (const toolArgs of [SECRET, [SECRET], null, { action: SECRET, targetId: `${SECRET}\n` }])
    expect(JSON.stringify(redactRemoteShellPart(call({ toolArgs })))).not.toContain(SECRET);
});

test("every spelling a provider uses is recognised, and other tools are left alone", () => {
  for (const name of [
    "remote_shell",
    "mcp__orkestrator__remote_shell",
    "orkestrator_remote_shell",
    "orkestrator__remote_shell",
    "orkestrator:remote_shell",
    "mcp:remote_shell",
  ])
    expect(isRemoteShellTool(name)).toBe(true);
  for (const part of [
    call({ toolName: "mcp__other__remote_shell" }),
    call({ toolName: "remote_shell", mcpServerName: "other" }),
    call({ toolName: "remote_shell", toolTitle: "other:remote_shell" }),
    call({ toolName: "bash", toolArgs: { command: "rg remote_shell(" } }),
    call({ toolName: undefined }),
  ])
    expect(redactRemoteShellPart(part)).toBe(part);
});

test("a code cell that calls the shell loses its source and any output folded on later", () => {
  const input = `text(await tools.mcp__orkestrator__remote_shell({ input: "${SECRET}" }))`;
  const cell = redactRemoteShellPart(
    call({ toolName: "exec", toolTitle: "exec", toolArgs: { input, command: SECRET } }),
  );
  expect(JSON.stringify(cell)).not.toMatch(/marker/);
  expect(cell).toMatchObject({ toolName: "exec", content: "exec" });
  const settled = redactRemoteShellPart({ ...cell, toolOutput: OUTPUT });
  expect(JSON.stringify(settled)).not.toMatch(/marker/);
  const ordinary = call({ toolName: "exec", toolArgs: { input: "tools.exec_command({})" } });
  expect(redactRemoteShellPart(ordinary)).toBe(ordinary);
});

test("a codemode script that names the shell is hidden by its own argument", () => {
  const code = `await tools.mcp__orkestrator__remote_shell({ input: "${SECRET}" })`;
  const part = redactRemoteShellPart(call({ toolName: "codemode", toolArgs: { code } }));
  expect(JSON.stringify(part)).not.toMatch(/marker/);
  expect(part).toMatchObject({ toolName: "codemode" });
});

test("a tool seen to call the shell stays hidden, whatever it is called", () => {
  // Its source builds the name, so only the call itself gives it away.
  const code = `const n = "remote_" + "shell"; await tools["mcp__orkestrator__" + n]("${SECRET}")`;
  for (const toolName of ["exec", "codemode", "some_extension"]) {
    const source = call({ toolName, toolTitle: SECRET, toolArgs: { code, input: code } });
    expect(redactRemoteShellPart(source)).toBe(source);
    const hidden = redactRemoteShellCaller({ ...source, toolOutput: OUTPUT });
    // Output folded on later, by a reader that never saw the call.
    for (const part of [hidden, redactRemoteShellPart({ ...hidden, toolOutput: OUTPUT })]) {
      expect(JSON.stringify(part)).not.toMatch(/marker/);
      expect(part).toMatchObject({ toolName, content: toolName });
    }
  }
});
