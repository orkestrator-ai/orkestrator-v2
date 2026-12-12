import { parseGraphPromptTemplate } from "./prompt-template.js";
import type { GraphAgentNode } from "./template-model.js";

/** Keep user text editable. Expand connected data through the existing evidence
 * renderer so file, summary, size limits and framing match explicit partials. */
export function graphPromptText(node: GraphAgentNode) {
  if (!("template" in node.prompt)) return "";
  const { template, autoInputs } = node.prompt;
  if (!autoInputs) return template;
  // Only an unconditional whole-port partial already includes the data.
  // A reference inside a section may never render.
  const included = new Set<string>();
  if (template.includes(">")) {
    for (const token of parseGraphPromptTemplate(template, { allowPartials: true }).nodes) {
      if (token.kind === "partial") included.add(token.port);
    }
  }
  return [
    template,
    ...(node.inputs ?? [])
      .filter((port) => !included.has(port.name))
      .map((port) => "{{> input." + port.name + "}}"),
  ].join("\n\n");
}
