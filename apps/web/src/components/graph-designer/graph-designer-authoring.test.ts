import { describe, expect, test } from "bun:test";
import { compile } from "@orkestrator/protocol/graphs/compile";
import {
  graphNodePromptPreviewValues,
  renderGraphNodePrompt,
} from "@orkestrator/protocol/graphs/prompts";
import type { GraphAgentNode, GraphTemplateV1 } from "@orkestrator/protocol/graphs/template";
import { blankGraphTemplate, addGraphNode, renameGraphInputPort } from "./graph-designer-edits";
import { graphTemplateTypeLibrary } from "./graph-designer-model";
import { blankGraphCustomType, graphTypeRef } from "./graph-designer-types";
import { assignStructure, copyStructure } from "./GraphStructures";
import { graphPalettePosition, layoutGraphTemplate } from "./graph-designer-layout";
import { connectNext } from "./GraphQuickSteps";
import { insertGraphCondition } from "./GraphEdgeTools";
import { setGraphModel } from "./GraphModelDefaults";
import { DraftWriter } from "./GraphRecovery";
import { previewRule } from "./GraphRulePreview";
import { followFieldRename } from "./graph-field-rename";

function journey() {
  const first = addGraphNode(blankGraphTemplate(), { kind: "agent" }, { x: 0, y: 0 });
  const def = blankGraphCustomType([]);
  const t = assignStructure(
    { ...first.template, types: [def] },
    { id: first.nodeId, port: "result" },
    graphTypeRef(def),
  );
  const next = connectNext(
    t,
    graphTemplateTypeLibrary(t),
    { node: first.nodeId, handle: "out:result" },
    "$next",
  );
  if (!next.ok) throw Error(next.reason);
  return next.template;
}
function rendered(template: GraphTemplateV1) {
  const result = compile(template);
  if (!result.ok) throw Error(result.diagnostics.map((d) => d.message).join(", "));
  const node = template.nodes[1] as GraphAgentNode;
  const plan = result.plan!.nodes.find((n) => n.id === node.id);
  if (plan?.kind !== "agent") throw Error("Expected agent");
  const context = { template, node, compiled: plan.capabilities };
  return renderGraphNodePrompt({
    ...context,
    preview: true,
    values: graphNodePromptPreviewValues(context),
  }).user;
}
const rule = { path: "result.summary", op: "eq" as const, value: "revise" };
describe("Graph authoring", () => {
  test("repeated palette clicks put nodes side by side even with an End boundary", () => {
    let t = blankGraphTemplate();
    for (const x of [0, 330, 660]) {
      const point = graphPalettePosition(layoutGraphTemplate(t, { alwaysIo: true }), {
        x: 120,
        y: 60,
      });
      expect(point).toEqual({ x, y: 0 });
      t = addGraphNode(t, { kind: "agent" }, point).template;
    }
  });
  test("automatic evidence renders once, explicit partials round-trip and old templates stay manual", () => {
    const template = journey();
    const node = template.nodes[1] as GraphAgentNode;
    expect(rendered(template)).toContain("…");
    node.prompt = { template: "Review {{> input.result}}", autoInputs: true };
    expect(rendered(template).split("…")).toHaveLength(2);
    node.prompt = { template: "Only instructions" };
    expect(rendered(template)).not.toContain("…");
  });
  test("connecting another result respects an explicit choice to compose the prompt manually", () => {
    const t = journey();
    const consumer = t.nodes[1] as GraphAgentNode;
    consumer.prompt = { template: "Use the linked fields only.", autoInputs: false };
    const third = addGraphNode(t, { kind: "agent" }, { x: 0, y: 200 });
    const link = connectNext(
      third.template,
      graphTemplateTypeLibrary(third.template),
      { node: third.nodeId, handle: "out:result" },
      consumer.id,
    );
    if (!link.ok) throw Error(link.reason);
    expect((link.template.nodes[1] as GraphAgentNode).prompt).toEqual(consumer.prompt);
  });
  test("adding a condition splits one connection, keeps its data and switches routes in order", () => {
    const template = journey();
    const edge = template.edges[0]!;
    const next = insertGraphCondition(template, edge, rule)!;
    expect(template.edges).toEqual([edge]);
    expect(next.template.edges).toHaveLength(2);
    expect(next.template.edges[0]?.to.node).toBe(next.id);
    expect(next.template.edges[1]?.to).toEqual(edge.to);
    expect(rendered(next.template)).toContain("…");
    const gate = next.template.nodes[2]!;
    if (gate.kind !== "gate") throw Error("Expected gate");
    gate.branches.push({ to: "later", when: rule });
    gate.otherwise = "other";
    const preview = (input: unknown) =>
      previewRule(
        next.template,
        gate,
        graphTemplateTypeLibrary(next.template),
        JSON.stringify({ inputs: { result: input }, params: {} }),
      );
    expect(preview({ summary: "revise" })).toBe("Rule 1 → matched");
    expect(preview({ summary: "pass" })).toBe("Otherwise → other");
    expect(preview({})).toContain("Invalid sample");
    expect(preview(undefined)).toContain("Skipped");
    expect(insertGraphCondition(template, { ...edge, zip: true }, rule)).toBeNull();
  });
  test("a form rename follows predicates, example values and tags without rewriting prose", () => {
    const t = journey();
    const node = t.nodes[1] as GraphAgentNode;
    node.when = rule;
    node.prompt = { template: "input.result.summary {{input.result.summary}} {{> input.result}}" };
    const before = t.types![0]!;
    const after = {
      ...before,
      schema: {
        ...before.schema,
        properties: { note: (before.schema.properties as Record<string, unknown>).summary },
        required: ["note"],
      },
    };
    const changed = followFieldRename({ ...t, types: [after] }, before, after);
    const renamed = renameGraphInputPort(changed, node.id, "result", "report");
    expect(renamed.nodes[1]?.when).toEqual({ ...rule, path: "report.note" });
    expect((renamed.nodes[1] as GraphAgentNode).prompt).toEqual({
      template: "input.result.summary {{input.report.note}} {{> input.report}}",
    });
    expect(renamed.types![0]?.example).toEqual({ note: "…" });
    expect(rendered(renamed)).toContain("…");
  });
  test("an override on a shared role leaves the other agent on the graph model", () => {
    const t = journey();
    const node = t.nodes[1] as GraphAgentNode;
    t.roles = t.roles.slice(0, 1);
    node.role = t.roles[0]!.key;
    const defaults = setGraphModel(t, undefined, { platform: "codex", model: "base" });
    const changed = setGraphModel(defaults, node, {
      platform: "codex",
      model: "custom",
      reasoningEffort: "high",
    });
    const result = compile(changed);
    expect(result.plan?.roles.map((r) => r.defaultModel?.model)).toEqual(["base", "custom"]);
    expect(t.roles).toHaveLength(1);
  });
  test("branching from an output creates an editable condition and two outlets", () => {
    const t = journey();
    const branch = connectNext(
      t,
      graphTemplateTypeLibrary(t),
      { node: t.nodes[0]!.id, handle: "out:result" },
      "$branch",
    );
    if (!branch.ok) throw Error(branch.reason);
    const gate = branch.template.nodes.find((n) => n.id === branch.id);
    expect(gate).toMatchObject({
      kind: "gate",
      branches: [{ to: "matched", when: { op: "exists", path: "result" } }],
      otherwise: "other",
    });
    const link = connectNext(
      branch.template,
      graphTemplateTypeLibrary(branch.template),
      { node: branch.id, handle: "outlet:other" },
      "$next",
    );
    if (!link.ok) throw Error(link.reason);
    expect(link.template.nodes.at(-1)?.inputs?.[0]?.type).toBe(t.types![0]!.name + "@1");
    expect(compile(link.template).ok).toBe(true);
  });
  test("changing a producer follows a plain input but respects separately typed inputs", () => {
    const t = journey();
    const source = { id: t.nodes[0]!.id, port: "result" };
    const updated = assignStructure(t, source, "markdown@1");
    expect(updated.nodes[1]?.inputs?.[0]?.type).toEqual("markdown@1");
    t.nodes[1]!.inputs![0]!.type = "text@1";
    expect(assignStructure(t, source, "markdown@1").nodes[1]?.inputs?.[0]?.type).toEqual("text@1");
  });
  test("disposing the backup writer flushes only the latest pending revision", async () => {
    const calls: unknown[] = [];
    const writer = new DraftWriter(
      {
        readEditorRecord: async () => ({ revision: 1, text: null }),
        writeEditorRecord: async (target, text, expected) => {
          calls.push([target, text, expected]);
          return { revision: expected + 1 };
        },
      },
      "env",
      7,
      () => {},
    );
    try {
      writer.queue("first");
      writer.queue("second");
    } finally {
      writer.dispose();
    }
    writer.queue(null);
    expect(calls).toEqual([[{ scope: "draft", owner: "env" }, "second", 7]]);
  });
  test("same-version collisions do not overwrite a structure", () => {
    const entry = blankGraphCustomType([]);
    const local = [entry];
    expect(copyStructure(local, { ...entry })).toBe(local);
    expect(copyStructure(local, { ...entry, label: "Different" })).toBeNull();
    expect(copyStructure(local, { ...entry, version: 2 })).toHaveLength(2);
  });
});
