import { useState } from "react";
import { AGENT_PLATFORM_LABELS } from "@orkestrator/protocol/agent-platforms";
import type {
  GraphAgentNode,
  GraphModelDefault,
  GraphTemplateV1,
} from "@orkestrator/protocol/graphs/template";
import { useReviewModelCatalog } from "@/hooks/useBuildLaunchOptions";
import { modelsForAgent } from "@/lib/agent-launch";
import { Button } from "@/components/ui/button";
import { useGraphEditor } from "./graph-editor-context";
import { uniqueGraphId } from "./graph-designer-edits";
import { SelectField } from "./graph-form-controls";

export function setGraphModel(
  template: GraphTemplateV1,
  node: GraphAgentNode | undefined,
  model?: GraphModelDefault,
) {
  if (!node) {
    const next = { ...template };
    if (model) next.defaultModel = model;
    else delete next.defaultModel;
    return next;
  }
  const role = template.roles.find((r) => r.key === node.role);
  if (!role || role.multiplicity !== "one") return template;
  // A continued session keeps its source's agent and model: the node and
  // every agent continuing it (transitively) are bound together.
  const group = graphSessionGroup(template, node.id);
  const shared = template.nodes.some((other) => {
    if (other.kind === "subgraph") return Object.values(other.roles ?? {}).includes(role.key);
    if (other.kind !== "agent") return false;
    if (!group.has(other.id) && other.role === role.key) return true;
    const axes = other.replicate?.over === "cross" ? other.replicate.axes : [other.replicate];
    return axes.some(
      (axis) => axis?.over === "lenses" && axis.lenses.some((lens) => lens.role === role.key),
    );
  });
  const next = { ...role };
  if (model) next.defaultModel = model;
  else delete next.defaultModel;
  if (!shared) return { ...template, roles: template.roles.map((r) => (r === role ? next : r)) };
  next.key = uniqueGraphId(
    node.id,
    template.roles.map((r) => r.key),
  );
  return {
    ...template,
    roles: [...template.roles, next],
    nodes: template.nodes.map((current) =>
      current.kind === "agent" && group.has(current.id) && current.role === role.key
        ? { ...current, role: next.key }
        : current,
    ),
  };
}

/** `nodeId` and every agent node that continues its session, directly or through another. */
export function graphSessionGroup(template: GraphTemplateV1, nodeId: string): Set<string> {
  const group = new Set([nodeId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const node of template.nodes) {
      if (
        node.kind === "agent" &&
        !group.has(node.id) &&
        node.session?.mode === "continue" &&
        group.has(node.session.from)
      ) {
        group.add(node.id);
        grew = true;
      }
    }
  }
  return group;
}
function ModelFields({
  binding,
  onChange,
}: {
  binding: GraphModelDefault;
  onChange: (next: GraphModelDefault) => void;
}) {
  const { projectId, providers } = useGraphEditor();
  const catalog = useReviewModelCatalog(projectId ?? "", !!projectId);
  const models = modelsForAgent(catalog, binding.platform);
  const model = models.find((m) => m.id === (binding.model ?? "default"));
  return (
    <div className="grid gap-2">
      <SelectField
        label="Agent"
        options={providers.map((value) => ({ value, label: AGENT_PLATFORM_LABELS[value] }))}
        value={binding.platform}
        onChange={(platform) => onChange({ platform: platform as GraphModelDefault["platform"] })}
      />
      <SelectField
        label="Model"
        options={[
          { value: "", label: "Agent default" },
          ...models.filter((m) => m.id !== "default").map((m) => ({ value: m.id, label: m.name })),
        ]}
        value={binding.model ?? ""}
        onChange={(id) => onChange({ platform: binding.platform, ...(id ? { model: id } : {}) })}
      />
      <SelectField
        label="Reasoning effort"
        options={[
          { value: "", label: "Model default" },
          ...(model?.reasoningEfforts ?? []).map((value) => ({ value, label: value })),
        ]}
        value={binding.reasoningEffort ?? ""}
        onChange={(effort) => {
          const next = { ...binding };
          if (effort) next.reasoningEffort = effort;
          else delete next.reasoningEffort;
          onChange(next);
        }}
      />
    </div>
  );
}
export function GraphModelDefaults({ node }: { node?: GraphAgentNode }) {
  const { template, edit, providers } = useGraphEditor();
  const [open, setOpen] = useState(false);
  const role = node ? template.roles.find((r) => r.key === node.role) : null;
  if (node?.session?.mode === "continue")
    return (
      <p className="text-muted-foreground">
        Continues {node.session.from} with its agent and model. Choose a fresh session under
        Execution to override them.
      </p>
    );
  if (node && role?.multiplicity !== "one") return <p>Configure panel members at launch.</p>;
  const binding = node ? role?.defaultModel : template.defaultModel;
  const current = binding ?? template.defaultModel;
  const update = (value?: GraphModelDefault) =>
    edit(node ? "Change node model" : "Change graph default", (t) => setGraphModel(t, node, value));
  return (
    <details
      className="text-xs rounded-md border border-border p-2"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">
        {node ? (binding ? "Node override" : "Use graph default") : "Default model"} ·{" "}
        {current
          ? [AGENT_PLATFORM_LABELS[current.platform], current.model, current.reasoningEffort]
              .filter(Boolean)
              .join(" / ")
          : "Choose at launch"}
      </summary>
      {open ? (
        <div className="mt-2 space-y-2">
          {binding ? <ModelFields binding={binding} onChange={update} /> : null}
          <Button
            variant="outline"
            size="sm"
            disabled={!binding && !current && !providers.length}
            onClick={() => update(binding ? undefined : (current ?? { platform: providers[0]! }))}
          >
            {binding
              ? node
                ? "Reset to graph default"
                : "Choose at launch"
              : node
                ? "Override for this node"
                : "Set default model"}
          </Button>
          {node ? (
            <p className="text-muted-foreground">
              Set permissions under Capabilities. Launch policy still applies.
            </p>
          ) : null}
        </div>
      ) : null}
    </details>
  );
}
