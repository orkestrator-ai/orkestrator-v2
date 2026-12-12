import { useState } from "react";
import { FieldErrorCollector } from "@orkestrator/protocol/field-validation";
import {
  checkArtifactTypeDef,
  type ArtifactTypeBudgets,
  type ArtifactTypeDef,
} from "@orkestrator/protocol/graphs/artifact-type-def";
import {
  graphFilterPredicateScope,
  type GraphPredicate,
} from "@orkestrator/protocol/graphs/predicates";
import {
  graphEdgeTransformErrors,
  isGraphRunInputRef,
  type GraphEdgeSpec,
  type GraphGateNode,
  type GraphTemplateV1,
  type GraphEdgeTransform,
} from "@orkestrator/protocol/graphs/template";
import { graphListType, graphValueTypeElement } from "@orkestrator/protocol/graphs/types";
import { graphEdgeTransformsResultType } from "@orkestrator/protocol/graphs/type-assignability";
import { GRAPH_TEMPLATE_BOUNDS } from "@orkestrator/protocol/graphs/grammar";
import { Button } from "@/components/ui/button";
import { GraphPredicateEditor } from "./GraphPredicateEditor";
import { useGraphEditor } from "./graph-editor-context";
import { graphNodePredicateScopeFor } from "./graph-designer-scopes";
import {
  addGraphNode,
  graphLoopOf,
  uniqueGraphId,
  materializeGraphLayout,
  updateGraphNode,
} from "./graph-designer-edits";
import { blankGraphCustomType, graphTypeRef, graphSchemaFieldPaths } from "./graph-designer-types";
import { CheckboxField, NumberField, FormSection } from "./graph-form-controls";

function receivingPort(template: GraphTemplateV1, edge: GraphEdgeSpec) {
  return template.nodes
    .find((n) => n.id === edge.to.node)
    ?.inputs?.find((p) => p.name === edge.to.port);
}
/**
 * The edge is the last direct link from the session its target continues:
 * a gate in between would leave the continued session with no predecessor
 * (`session-not-predecessor`).
 */
export function graphEdgeKeepsSession(template: GraphTemplateV1, edge: GraphEdgeSpec): boolean {
  if (isGraphRunInputRef(edge.from)) return false;
  const target = template.nodes.find((n) => n.id === edge.to.node);
  if (target?.kind !== "agent" || target.session?.mode !== "continue") return false;
  const from = target.session.from;
  if (edge.from.node !== from) return false;
  const otherEdge = template.edges.some(
    (e) =>
      e !== edge && e.to.node === target.id && !isGraphRunInputRef(e.from) && e.from.node === from,
  );
  const carry = (template.loops ?? []).some((loop) =>
    loop.carry.some((c) => c.to.node === target.id && c.from.node === from),
  );
  return !otherEdge && !carry;
}

function simplePath(template: GraphTemplateV1, edge: GraphEdgeSpec) {
  const port = receivingPort(template, edge);
  return (
    port &&
    !edge.zip &&
    !port.collect &&
    !port.firstIterationFrom &&
    !graphEdgeKeepsSession(template, edge) &&
    !template.edges.some(
      (e) => e !== edge && e.to.node === edge.to.node && e.to.port === edge.to.port,
    )
  );
}

/**
 * A value structure for the fields an edge delivers: the source's budgets
 * kept within a value artifact's limits (a projection of a reference type
 * inherits its much larger byte budget). `narrowed` when a limit shrank.
 */
export function graphMatchingInputStructure(
  existing: readonly string[],
  schema: ArtifactTypeDef["schema"],
  budgets: ArtifactTypeBudgets,
): { def: ArtifactTypeDef; narrowed: boolean } | { error: string } {
  const def = blankGraphCustomType(existing);
  delete def.example;
  def.schema = schema;
  const maxBytes = Math.min(budgets.maxBytes, GRAPH_TEMPLATE_BOUNDS.maxValueArtifactBytes);
  const next: ArtifactTypeBudgets = { maxBytes };
  if (budgets.maxStringBytes !== undefined)
    next.maxStringBytes = Math.min(budgets.maxStringBytes, maxBytes);
  if (budgets.maxItems !== undefined)
    next.maxItems = Math.min(budgets.maxItems, GRAPH_TEMPLATE_BOUNDS.maxArtifactItems);
  def.storage = "value";
  def.budgets = next;
  const errors = new FieldErrorCollector(1);
  checkArtifactTypeDef(def, "", errors);
  const [error] = errors.errors;
  if (error) return { error: error.message };
  return {
    def,
    narrowed:
      maxBytes < budgets.maxBytes ||
      next.maxStringBytes !== budgets.maxStringBytes ||
      next.maxItems !== budgets.maxItems,
  };
}

export function insertGraphCondition(
  template: GraphTemplateV1,
  edge: GraphEdgeSpec,
  when: GraphPredicate,
) {
  const port = receivingPort(template, edge);
  if (!port || !simplePath(template, edge)) return null;
  const layout = materializeGraphLayout(template);
  const end = layout[edge.to.node]!;
  const start = isGraphRunInputRef(edge.from) ? undefined : layout[edge.from.node];
  const direction = start && start.x > end.x ? -1 : 1;
  const gap = start ? Math.abs(end.x - start.x) : 0;
  const shift = Math.max(0, 660 - gap);
  for (const [key, p] of Object.entries(layout)) {
    if ((p.x - end.x) * direction >= 0 && key !== ("node" in edge.from ? edge.from.node : ""))
      layout[key] = { ...p, x: p.x + direction * shift };
  }
  const position = {
    x: (start?.x ?? end.x) + (direction * (gap + shift)) / 2,
    y: ((start?.y ?? end.y) + end.y) / 2,
  };
  const loop = graphLoopOf(template, edge.to.node);
  const created = addGraphNode(
    { ...template, layout },
    { kind: "gate" },
    position,
    loop ? { loopId: loop.id } : {},
  );
  const id = created.nodeId;
  const gate: GraphGateNode = {
    kind: "gate",
    id,
    label: "Condition",
    inputs: [{ name: port.name, type: port.type }],
    branches: [{ to: "matched", when }],
  };
  const next = updateGraphNode(created.template, id, () => gate);
  const outgoing: GraphEdgeSpec = {
    id: uniqueGraphId(
      "matched",
      template.edges.map((e) => e.id),
    ),
    from: { node: id, port: port.name, outlet: "matched" },
    to: edge.to,
  };
  return {
    id,
    template: {
      ...next,
      edges: template.edges.flatMap((e) =>
        e === edge ? [{ ...e, to: { node: id, port: port.name } }, outgoing] : [e],
      ),
    },
  };
}

function shapeOf(result: ReturnType<typeof graphEdgeTransformsResultType> | null) {
  return result?.ok ? graphValueTypeElement(result.type) : null;
}

export function GraphEdgeTools({ edge }: { edge: GraphEdgeSpec }) {
  const { template, edit, library, select } = useGraphEditor();
  const port = receivingPort(template, edge);
  const [condition, setCondition] = useState<GraphPredicate>();
  if (!port) return null;
  const candidate: GraphGateNode = {
    kind: "gate",
    id: "condition",
    inputs: [{ name: port.name, type: port.type }],
    branches: [],
  };
  const scope = graphNodePredicateScopeFor(template, library, candidate, null);
  const from = edge.from;
  const producer = "node" in from ? template.nodes.find((n) => n.id === from.node) : null;
  const source =
    "input" in from
      ? template.inputs.find((p) => p.name === from.input)
      : producer &&
        ("outputs" in producer && !from.outlet ? producer.outputs : producer.inputs)?.find(
          (p) => p.name === from.port,
        );
  const resolved = source && library.resolve(source.type);
  const original = resolved?.ok
    ? producer && "replicate" in producer && producer.replicate && !edge.zip
      ? graphListType(resolved.type)
      : resolved.type
    : null;
  const ops = edge.transform ?? [];
  // An incomplete list (edited as JSON) is never evaluated: the forms below
  // assume whole operations.
  const transformErrors = graphEdgeTransformErrors(ops);
  const supported =
    original &&
    transformErrors.length === 0 &&
    ops.every(
      (op, i) =>
        ["filter", "limit", "pick"].indexOf(op.op) >
        ["filter", "limit", "pick"].indexOf(ops[i - 1]?.op ?? ""),
    );
  const pick = ops.find((o) => o.op === "pick");
  const filter = ops.find((o) => o.op === "filter");
  const limit = ops.find((o) => o.op === "limit");
  const element = original && graphValueTypeElement(original).element;
  const fields = element
    ? graphSchemaFieldPaths(element.kind === "named" ? element.definition.schema : element.schema)
    : [];
  const restriction = original && graphFilterPredicateScope(original);
  const result =
    supported && original ? graphEdgeTransformsResultType(original, ops, library) : null;
  const matching =
    shapeOf(result)?.element.kind === "shape"
      ? (() => {
          const element = shapeOf(result)!.element;
          return element.kind === "shape"
            ? graphMatchingInputStructure(
                (template.types ?? []).map((d) => d.name),
                element.schema,
                element.budgets,
              )
            : null;
        })()
      : null;
  const shape = shapeOf(result);
  const change = (op: GraphEdgeTransform["op"], value?: GraphEdgeTransform) => {
    const list = ops.filter((o) => o.op !== op);
    if (value) list.push(value);
    const order = ["filter", "limit", "pick"];
    list.sort((a, b) => order.indexOf(a.op) - order.indexOf(b.op));
    edit("Change data delivery", (t) => ({
      ...t,
      edges: t.edges.map((e) => {
        if (e.id !== edge.id) return e;
        const next = { ...e };
        if (list.length) next.transform = list;
        else delete next.transform;
        return next;
      }),
    }));
  };
  return (
    <>
      <FormSection title="Add condition">
        {simplePath(template, edge) ? (
          <>
            <p className="text-xs text-muted-foreground">
              Insert a Condition node here. A match continues to {edge.to.node}. Add another route
              on the new node.
            </p>
            <GraphPredicateEditor
              label="Continue if"
              optional
              value={condition}
              scope={scope}
              onChange={setCondition}
            />
            {condition ? (
              <Button
                size="sm"
                onClick={() => {
                  const next = insertGraphCondition(template, edge, condition);
                  if (!next) return;
                  edit("Insert condition", () => next.template);
                  select({ kind: "node", id: next.id });
                }}
              >
                Insert condition
              </Button>
            ) : null}
          </>
        ) : graphEdgeKeepsSession(template, edge) ? (
          <p className="text-xs text-muted-foreground">
            {edge.to.node} continues the session of {"node" in edge.from ? edge.from.node : ""},
            which needs this direct edge. To run it only sometimes, set Runs when on {edge.to.node}{" "}
            instead.
          </p>
        ) : (
          <p>Use a separate gate before joining or zipping paths.</p>
        )}
      </FormSection>
      {supported ? (
        <FormSection title="Data to send">
          {restriction?.ok ? (
            <>
              <GraphPredicateEditor
                label="Filter list"
                optional
                value={filter?.where}
                scope={restriction.scope}
                onChange={(where) => change("filter", where ? { op: "filter", where } : undefined)}
              />
              <NumberField
                label="Limit results"
                value={limit?.count}
                min={1}
                optional
                integer
                onCommit={(count) =>
                  change("limit", count === undefined ? undefined : { op: "limit", count })
                }
              />
            </>
          ) : null}
          {fields.length ? (
            <details open={!!pick}>
              <summary className="text-xs cursor-pointer">
                Select fields · {pick ? pick.fields.length : "All"}
              </summary>
              <p className="my-1 text-xs text-muted-foreground">
                Leave all unchecked to send the whole result.
              </p>
              {fields.map((f) => (
                <CheckboxField
                  key={f.path}
                  label={f.path}
                  checked={!!pick?.fields.includes(f.path)}
                  onChange={(checked) => {
                    const selected = pick?.fields ?? [];
                    const next = checked
                      ? [...selected, f.path]
                      : selected.filter((p) => p !== f.path);
                    change("pick", next.length ? { op: "pick", fields: next } : undefined);
                  }}
                />
              ))}
              {shape?.element.kind === "shape" && simplePath(template, edge) && matching ? (
                <>
                  {"error" in matching ? (
                    <p className="text-xs text-failure">
                      A matching structure cannot be made: {matching.error}
                    </p>
                  ) : matching.narrowed ? (
                    <p className="text-xs text-muted-foreground">
                      The new structure holds at most{" "}
                      {Math.round(matching.def.budgets.maxBytes / 1024)} KiB: a delivered value
                      larger than that is refused.
                    </p>
                  ) : null}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={
                      "error" in matching ||
                      (template.types?.length ?? 0) >= GRAPH_TEMPLATE_BOUNDS.maxTypes
                    }
                    onClick={() => {
                      if ("error" in matching) return;
                      const def = matching.def;
                      const type =
                        "list<".repeat(shape.listDepth) +
                        graphTypeRef(def) +
                        ">".repeat(shape.listDepth);
                      edit("Match input to selected fields", (t) =>
                        updateGraphNode(
                          { ...t, types: [...(t.types ?? []), def] },
                          edge.to.node,
                          (n) => ({
                            ...n,
                            inputs: (n.inputs ?? []).map((p) =>
                              p.name === port.name ? { ...p, type } : p,
                            ),
                          }),
                        ),
                      );
                    }}
                  >
                    Create matching input structure
                  </Button>
                </>
              ) : null}
            </details>
          ) : null}
          {!fields.length && !restriction?.ok ? <p>All of {port.name}</p> : null}
        </FormSection>
      ) : transformErrors.length > 0 ? (
        <p role="alert" className="text-xs text-failure">
          The transforms are incomplete ({transformErrors[0]!.path || "list"}:{" "}
          {transformErrors[0]!.message}). Fix them under Advanced.
        </p>
      ) : (
        <p>Use advanced delivery for this transform sequence.</p>
      )}
    </>
  );
}
