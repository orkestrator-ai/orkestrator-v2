import { expect, test } from "bun:test";
import { parseActionRequestRow } from "./action-request-rows";

const target = { nodeId: "bk_leaf", nodeName: "Leaf", environmentId: "e" };
const base = { requestId: "r", kind: "delete-environment", state: "pending", targets: [target] };

test("a supported, well-formed row is accepted as sent", () => {
  const parsed = parseActionRequestRow(base);
  expect(parsed).toEqual({ row: base as never });
});

test("a kind this client does not know is a notice, never a reviewable row", () => {
  expect(parseActionRequestRow({ ...base, kind: "launch-rocket" })).toEqual({
    notice: { requestId: "r", kind: "launch-rocket", problem: "unsupported" },
  });
  expect(parseActionRequestRow({ ...base, kind: 7 })).toEqual({
    notice: { requestId: "r", kind: "", problem: "unsupported" },
  });
});

test.each([
  ["no targets", { ...base, targets: undefined }],
  ["an empty target list", { ...base, targets: [] }],
  ["a target without a node", { ...base, targets: [{ nodeName: "Leaf" }] }],
  ["a non-text target field", { ...base, targets: [{ ...target, environmentName: {} }] }],
  ["non-text files", { ...base, targets: [{ ...target, files: [1] }] }],
  ["a non-text reason", { ...base, reason: { text: "x" } }],
  ["a non-text route note", { ...base, approvalUnavailable: 1 }],
  ["a non-text expiry", { ...base, expiresAt: 1 }],
  ["a malformed requester", { ...base, requestedBy: "p" }],
  [
    "AGENTS.md changes that are not a list",
    { ...base, kind: "update-agents-md", agentsMd: { changes: "add" } },
  ],
  [
    "an AGENTS.md change without text",
    { ...base, kind: "update-agents-md", agentsMd: { changes: [{ action: "add" }] } },
  ],
  ["a worker question without questions", { ...base, kind: "answer-worker-question" }],
  [
    "a project-home message without a body",
    { ...base, kind: "message-project-home", projectHomeMessage: { mailRequestId: "m" } },
  ],
])("%s is isolated as an invalid notice", (_name, row) => {
  expect(parseActionRequestRow(row)).toEqual({
    notice: { requestId: "r", kind: row.kind as string, problem: "invalid" },
  });
});

test("a row without an identity is dropped", () => {
  for (const value of [null, "r", [], { kind: "delete-environment" }, { ...base, requestId: "" }]) {
    expect(parseActionRequestRow(value)).toBeNull();
  }
});

test("each editor's data is accepted when it has the shape the editor renders", () => {
  expect(
    parseActionRequestRow({
      ...base,
      kind: "update-agents-md",
      agentsMd: { changes: [{ action: "replace", text: "New", replaces: "Old" }] },
    }),
  ).toHaveProperty("row");
  expect(
    parseActionRequestRow({
      ...base,
      kind: "message-project-home",
      projectHomeMessage: { mailRequestId: "m", body: "Hello" },
    }),
  ).toHaveProperty("row");
  expect(
    parseActionRequestRow({
      ...base,
      kind: "answer-worker-question",
      workerQuestion: {
        tabId: "t",
        interactionId: "i",
        revision: 1,
        title: "Pick",
        questions: [{ id: "q", prompt: "Which?", options: [{ id: "a", label: "A" }] }],
        proposed: [{ questionId: "q", optionIds: ["a"] }],
      },
    }),
  ).toHaveProperty("row");
});

test("a batch must have a readable name, project and checks for every row", () => {
  const row = {
    ...target,
    environmentName: "Worker",
    projectName: "App",
    deletion: { running: true, openPr: false, uncommitted: null },
  };
  const batch = {
    ...base,
    kind: "delete-environments",
    targets: [row, { ...row, nodeId: "desk" }],
  };
  expect(parseActionRequestRow(batch)).toHaveProperty("row");
  for (const invalid of [
    target,
    { ...row, projectName: "" },
    { ...row, deletion: { ...row.deletion, running: "no" } },
  ])
    expect(parseActionRequestRow({ ...batch, targets: [row, invalid] })).toHaveProperty("notice");
});

test("a single deletion may omit its warnings, but cannot carry unreadable ones", () => {
  const deletion = { running: false, openPr: true, uncommitted: null };
  const single = (value: unknown) =>
    parseActionRequestRow({ ...base, targets: [{ ...target, deletion: value }] });
  expect(parseActionRequestRow(base)).toHaveProperty("row");
  expect(single(deletion)).toHaveProperty("row");
  for (const invalid of [null, "clean", {}, { ...deletion, openPr: "yes" }])
    expect(single(invalid)).toHaveProperty("notice");
});

test("a restart must name what it interrupts on each of its machines, in order", () => {
  const impact = { workingAgents: 1, waitingAgents: 0, activePipelines: 0, terminals: 2 };
  const row = (machines: unknown) => ({
    ...base,
    kind: "restart-machines",
    targets: [target, { ...target, nodeId: "desk" }],
    machineRestarts: { machines },
  });
  const first = { nodeId: target.nodeId, impact };
  const second = { nodeId: "desk", impact: null };
  expect(parseActionRequestRow(row([first, second]))).toHaveProperty("row");
  for (const machines of [
    undefined,
    [first],
    [second, first],
    [first, { ...second, impact: { workingAgents: "1" } }],
  ])
    expect(parseActionRequestRow(row(machines))).toHaveProperty("notice");
});
