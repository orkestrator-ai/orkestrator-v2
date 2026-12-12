import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { compile } from "@orkestrator/protocol/graphs/compile";
import { FieldErrorCollector } from "@orkestrator/protocol/field-validation";
import { checkArtifactTypeDef } from "@orkestrator/protocol/graphs/artifact-type-def";
import { GRAPH_TEMPLATE_BOUNDS } from "@orkestrator/protocol/graphs/grammar";
import type {
  GraphAgentNode,
  GraphEdgeTransform,
  GraphTemplateV1,
} from "@orkestrator/protocol/graphs/template";
import { addGraphNode, blankGraphTemplate } from "./graph-designer-edits";
import { graphTemplateTypeLibrary } from "./graph-designer-model";
import { blankGraphCustomType, graphTypeRef } from "./graph-designer-types";
import { assignStructure } from "./GraphStructures";
import { connectNext } from "./GraphQuickSteps";
import {
  graphEdgeKeepsSession,
  graphMatchingInputStructure,
  insertGraphCondition,
} from "./GraphEdgeTools";
import { GraphEdgeEditor } from "./GraphStructureEditors";
import { renderWithGraphEditor } from "./graph-editor.test-support";

afterEach(cleanup);

/** Two agents: the first returns a custom structure, the second reads it. */
function twoAgents(): GraphTemplateV1 {
  const first = addGraphNode(blankGraphTemplate(), { kind: "agent" }, { x: 0, y: 0 });
  const def = blankGraphCustomType([]);
  const typed = assignStructure(
    { ...first.template, types: [def] },
    { id: first.nodeId, port: "result" },
    graphTypeRef(def),
  );
  const next = connectNext(
    typed,
    graphTemplateTypeLibrary(typed),
    { node: first.nodeId, handle: "out:result" },
    "$next",
  );
  if (!next.ok) throw Error(next.reason);
  return next.template;
}

function withTransform(template: GraphTemplateV1, transform: unknown): GraphTemplateV1 {
  const next = structuredClone(template);
  next.edges[0]!.transform = transform as GraphEdgeTransform[];
  return next;
}

const rule = { path: "result.summary", op: "eq" as const, value: "revise" };

describe("GraphEdgeTools", () => {
  test.each([
    ["a pick without fields", [{ op: "pick" }]],
    ["an unknown operation", [{ op: "map", expression: "x" }]],
    ["a filter without a condition", [{ op: "filter" }]],
  ])("%s from the JSON editor is reported, not evaluated", (_, transform) => {
    const template = withTransform(twoAgents(), transform);
    const edge = template.edges[0]!;
    const { harness } = renderWithGraphEditor(template, () => (
      <GraphEdgeEditor edgeId={edge.id} diagnostics={undefined} />
    ));
    expect(screen.getByText(/The transforms are incomplete/)).toBeDefined();
    // Repaired in place, without remounting the designer.
    const field = screen.getByLabelText(/^Transforms/) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: '[{"op": "pick", "fields": ["summary"]}]' } });
    expect(harness.current().edges[0]!.transform).toEqual([{ op: "pick", fields: ["summary"] }]);
    expect(screen.queryByText(/The transforms are incomplete/) === null).toBe(true);
  });

  test("an incomplete list typed into the transforms field stays editable with its error", () => {
    const template = twoAgents();
    const { harness } = renderWithGraphEditor(template, () => (
      <GraphEdgeEditor edgeId={template.edges[0]!.id} diagnostics={undefined} />
    ));
    const field = screen.getByLabelText(/^Transforms/) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: '[{"op": "pick"}]' } });
    expect(screen.getByRole("alert").textContent).toContain('"fields"');
    expect(field.value).toBe('[{"op": "pick"}]');
    expect(harness.current().edges[0]!.transform).toBeUndefined();
  });

  test("picking fields edits the edge and can create a matching input structure", () => {
    const template = twoAgents();
    const { harness } = renderWithGraphEditor(template, () => (
      <GraphEdgeEditor edgeId={template.edges[0]!.id} diagnostics={undefined} />
    ));
    fireEvent.click(screen.getByLabelText("summary"));
    expect(harness.current().edges[0]!.transform).toEqual([{ op: "pick", fields: ["summary"] }]);
    fireEvent.click(screen.getByRole("button", { name: "Create matching input structure" }));
    const current = harness.current();
    expect(current.types).toHaveLength(2);
    const consumer = current.nodes[1]!;
    expect(consumer.inputs![0]!.type).toBe(graphTypeRef(current.types![1]!));
    expect(compile(current).diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });

  test("a projection of a large reference type gets a structure within value limits", () => {
    const matching = graphMatchingInputStructure(
      [],
      {
        type: "object",
        additionalProperties: false,
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      { maxBytes: 16 * 1024 * 1024, maxStringBytes: 16 * 1024 * 1024, maxItems: 50_000 },
    );
    if ("error" in matching) throw Error(matching.error);
    expect(matching.narrowed).toBe(true);
    expect(matching.def.storage).toBe("value");
    expect(matching.def.budgets.maxBytes).toBe(GRAPH_TEMPLATE_BOUNDS.maxValueArtifactBytes);
    expect(matching.def.budgets.maxStringBytes).toBe(GRAPH_TEMPLATE_BOUNDS.maxValueArtifactBytes);
    expect(matching.def.budgets.maxItems).toBe(GRAPH_TEMPLATE_BOUNDS.maxArtifactItems);
    const errors = new FieldErrorCollector(5);
    checkArtifactTypeDef(matching.def, "", errors);
    expect(errors.errors).toEqual([]);
    const small = graphMatchingInputStructure([], matching.def.schema, { maxBytes: 1024 });
    expect("error" in small ? small.error : small.narrowed).toBe(false);
  });

  test("a condition is never inserted on the last direct edge of a continued session", () => {
    const template = twoAgents();
    const [source, consumer] = template.nodes as [GraphAgentNode, GraphAgentNode];
    consumer.role = source.role;
    consumer.session = { mode: "continue", from: source.id };
    expect(
      compile(template).diagnostics.filter((d) => d.code === "session-not-predecessor"),
    ).toEqual([]);
    const edge = template.edges[0]!;
    expect(graphEdgeKeepsSession(template, edge)).toBe(true);
    expect(insertGraphCondition(template, edge, rule)).toBeNull();

    // With a second direct edge from the same session, the split keeps one.
    consumer.inputs = [...consumer.inputs!, { ...consumer.inputs![0]!, name: "again" }];
    template.edges.push({
      id: "again",
      from: edge.from,
      to: { node: consumer.id, port: "again" },
    });
    expect(graphEdgeKeepsSession(template, edge)).toBe(false);
    const split = insertGraphCondition(template, edge, rule);
    expect(split).not.toBeNull();
    expect(
      compile(split!.template).diagnostics.filter((d) => d.code === "session-not-predecessor"),
    ).toEqual([]);
  });

  test("the inspector explains why a continued session's edge cannot take a condition", () => {
    const template = twoAgents();
    const [source, consumer] = template.nodes as [GraphAgentNode, GraphAgentNode];
    consumer.role = source.role;
    consumer.session = { mode: "continue", from: source.id };
    renderWithGraphEditor(template, () => (
      <GraphEdgeEditor edgeId={template.edges[0]!.id} diagnostics={undefined} />
    ));
    expect(screen.getByText(/continues the session of/)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Insert condition" }) === null).toBe(true);
  });
});
