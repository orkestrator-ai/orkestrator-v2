import { graphLaunchParams } from "@orkestrator/protocol/graphs/launch";
import { useState } from "react";
import { evaluateGraphPredicate } from "@orkestrator/protocol/graphs/predicates";
import {
  isGraphRunInputRef,
  type GraphNodeSpec,
  type GraphTemplateV1,
} from "@orkestrator/protocol/graphs/template";
import { graphMockValue } from "@orkestrator/protocol/graphs/mock";
import {
  validateGraphArtifactValue,
  type GraphValueType,
  type GraphTypeLibrary,
} from "@orkestrator/protocol/graphs/types";
import { useGraphEditor } from "./graph-editor-context";
import { graphNodePredicateScopeFor, graphPredicatePathSuggestions } from "./graph-designer-scopes";
import { FIELD_CLASS } from "./graph-form-controls";

/**
 * The `choices` of the decision port feeding `port`, when every producer
 * agrees: the compiler narrows a condition's scope the same way, so the
 * preview neither suggests nor accepts a value the producer cannot submit.
 */
export function graphRuleProducerChoices(
  template: GraphTemplateV1,
  node: string,
  port: string,
): string[] | undefined {
  const sources = [
    ...template.edges.filter((e) => e.to.node === node && e.to.port === port).map((e) => e.from),
    ...(template.loops ?? []).flatMap((loop) =>
      loop.carry.filter((c) => c.to.node === node && c.to.port === port).map((c) => c.from),
    ),
  ];
  const choices = sources.map((from) => {
    if (isGraphRunInputRef(from) || from.outlet !== undefined) return undefined;
    const source = template.nodes.find((n) => n.id === from.node);
    if (!source || !("outputs" in source)) return undefined;
    return source.outputs?.find((output) => output.name === from.port)?.choices;
  });
  const first = choices[0];
  return first !== undefined && choices.every((entry) => entry === first) ? first : undefined;
}

function example(type: GraphValueType, choices?: string[]): unknown {
  if (type.kind === "list") return [example(type.element, choices)];
  return type.kind === "named"
    ? graphMockValue(type.definition, "example", choices ? { choices } : {}).value
    : null;
}
function valid(type: GraphValueType, value: unknown, choices?: string[]): boolean {
  if (type.kind === "list")
    return Array.isArray(value) && value.every((v) => valid(type.element, v, choices));
  return (
    type.kind === "named" &&
    validateGraphArtifactValue(type.definition, value, choices ? { choices } : {}).length === 0
  );
}
function record(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === "object" && !Array.isArray(x);
}
/** The preview's starting sample: each input's example and the parameters' defaults. */
export function graphRuleSample(
  template: GraphTemplateV1,
  node: GraphNodeSpec,
  library: GraphTypeLibrary,
) {
  return {
    inputs: Object.fromEntries(
      (node.inputs ?? []).map((p) => {
        const type = library.resolve(p.type);
        return [
          p.name,
          type.ok ? example(type.type, graphRuleProducerChoices(template, node.id, p.name)) : null,
        ];
      }),
    ),
    params: Object.fromEntries(template.parameters.map((p) => [p.key, p.default])),
  };
}

export function previewRule(
  template: GraphTemplateV1,
  node: GraphNodeSpec,
  library: GraphTypeLibrary,
  text: string,
) {
  if (text.length > 100000) return "Use a smaller sample.";
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return "Enter valid JSON.";
  }
  if (!record(data) || !record(data.inputs) || !record(data.params))
    return "Provide inputs and params objects.";
  const values = data.inputs,
    params = data.params;
  for (const port of node.inputs ?? []) {
    if (!Object.hasOwn(values, port.name)) {
      if (port.required !== false) return "Skipped · missing " + port.name;
      continue;
    }
    const type = library.resolve(port.type);
    const choices = graphRuleProducerChoices(template, node.id, port.name);
    if (!type.ok || !valid(type.type, values[port.name], choices))
      return "Invalid sample for " + port.name + " · expected " + port.type;
  }
  const launch = graphLaunchParams(
    template.parameters,
    params as Record<string, string | number | boolean | null>,
  );
  if (launch.issues.length) return "Invalid sample · " + launch.issues[0];
  const env = { values, params: launch.params, run: { iteration: 1 } };
  if (node.when) {
    const result = evaluateGraphPredicate(node.when, env);
    if (result.error) return "Invalid condition";
    if (!result.value)
      return result.truth === "unknown"
        ? "Skipped · unknown " + result.unknownPaths.join(", ")
        : "Skipped · condition is false";
  }
  if (node.kind !== "gate") return "Runs · condition is true";
  const missing: string[] = [];
  for (const [index, b] of node.branches.entries()) {
    const result = evaluateGraphPredicate(b.when, env);
    if (result.error) return "Invalid rule " + (index + 1);
    if (result.value) return "Rule " + (index + 1) + " → " + b.to;
    missing.push(...result.unknownPaths);
  }
  return (
    (node.otherwise ? "Otherwise → " + node.otherwise : "No match · path ends") +
    (missing.length ? " · unknown " + missing.join(", ") : "")
  );
}

function SampleChoices({
  node,
  sample,
  onChange,
}: {
  node: GraphNodeSpec;
  sample: string;
  onChange: (text: string) => void;
}) {
  const { template, library, plan } = useGraphEditor();
  let data: unknown;
  try {
    data = JSON.parse(sample);
  } catch {
    return null;
  }
  if (!record(data) || !record(data.inputs)) return null;
  const inputs = data.inputs;
  const fields = graphPredicatePathSuggestions(
    graphNodePredicateScopeFor(template, library, node, plan),
  );
  return fields.map(({ path, choices }) => {
    if (!choices?.length) return null;
    const parts = path.split(".");
    const key = parts.pop()!;
    let parent = inputs;
    for (const part of parts) {
      if (!Object.hasOwn(parent, part)) return null;
      const child = parent[part];
      if (!record(child)) return null;
      parent = child;
    }
    if (!Object.hasOwn(parent, key)) return null;
    return (
      <label className="grid gap-1" key={path}>
        Sample · {path}
        <select
          className={FIELD_CLASS}
          value={choices.indexOf(parent[key] as string | boolean | number | null)}
          onChange={(event) => {
            parent[key] = choices[Number(event.target.value)];
            onChange(JSON.stringify(data, null, 2));
          }}
        >
          <option value={-1} disabled>
            Choose a value…
          </option>
          {choices.map((v, i) => (
            <option key={i} value={i}>
              {String(v)}
            </option>
          ))}
        </select>
      </label>
    );
  });
}

export function GraphRulePreview({ node }: { node: GraphNodeSpec }) {
  const { library, template } = useGraphEditor();
  const [text, setText] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  if (!node.when && node.kind !== "gate") return null;
  const sample = !open
    ? ""
    : (text ?? JSON.stringify(graphRuleSample(template, node, library), null, 2));
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)} className="text-xs">
      <summary className="cursor-pointer font-medium">Try a value</summary>
      {open ? (
        <div className="mt-1 grid gap-2">
          <p>Prediction for iteration 1. Sample changes stay here.</p>
          <SampleChoices node={node} sample={sample} onChange={setText} />
          <textarea
            className={FIELD_CLASS + " h-36 font-mono"}
            rows={7}
            aria-label="Rule sample"
            value={sample}
            onChange={(e) => setText(e.target.value)}
          />
          <output>{previewRule(template, node, library, sample)}</output>
          <button className="text-left underline" onClick={() => setText(null)}>
            Reset sample
          </button>
        </div>
      ) : null}
    </details>
  );
}
