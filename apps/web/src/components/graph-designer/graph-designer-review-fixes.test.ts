import { describe, expect, test } from "bun:test";
import { compile } from "@orkestrator/protocol/graphs/compile";
import { checkGraphPredicateTypes } from "@orkestrator/protocol/graphs/predicates";
import { FieldErrorCollector } from "@orkestrator/protocol/field-validation";
import {
  validateGraphTemplate,
  type GraphAgentNode,
  type GraphPredicate,
  type GraphTemplateV1,
} from "@orkestrator/protocol/graphs/template";
import { addGraphNode, blankGraphTemplate } from "./graph-designer-edits";
import { graphRuleLabel, graphTemplateTypeLibrary } from "./graph-designer-model";
import { gatedTemplate } from "./graph-designer-kinds.test-fixtures";
import { graphNodePredicateScopeFor, graphPredicatePathSuggestions } from "./graph-designer-scopes";
import { blankGraphCustomType, graphTypeRef } from "./graph-designer-types";
import { assignStructure } from "./GraphStructures";
import { graphSessionGroup, setGraphModel } from "./GraphModelDefaults";
import { graphPredicateOpsFor } from "./GraphPredicateEditor";
import { graphRuleSample, previewRule } from "./GraphRulePreview";
import { followFieldRename } from "./graph-field-rename";
import { graphOutputIsConditional } from "./GraphTemplateEditor";

/** Agents a → b → c with b and c continuing their predecessor; d shares their role. */
function chain(): GraphTemplateV1 {
  let t = blankGraphTemplate({ id: "chain", name: "Chain" });
  for (const [index, id] of ["a", "b", "c", "d"].entries()) {
    const added = addGraphNode(t, { kind: "agent" }, { x: index * 300, y: 0 });
    t = {
      ...added.template,
      nodes: added.template.nodes.map((n) => (n.id === added.nodeId ? { ...n, id } : n)),
    };
  }
  const role = (t.nodes[0] as GraphAgentNode).role;
  t.roles = t.roles.filter((r) => r.key === role);
  t.nodes = t.nodes.map((n) => {
    const node = { ...n, role } as GraphAgentNode;
    if (n.id === "b" || n.id === "c") {
      node.session = { mode: "continue", from: n.id === "b" ? "a" : "b" };
      node.inputs = [{ name: "previous", type: "markdown@1" }];
    }
    node.outputs = [{ name: "result", type: "markdown@1" }];
    return node;
  });
  t.layout = {};
  t.edges = [
    { id: "a-b", from: { node: "a", port: "result" }, to: { node: "b", port: "previous" } },
    { id: "b-c", from: { node: "b", port: "result" }, to: { node: "c", port: "previous" } },
  ];
  return t;
}

const guardErrors = (t: GraphTemplateV1) => {
  const result = validateGraphTemplate(t);
  return result.ok ? [] : result.errors;
};

const errorsOf = (t: GraphTemplateV1) =>
  compile(t)
    .diagnostics.filter((d) => d.severity === "error")
    .map((d) => d.code);

describe("model overrides follow continued sessions", () => {
  test("overriding a session source rebinds its whole chain and leaves the other user alone", () => {
    const t = chain();
    expect(errorsOf(t)).not.toContain("session-role-mismatch");
    expect([...graphSessionGroup(t, "a")].sort()).toEqual(["a", "b", "c"]);
    const changed = setGraphModel(t, t.nodes[0] as GraphAgentNode, {
      platform: "codex",
      model: "custom",
    });
    expect(errorsOf(changed)).not.toContain("session-role-mismatch");
    const roles = Object.fromEntries(changed.nodes.map((n) => [n.id, (n as GraphAgentNode).role]));
    expect(roles.a).toBe(roles.b);
    expect(roles.b).toBe(roles.c);
    expect(roles.d).not.toBe(roles.a);
    expect(changed.roles.find((r) => r.key === roles.d)?.defaultModel).toBeUndefined();
    expect(changed.roles.find((r) => r.key === roles.a)?.defaultModel?.model).toBe("custom");
  });

  test("a chain alone on its role changes the role in place", () => {
    const t = chain();
    t.nodes = t.nodes.filter((n) => n.id !== "d");
    const changed = setGraphModel(t, t.nodes[0] as GraphAgentNode, { platform: "claude" });
    expect(changed.roles).toHaveLength(1);
    expect(changed.roles[0]!.defaultModel).toEqual({ platform: "claude" });
    expect(errorsOf(changed)).not.toContain("session-role-mismatch");
  });
});

describe("decision outputs", () => {
  test("Returns and Define fields drop a decision's choices with its type, and undo can restore them", () => {
    const t = gatedTemplate();
    const before = structuredClone(t);
    const source = { id: "review", port: "decision" };
    const markdown = assignStructure(t, source, "markdown@1");
    const port = (x: GraphTemplateV1) =>
      (x.nodes[0] as GraphAgentNode).outputs!.find((p) => p.name === "decision")!;
    expect(port(markdown)).toEqual({ name: "decision", type: "markdown@1" });
    expect(guardErrors({ ...markdown })).toEqual([]);

    const def = blankGraphCustomType([]);
    const custom = assignStructure({ ...t, types: [def] }, source, graphTypeRef(def));
    expect(port(custom).choices).toBeUndefined();
    expect(guardErrors(custom)).toEqual([]);
    // The edit never touched the template it started from (the undo step).
    expect(port(t).choices).toEqual(["ship", "hold"]);
    expect(t).toEqual(before);
  });
});

describe("field renames", () => {
  test("a rename follows the structure's items, shared fields and summary", () => {
    const base = blankGraphCustomType([]);
    const before = {
      ...base,
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["findings", "title"],
        properties: {
          findings: { type: "array", items: { type: "string" } },
          title: { type: "string" },
        },
      },
      items: { path: "findings", idPrefix: "f" },
      sharedFields: ["title"],
      render: { summary: ["title", "findings"] },
      example: { findings: ["x"], title: "t" },
    };
    const properties = before.schema.properties;
    const after = {
      ...before,
      schema: {
        ...before.schema,
        required: ["issues", "heading"],
        properties: { issues: properties.findings, title: properties.title },
      },
    };
    // One rename per form edit: findings → issues first.
    const t = addGraphNode(
      { ...blankGraphTemplate(), types: [after] },
      { kind: "agent" },
      { x: 0, y: 0 },
    ).template;
    const renamed = followFieldRename(t, before, after).types![0]!;
    expect(renamed.items).toEqual({ path: "issues", idPrefix: "f" });
    expect(renamed.render?.summary).toEqual(["title", "issues"]);
    expect(renamed.example).toEqual({ issues: ["x"], title: "t" });

    const second = {
      ...renamed,
      schema: {
        ...renamed.schema,
        required: ["issues", "heading"],
        properties: {
          issues: properties.findings,
          heading: properties.title,
        },
      },
    };
    const twice = followFieldRename({ ...t, types: [second] }, renamed, second).types![0]!;
    expect(twice.sharedFields).toEqual(["heading"]);
    expect(twice.render?.summary).toEqual(["heading", "issues"]);
    expect(guardErrors({ ...t, types: [twice] })).toEqual([]);
    // The previous definition (the undo step) is untouched.
    expect(before.items.path).toBe("findings");
  });
});

describe("rule previews", () => {
  test("a restricted decision's sample uses an allowed choice and rejects others", () => {
    const t = gatedTemplate();
    const check = t.nodes.find((n) => n.id === "check")!;
    const library = graphTemplateTypeLibrary(t);
    const sample = graphRuleSample(t, check, library);
    expect(["ship", "hold"]).toContain((sample.inputs.decision as { choice: string }).choice);
    expect(previewRule(t, check, library, JSON.stringify(sample))).not.toContain("Invalid");
    const pasted = {
      ...sample,
      inputs: { ...sample.inputs, decision: { choice: "simplicity", rationale: "why" } },
    };
    expect(previewRule(t, check, library, JSON.stringify(pasted))).toContain(
      "Invalid sample for decision",
    );
  });
});

describe("predicate forms", () => {
  test("operators match what the predicate checker accepts", () => {
    expect(graphPredicateOpsFor("boolean")).not.toContain("empty");
    expect(graphPredicateOpsFor("boolean")).not.toContain("nonEmpty");
    expect(graphPredicateOpsFor("object")).not.toContain("empty");
    expect(graphPredicateOpsFor("object")).not.toContain("nonEmpty");
    expect(graphPredicateOpsFor("array")).toEqual(
      expect.arrayContaining(["empty", "nonEmpty", "count"]),
    );
    expect(graphPredicateOpsFor("string")).toEqual(expect.arrayContaining(["empty", "nonEmpty"]));
    expect(graphPredicateOpsFor("object | null")).toEqual(["exists", "eq", "neq"]);
    expect(graphPredicateOpsFor("unknown")).toBeNull();

    // Every offered operator type-checks on a matching field.
    const t = gatedTemplate();
    const check = t.nodes.find((n) => n.id === "check")!;
    const library = graphTemplateTypeLibrary(t);
    const scope = graphNodePredicateScopeFor(t, library, check, null);
    for (const field of graphPredicatePathSuggestions(scope)) {
      for (const op of graphPredicateOpsFor(field.type) ?? []) {
        const leaf = (
          op === "eq" || op === "neq"
            ? { path: field.path, op, value: field.choices?.[0] ?? null }
            : op === "in"
              ? { path: field.path, op, values: [field.choices?.[0] ?? 1] }
              : op === "count"
                ? { path: field.path, op, compare: "gt", value: 0 }
                : ["lt", "lte", "gt", "gte"].includes(op)
                  ? { path: field.path, op, value: 1 }
                  : { path: field.path, op }
        ) as GraphPredicate;
        const errors = new FieldErrorCollector(5);
        checkGraphPredicateTypes(leaf, scope, "", errors);
        const operatorErrors = errors.errors.filter((e) => e.code === "operator_type");
        expect({ path: field.path, op, operatorErrors }).toEqual({
          path: field.path,
          op,
          operatorErrors: [],
        });
      }
    }
  });

  test("nullable choices offer the null literal, distinct from the string", () => {
    const def = blankGraphCustomType([]);
    def.schema = {
      type: "object",
      additionalProperties: false,
      required: ["flag", "level"],
      properties: {
        flag: { anyOf: [{ type: "boolean" }, { type: "null" }] },
        level: { anyOf: [{ type: "string", enum: ["low", "high"] }, { type: "null" }] },
      },
    };
    delete def.example;
    const t = gatedTemplate();
    t.types = [def];
    const check = t.nodes.find((n) => n.id === "check")!;
    check.inputs = [{ name: "custom", type: graphTypeRef(def) }];
    const library = graphTemplateTypeLibrary(t);
    const scope = graphNodePredicateScopeFor(t, library, check, null);
    const suggestions = graphPredicatePathSuggestions(scope);
    const flag = suggestions.find((s) => s.path === "custom.flag");
    const level = suggestions.find((s) => s.path === "custom.level");
    expect(flag?.choices).toEqual([true, false, null]);
    expect(level?.choices).toEqual(["low", "high", null]);
    for (const value of [null, false]) {
      const errors = new FieldErrorCollector(5);
      checkGraphPredicateTypes({ path: "custom.flag", op: "eq", value }, scope, "", errors);
      expect(errors.errors).toEqual([]);
    }
  });

  test("canvas labels keep the grouping of mixed and/or", () => {
    const a = { path: "a", op: "exists" } as const;
    const b = { path: "b", op: "exists" } as const;
    const c = { path: "c", op: "exists" } as const;
    expect(graphRuleLabel({ all: [{ any: [a, b] }, c] })).toBe(
      "(a exists or b exists) and c exists",
    );
    expect(graphRuleLabel({ any: [a, { all: [b, c] }] })).toBe(
      "a exists or (b exists and c exists)",
    );
    expect(graphRuleLabel({ all: [{ all: [a, b] }, c] })).toBe(
      "a exists and b exists and c exists",
    );
  });
});

describe("graph results", () => {
  test("a result from a route outlet or a guarded node is flagged conditional", () => {
    const t = gatedTemplate();
    expect(graphOutputIsConditional(t, t.outputs![0]!)).toBe(true);
    const plain = { name: "r", type: "review-report@1", from: { node: "review", port: "report" } };
    expect(graphOutputIsConditional(t, plain)).toBe(false);
    t.nodes[0]!.when = { path: "params.autoFix", op: "eq", value: true };
    expect(graphOutputIsConditional(t, plain)).toBe(true);
  });
});
