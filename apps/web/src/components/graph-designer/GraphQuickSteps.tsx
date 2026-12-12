import { useState } from "react";
import type {
  GraphAgentNode,
  GraphGateNode,
  GraphTemplateV1,
} from "@orkestrator/protocol/graphs/template";
import type { GraphTypeLibrary } from "@orkestrator/protocol/graphs/types";
import { Button } from "@/components/ui/button";
import { useGraphEditor } from "./graph-editor-context";
import { GraphStructures, assignStructure } from "./GraphStructures";
import { graphTypeRef } from "./graph-designer-types";
import { TypeRefField } from "./GraphPortsEditor";
import { FormSection, FIELD_CLASS } from "./graph-form-controls";
import {
  graphConnectionVerdict,
  applyGraphConnection,
  type GraphConnectEnd,
} from "./graph-designer-connect";
import { graphNodePredicateScopeFor, graphPredicatePathSuggestions } from "./graph-designer-scopes";
import {
  addGraphNode,
  materializeGraphLayout,
  graphLoopOf,
  updateGraphNode,
} from "./graph-designer-edits";
import { GRAPH_OUTPUTS_NODE_ID, GRAPH_INPUTS_NODE_ID } from "./graph-designer-layout";

export function connectNext(
  template: GraphTemplateV1,
  library: GraphTypeLibrary,
  source: GraphConnectEnd,
  target: string,
) {
  let draft = template;
  let id = target;
  if (target === "$next" || target === "$branch") {
    const layout = materializeGraphLayout(template);
    const point = layout[source.node] ?? { x: -330, y: 0 };
    const position = { x: point.x + 330, y: point.y };
    while (
      Object.values(layout).some(
        (p) => Math.abs(p.x - position.x) < 270 && Math.abs(p.y - position.y) < 190,
      )
    )
      position.y += 210;
    const loop = graphLoopOf(template, source.node);
    const added = addGraphNode(
      template,
      target === "$branch" ? { kind: "gate" } : { kind: "agent" },
      position,
      loop ? { loopId: loop.id } : {},
    );
    draft = added.template;
    id = added.nodeId;
  }
  const verdict = graphConnectionVerdict(draft, library, source, { node: id, handle: "in:+" });
  if (!verdict.ok) return verdict;
  let connected = applyGraphConnection(draft, library, verdict).template;
  if (target === "$branch") {
    connected = updateGraphNode(connected, id, (gate) => {
      if (gate.kind !== "gate") return gate;
      const port = gate.inputs?.[0];
      if (!port) return gate;
      const fields = graphPredicatePathSuggestions(
        graphNodePredicateScopeFor(connected, library, gate, null),
      );
      const field = fields.find(
        (f) => f.choices?.length && (f.path === port.name || f.path.startsWith(port.name + ".")),
      );
      const first = field?.choices?.[0];
      return {
        ...gate,
        label: "Condition",
        branches: [
          {
            to: "matched",
            when:
              field && first !== undefined
                ? { path: field.path, op: "eq", value: first }
                : { path: port.name, op: "exists" },
          },
        ],
        otherwise: "other",
      };
    });
  }
  return { ok: true as const, id, template: connected };
}

export function NextStep({ source }: { source: GraphConnectEnd }) {
  const { template, edit, library, select } = useGraphEditor();
  const [error, setError] = useState("");
  function connect(target: string) {
    const result = connectNext(template, library, source, target);
    if (!result.ok) {
      setError(result.reason);
      return;
    }
    setError("");
    edit("Connect next step", () => result.template);
    select(result.id === GRAPH_OUTPUTS_NODE_ID ? null : { kind: "node", id: result.id });
  }
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        <Button size="sm" variant="outline" onClick={() => connect("$next")}>
          + Next step
        </Button>
        <select
          className={FIELD_CLASS}
          aria-label={"Connect " + source.handle + " to"}
          value=""
          onChange={(e) => connect(e.target.value)}
        >
          <option value="" disabled>
            Connect to…
          </option>
          <option value="$branch">Branch · add condition</option>
          {source.node !== GRAPH_INPUTS_NODE_ID ? (
            <option value={GRAPH_OUTPUTS_NODE_ID}>End · graph result</option>
          ) : null}
          {template.nodes
            .filter((n) => n.id !== source.node)
            .map((n) => (
              <option key={n.id} value={n.id}>
                {n.label || n.id}
              </option>
            ))}
        </select>
      </div>
      {error ? (
        <p className="text-xs text-failure" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function graphAvailableSources(
  template: GraphTemplateV1,
  library: GraphTypeLibrary,
  node: GraphAgentNode,
) {
  const edges = template.edges.filter((e) => e.to.node === node.id);
  return [
    ...template.inputs.map((p) => ({
      node: GRAPH_INPUTS_NODE_ID,
      handle: "out:" + p.name,
      label: "Start · " + p.name,
    })),
    ...template.nodes.flatMap((n) =>
      "outputs" in n
        ? (n.outputs ?? []).map((p) => ({
            node: n.id,
            handle: "out:" + p.name,
            label: (n.label || n.id) + " · " + p.name,
          }))
        : [],
    ),
  ]
    .filter(
      (s) =>
        !edges.some(
          (e) =>
            ("input" in e.from ? GRAPH_INPUTS_NODE_ID : e.from.node) === s.node &&
            s.handle === "out:" + ("input" in e.from ? e.from.input : e.from.port),
        ),
    )
    .flatMap((source) => {
      const verdict = graphConnectionVerdict(template, library, source, {
        node: node.id,
        handle: "in:+",
      });
      if (!verdict.ok || verdict.plan.kind !== "new-input") return [];
      return [{ ...source, verdict, port: { name: verdict.plan.name, type: verdict.plan.type } }];
    });
}
export function GraphReceives({ node }: { node: GraphAgentNode }) {
  const { template, select, library, edit } = useGraphEditor();
  const edges = template.edges.filter((e) => e.to.node === node.id);
  const sources = graphAvailableSources(template, library, node);
  return (
    <FormSection title="Receives">
      {edges.map((edge) => {
        const from = edge.from;
        const name =
          "input" in from
            ? "Start · " + from.input
            : (template.nodes.find((n) => n.id === from.node)?.label || from.node) +
              " · " +
              from.port;
        return (
          <button
            key={edge.id}
            type="button"
            className="w-full rounded border border-border text-left p-2 text-xs hover:bg-accent"
            onClick={() => select({ kind: "edge", id: edge.id })}
          >
            {name} → {edge.to.port}{" "}
            <span className="text-muted-foreground">
              {node.inputs?.find((p) => p.name === edge.to.port)?.type}
            </span>
          </button>
        );
      })}
      {sources.length ? (
        <select
          aria-label="Connect data"
          className={FIELD_CLASS}
          value=""
          onChange={(e) => {
            const source = sources[Number(e.target.value)];
            if (!source) return;
            edit("Connect data", (t) => applyGraphConnection(t, library, source.verdict).template);
          }}
        >
          <option value="" disabled>
            + Connect data…
          </option>
          {sources.map((s, index) => (
            <option key={s.node + s.handle} value={index}>
              {s.label}
            </option>
          ))}
        </select>
      ) : null}
      {!edges.length && !sources.length ? (
        <p className="text-xs text-muted-foreground">
          No inputs. Connect an earlier result or add a Start input.
        </p>
      ) : null}
    </FormSection>
  );
}

export function GraphReturns({ node }: { node: GraphAgentNode }) {
  const { template, edit, library } = useGraphEditor();
  return (
    <FormSection title="Returns">
      {node.outputs?.map((p) => {
        const index = template.types?.findIndex((d) => graphTypeRef(d) === p.type) ?? -1;
        const source = { id: node.id, port: p.name };
        return (
          <div key={p.name} className="grid gap-2">
            <div className="flex items-end gap-1">
              <div className="min-w-0 flex-1">
                <TypeRefField
                  label={p.name}
                  value={p.type}
                  allowList={false}
                  library={library}
                  onChange={(type) =>
                    edit("Change output structure", (t) => assignStructure(t, source, type))
                  }
                />
              </div>
              <GraphStructures source={source} {...(index >= 0 ? { initialIndex: index } : {})} />
            </div>
            <NextStep source={{ node: node.id, handle: "out:" + p.name }} />
          </div>
        );
      })}
    </FormSection>
  );
}
export function GraphRoutes({ node }: { node: GraphGateNode }) {
  const { template, select } = useGraphEditor();
  return (
    <FormSection title="Choose next">
      <p className="text-xs text-muted-foreground">
        The first matching rule forwards the inputs. Without a match or fallback this path ends.
      </p>
      {[...node.branches.map((b) => b.to), ...(node.otherwise ? [node.otherwise] : [])].map(
        (name, i) => (
          <div className="grid gap-1" key={name}>
            <p className="text-xs font-medium">
              {name === node.otherwise ? "Otherwise" : i + 1 + ". " + name}
              {template.edges
                .filter(
                  (e) => "node" in e.from && e.from.node === node.id && e.from.outlet === name,
                )
                .map((e) => (
                  <button
                    key={e.id}
                    className="ml-1 underline"
                    onClick={() => select({ kind: "node", id: e.to.node })}
                  >
                    → {template.nodes.find((n) => n.id === e.to.node)?.label || e.to.node}
                  </button>
                ))}
            </p>
            <NextStep source={{ node: node.id, handle: "outlet:" + name }} />
          </div>
        ),
      )}
    </FormSection>
  );
}
