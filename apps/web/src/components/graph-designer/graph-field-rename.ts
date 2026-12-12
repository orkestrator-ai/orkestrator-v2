import type { GraphTemplateV1, ArtifactTypeDef } from "@orkestrator/protocol/graphs/template";
import { mapGraphPredicatePaths } from "./graph-designer-edits";
import { graphTypeRef } from "./graph-designer-types";

type Schema = Record<string, unknown>;
function object(value: unknown): value is Schema {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// The field form retains the child's identity when it renames a property.
// JSON replacements do not. Never infer a rename from similar JSON values.
function renamed(a: Schema, b: Schema, parents: string[] = []): string[] | null {
  const before = a.properties,
    after = b.properties;
  if (!object(before) || !object(after) || parents.length > 12) return null;
  for (const [name, child] of Object.entries(before)) {
    if (!object(child) || child === after[name]) continue;
    if (!Object.hasOwn(after, name)) {
      const replacement = Object.keys(after).find(
        (key) => !Object.hasOwn(before, key) && after[key] === child,
      );
      if (replacement) return [...parents, name, replacement];
    } else if (object(after[name])) {
      const inner = renamed(child, after[name], parents.concat(name));
      if (inner) return inner;
    }
  }
  return null;
}

export function followFieldRename(
  template: GraphTemplateV1,
  before: ArtifactTypeDef,
  after: ArtifactTypeDef,
): GraphTemplateV1 {
  const keys = renamed(before.schema, after.schema);
  if (!keys) return template;
  const ref = graphTypeRef(after);
  const parents = keys.slice(0, -2);
  const oldKey = keys.at(-2)!,
    newKey = keys.at(-1)!;
  const oldPath = [...parents, oldKey].join("."),
    newPath = [...parents, newKey].join(".");
  const rename = (path: string) =>
    path === oldPath || path.startsWith(oldPath + ".")
      ? newPath + path.slice(oldPath.length)
      : path;
  const definition = { ...after };
  // The structure's own field references are validated against its schema.
  if (after.items && rename(after.items.path) !== after.items.path)
    definition.items = { ...after.items, path: rename(after.items.path) };
  if (after.sharedFields) definition.sharedFields = after.sharedFields.map(rename);
  if (after.render?.summary)
    definition.render = { ...after.render, summary: after.render.summary.map(rename) };
  if (after.example !== undefined) {
    definition.example = structuredClone(after.example);
    let parent = definition.example;
    for (const k of parents) parent = object(parent) ? parent[k] : undefined;
    if (object(parent) && Object.hasOwn(parent, oldKey) && !Object.hasOwn(parent, newKey)) {
      parent[newKey] = parent[oldKey];
      delete parent[oldKey];
    }
  }
  const nodes = template.nodes.map((n) => {
    const ports = new Set(n.inputs?.filter((p) => p.type === ref).map((p) => p.name));
    if (!ports.size) return n;
    const scoped = (path: string) => {
      const [root, ...fields] = path.split(".");
      return fields.length && ports.has(root!) ? root + "." + rename(fields.join(".")) : path;
    };
    const next = { ...n };
    if (next.when) next.when = mapGraphPredicatePaths(next.when, scoped);
    if (next.kind === "gate")
      next.branches = next.branches.map((b) => ({
        ...b,
        when: mapGraphPredicatePaths(b.when, scoped),
      }));
    if (next.kind === "agent" && "template" in next.prompt)
      next.prompt = {
        ...next.prompt,
        template: next.prompt.template.replace(
          /({{\s*[#^/]?\s*input\.)([\w.]+)(?=\s*}})/g,
          (_, prefix, path) => prefix + scoped(path),
        ),
      };
    return next;
  });
  const edges = template.edges.map((edge) => {
    const from = edge.from;
    if (!edge.transform) return edge;
    const producer = "node" in from ? nodes.find((n) => n.id === from.node) : undefined;
    const type =
      "input" in from
        ? template.inputs.find((p) => p.name === from.input)?.type
        : producer &&
          ("outputs" in producer && !from.outlet ? producer.outputs : producer.inputs)?.find(
            (p) => p.name === from.port,
          )?.type;
    if (type !== ref && type !== "list<" + ref + ">") return edge;
    let direct = true;
    return {
      ...edge,
      transform: edge.transform.map((op) => {
        if (!direct) return op;
        if (op.op === "filter") return { ...op, where: mapGraphPredicatePaths(op.where, rename) };
        if (op.op === "limit") return op;
        direct = false;
        if (op.op === "pick") return { ...op, fields: op.fields.map(rename) };
        if (op.op === "flatten") return { ...op, path: rename(op.path) };
        return op;
      }),
    };
  });
  return {
    ...template,
    nodes,
    edges,
    types: (template.types ?? []).map((d) => (d === after ? definition : d)),
  };
}
