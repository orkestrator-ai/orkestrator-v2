import { describe, expect, test } from "bun:test";
import { parseChartSpec } from "./chart-spec.js";
import {
  AGENT_CHART_FENCE_EXAMPLE,
  AGENT_CHART_SPEC_SHAPES,
  AGENT_DOCKER_SESSION_LABEL,
  AGENT_DOCUMENT_INSTRUCTION,
  AGENT_IMAGE_PREVIEW_INSTRUCTION,
  AGENT_SHARED_DOCKER_INSTRUCTION,
  AGENT_VISUAL_OUTPUT_INSTRUCTION,
  GENERAL_AGENT_INSTRUCTIONS,
  agentSystemInstructions,
  gitHubRepositoryInstruction,
} from "./agent-system-instructions.js";

describe("agentSystemInstructions", () => {
  test("is the general block alone without provider lines", () => {
    expect(agentSystemInstructions()).toBe(GENERAL_AGENT_INSTRUCTIONS.join("\n\n"));
    expect(agentSystemInstructions()).toContain(AGENT_IMAGE_PREVIEW_INSTRUCTION);
    expect(agentSystemInstructions()).toContain(AGENT_DOCUMENT_INSTRUCTION);
  });

  test("puts provider lines after the general block and drops blank ones", () => {
    expect(agentSystemInstructions(["first", "  ", "second"])).toBe(
      [...GENERAL_AGENT_INSTRUCTIONS, "first", "second"].join("\n\n"),
    );
  });

  test("tells every provider how to choose a visual", () => {
    expect(GENERAL_AGENT_INSTRUCTIONS).toContain(AGENT_VISUAL_OUTPUT_INSTRUCTION);
    for (const term of [
      "`mermaid`",
      "`chart`",
      "create_artifact",
      "publish_artifact",
      "photographs",
    ])
      expect(AGENT_VISUAL_OUTPUT_INSTRUCTION).toContain(term);
  });

  test("makes the artifact tools conditional, because some sessions have none", () => {
    expect(AGENT_VISUAL_OUTPUT_INSTRUCTION).toContain(
      "When this session has the Orkestrator artifact tools",
    );
    expect(AGENT_VISUAL_OUTPUT_INSTRUCTION).toContain("If verification is unavailable");
  });

  // network-bytes 2030: each kind's rules travel with the artifact tools
  // (create_artifact's description), so this block only points at them.
  // Measured 2026-12-12: the general block was 6,083 bytes with them, 5,163
  // without. 2026-12-22: raised from 5,200 for the chart design rule, which
  // every provider needs because only one of them ships a chart skill.
  test("leaves the artifact kinds' rules to the tool descriptions", () => {
    for (const term of ["html-static", "html-interactive", "workflow-snapshot", "--ork-"])
      expect(agentSystemInstructions()).not.toContain(term);
    expect(new TextEncoder().encode(agentSystemInstructions()).byteLength).toBeLessThanOrEqual(
      5_600,
    );
  });

  test("its chart fence example passes the real validator", () => {
    expect(parseChartSpec(AGENT_CHART_FENCE_EXAMPLE).ok).toBe(true);
    expect(AGENT_VISUAL_OUTPUT_INSTRUCTION).toContain(AGENT_CHART_FENCE_EXAMPLE);
  });

  test("states the shape of every chart kind, and each shape as written validates", () => {
    expect(AGENT_VISUAL_OUTPUT_INSTRUCTION).toContain(AGENT_CHART_SPEC_SHAPES);
    const common = { schemaVersion: 1, title: "T", description: "D" };
    const axis = { label: "X" };
    for (const spec of [
      {
        ...common,
        kind: "bar",
        xAxis: { kind: "category", label: "X" },
        yAxis: axis,
        categories: [{ id: "a", label: "A" }],
        series: [{ id: "s", label: "S", points: [{ categoryId: "a", value: 1 }] }],
      },
      ...["line", "area", "scatter"].map((kind) => ({
        ...common,
        kind,
        xAxis: { kind: "number", label: "X" },
        yAxis: axis,
        series: [{ id: "s", label: "S", points: [{ x: 1, y: 2 }] }],
      })),
      { ...common, kind: "donut", valueLabel: "V", slices: [{ id: "a", label: "A", value: 1 }] },
    ])
      expect(parseChartSpec(JSON.stringify(spec)).ok).toBe(true);
  });

  // The text once gave scatter the time axis and null gaps of line and area,
  // both of which the validator rejects.
  test("offers a time axis and null gaps exactly where the validator takes them", () => {
    const clauses = AGENT_CHART_SPEC_SHAPES.split("; ");
    for (const kind of ["line", "area", "scatter"]) {
      const clause = clauses.find((text) => text.split(": ")[0]!.split(", ").includes(kind));
      if (!clause) throw new Error(`No shape for ${kind}`);
      const accepts = (xKind: string, y: number | null) =>
        parseChartSpec(
          JSON.stringify({
            schemaVersion: 1,
            kind,
            title: "T",
            description: "D",
            xAxis: { kind: xKind, label: "X" },
            yAxis: { label: "Y" },
            series: [
              {
                id: "s",
                label: "S",
                points: [
                  { x: 1, y: 2 },
                  { x: 2, y },
                ],
              },
            ],
          }),
        ).ok;
      expect({
        kind,
        utcTime: clause.includes("'utc-time'"),
        gaps: clause.includes("y|null"),
      }).toEqual({ kind, utcTime: accepts("utc-time", 3), gaps: accepts("number", null) });
      expect(accepts("number", 3)).toBe(true);
    }
  });

  test("keeps image guidance to outputs that are images", () => {
    expect(AGENT_IMAGE_PREVIEW_INSTRUCTION).not.toContain("chart");
  });

  test("covers intermediate image reads before a reply or the first preview", () => {
    const instructions = agentSystemInstructions();
    expect(instructions).toContain("even for your own inspection");
    expect(instructions).toContain(".orkestrator/previews/");
    expect(instructions).toContain("Git-ignored");
    expect(instructions).toContain("unique filename");
    expect(instructions).toContain("Copy /tmp images there before using view_image or Read");
    expect(instructions).toContain("absolute path for tools and Markdown");
  });

  test("states the image preview storage boundary", () => {
    expect(AGENT_IMAGE_PREVIEW_INSTRUCTION).toContain("absolute path");
    expect(AGENT_IMAGE_PREVIEW_INSTRUCTION).toContain("/tmp");
    expect(AGENT_IMAGE_PREVIEW_INSTRUCTION).toContain("Project-home checkouts");
  });

  test("tells every provider not to prune a shared Docker daemon", () => {
    expect(GENERAL_AGENT_INSTRUCTIONS).toContain(AGENT_SHARED_DOCKER_INSTRUCTION);
    for (const kind of ["system", "volume", "container", "network", "image", "builder", "buildx"])
      expect(AGENT_SHARED_DOCKER_INSTRUCTION).toContain(`\`docker ${kind} prune\``);
    expect(AGENT_SHARED_DOCKER_INSTRUCTION).toContain(
      "Never run any Docker prune command or alias",
    );
    expect(AGENT_SHARED_DOCKER_INSTRUCTION).toContain("you did not create in this session");
  });

  test("gives the agent a session label to create and clean up by", () => {
    expect(AGENT_SHARED_DOCKER_INSTRUCTION).toContain("openssl rand -hex 16");
    expect(AGENT_SHARED_DOCKER_INSTRUCTION).toContain(
      `--label "${AGENT_DOCKER_SESSION_LABEL}=$session_id"`,
    );
    expect(AGENT_SHARED_DOCKER_INSTRUCTION).toContain(
      `--filter "label=${AGENT_DOCKER_SESSION_LABEL}=$session_id"`,
    );
    expect(AGENT_SHARED_DOCKER_INSTRUCTION).toContain("Label each service");
    expect(AGENT_SHARED_DOCKER_INSTRUCTION).toContain("docker rm -f -v");
    expect(AGENT_SHARED_DOCKER_INSTRUCTION).toContain("docker volume rm");
    expect(AGENT_SHARED_DOCKER_INSTRUCTION).toContain("docker network rm");
    expect(AGENT_SHARED_DOCKER_INSTRUCTION).toContain('docker compose -p "$project" down`');
    expect(AGENT_SHARED_DOCKER_INSTRUCTION).toContain("Skip removal when a list is empty");
    // Orkestrator's own environment containers carry the `orkestrator-owner`
    // family; an agent's label must never select them.
    expect(AGENT_DOCKER_SESSION_LABEL.startsWith("orkestrator-")).toBe(false);
  });
});

describe("gitHubRepositoryInstruction", () => {
  test("names the repository and its address, and forbids guessing the owner", () => {
    const line = gitHubRepositoryInstruction({ owner: "acme", name: "widget" });
    expect(line).toContain("acme/widget (https://github.com/acme/widget)");
    expect(line).toContain("Never infer the owner");
  });

  test("says nothing without a GitHub repository", () => {
    expect(gitHubRepositoryInstruction(undefined)).toBeUndefined();
    expect(gitHubRepositoryInstruction(null)).toBeUndefined();
  });
});
