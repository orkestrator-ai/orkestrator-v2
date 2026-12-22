import { describe, expect, mock, test } from "bun:test";
import { parseEnvironmentLink } from "@orkestrator/protocol/environment-links";
import { addEnvironmentLinks, environmentLinkFinisher } from "./environment-links.js";
import { toolResult, type JsonRecord } from "./tool-support.js";

const SELF = "bk_self";
const LEAF = "bk_leaf";
const link = (node: string, environment: string, tab?: string) =>
  `orkestrator-environment://${node}/${environment}${tab ? `/${tab}` : ""}`;

/** Every address in `value`, by its path. */
function links(value: unknown, path = ""): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) =>
      typeof child === "string" && child.startsWith("orkestrator-environment:")
        ? [[`${path}${key}`, child]]
        : Object.entries(links(child, `${path}${key}.`)),
    ),
  );
}

describe("addEnvironmentLinks", () => {
  test.each<[string, JsonRecord, Record<string, string>]>([
    [
      "list_environments, with other machines' environments",
      {
        environments: [{ id: "a", name: "same" }],
        otherNodes: [
          { nodeId: LEAF, environments: [{ environmentId: "b", name: "same" }] },
          { nodeId: "bk_third", environments: [] },
        ],
      },
      {
        "environments.0.environmentLink": link(SELF, "a"),
        "otherNodes.0.environments.0.environmentLink": link(LEAF, "b"),
      },
    ],
    [
      "list_environments on another machine",
      { environments: [{ id: "b", nodeId: LEAF }] },
      { "environments.0.environmentLink": link(LEAF, "b") },
    ],
    [
      "get_environment",
      { environment: { id: "a" } },
      { "environment.environmentLink": link(SELF, "a") },
    ],
    [
      "launch_environment",
      { environmentId: "a", tabId: "startup-agent", selection: { agent: "claude" } },
      { environmentLink: link(SELF, "a", "startup-agent") },
    ],
    [
      "list_tabs",
      { environmentId: "a", tabs: [{ id: "one" }, { id: "multi-review:r" }] },
      {
        environmentLink: link(SELF, "a"),
        "tabs.0.environmentLink": link(SELF, "a", "one"),
        "tabs.1.environmentLink": link(SELF, "a", "multi-review%3Ar"),
      },
    ],
    [
      "list_agents, where a pipeline worker has no tab to open",
      {
        entries: [
          { environmentId: "a", tabId: "one" },
          { environmentId: "a", tabId: "pipeline-worker:p:build:0:x" },
        ],
      },
      {
        "entries.0.environmentLink": link(SELF, "a", "one"),
        "entries.1.environmentLink": link(SELF, "a"),
      },
    ],
    [
      "a build pipeline",
      { workflow: { id: "p", environmentId: "a", workers: [{ address: "pipeline-worker:x" }] } },
      { "workflow.environmentLink": link(SELF, "a") },
    ],
    [
      "a Multi Review with its root, Address Findings and PR tabs",
      {
        nodeId: LEAF,
        workflow: {
          environmentId: "b",
          addressFindingsTabId: "fix",
          automation: { prLaunch: { tabId: "pr" } },
        },
        ui: { status: "opened", tabId: "root" },
      },
      {
        "workflow.environmentLink": link(LEAF, "b"),
        "workflow.addressFindingsLink": link(LEAF, "b", "fix"),
        "workflow.automation.prLaunch.environmentLink": link(LEAF, "b", "pr"),
        "ui.environmentLink": link(LEAF, "b", "root"),
      },
    ],
    [
      "list_workflows",
      {
        workflows: [
          {
            kind: "environment",
            resourceId: "b",
            nodeId: LEAF,
            delegation: { workerTabId: "job" },
            resource: null,
          },
          { kind: "build-pipeline", resourceId: "p", resource: { id: "p", environmentId: "a" } },
        ],
      },
      {
        "workflows.0.environmentLink": link(LEAF, "b"),
        "workflows.0.delegation.environmentLink": link(LEAF, "b", "job"),
        "workflows.1.resource.environmentLink": link(SELF, "a"),
      },
    ],
    [
      "get_usage_limits, where a row can name no tab",
      {
        limitedTabs: [
          { environmentId: "a", tabId: "one" },
          { environmentId: "a", tabId: null },
          { environmentId: "b", tabId: "two", nodeId: LEAF },
        ],
      },
      {
        "limitedTabs.0.environmentLink": link(SELF, "a", "one"),
        "limitedTabs.1.environmentLink": link(SELF, "a"),
        "limitedTabs.2.environmentLink": link(LEAF, "b", "two"),
      },
    ],
    [
      "a graph run, whose nodeId fields name graph steps",
      { run: { environmentId: "a" }, waitingFor: [{ nodeId: "approve", environmentId: "x" }] },
      { "run.environmentLink": link(SELF, "a") },
    ],
    [
      "get_project_status",
      {
        projects: [
          {
            copies: [
              {
                nodeId: LEAF,
                environments: { total: 1, items: [{ environmentId: "b", name: "n" }] },
                pipelines: { total: 1, items: [{ environmentId: "b" }] },
                tickets: { total: 1, items: [{ environmentId: "elsewhere" }] },
              },
            ],
          },
        ],
      },
      {
        "projects.0.copies.0.environments.items.0.environmentLink": link(LEAF, "b"),
        "projects.0.copies.0.pipelines.items.0.environmentLink": link(LEAF, "b"),
      },
    ],
  ])("%s", (_name, value, expected) => {
    const before = structuredClone(value);
    const linked = addEnvironmentLinks(value, SELF);
    expect(links(linked)).toEqual(expected);
    for (const address of Object.values(expected))
      expect(parseEnvironmentLink(address)).not.toBeNull();
    // Only added to: nothing the tool reported changes, nor its own object.
    expect(value).toEqual(before);
    expect(linked).toMatchObject(before);
  });

  test("never links a coordinator, a pending resource or an ID in someone else's words", () => {
    expect(
      links(
        addEnvironmentLinks(
          {
            mailboxes: [{ environmentId: "coordinator:c:v", tabId: "coordinator-v" }],
            workflows: [{ kind: "environment", resourceId: "pending:launch-1" }],
            messages: [{ environmentId: "a", nodeId: LEAF }],
            state: { environmentId: "a" },
            ticket: { environmentId: "a" },
          },
          SELF,
        ),
      ),
    ).toEqual({});
  });
});

describe("environmentLinkFinisher", () => {
  const finish = (status: () => Promise<unknown>) => {
    const invoke = mock(async (_command: string) => status());
    return { invoke, finish: environmentLinkFinisher(invoke as never) };
  };
  const structured = (result: unknown) =>
    (result as { structuredContent: JsonRecord }).structuredContent;

  test("reads this machine's identity once and writes both halves of the result", async () => {
    const { invoke, finish: done } = finish(async () => ({ nodeId: SELF }));
    const result = (await done(toolResult({ environmentId: "a" }), {})) as ReturnType<
      typeof toolResult
    >;
    await done(toolResult({ environmentId: "b" }), undefined);
    expect(result.structuredContent.environmentLink).toBe(link(SELF, "a"));
    expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
    expect(invoke.mock.calls).toEqual([["get_node_status"]]);
  });

  test("a call on another machine links there even when its answer does not repeat it", async () => {
    const { invoke, finish: done } = finish(async () => ({ nodeId: SELF }));
    const result = await done(toolResult({ environmentId: "b", tabId: "pr" }), { nodeId: LEAF });
    expect(structured(result).environmentLink).toBe(link(LEAF, "b", "pr"));
    expect(invoke).not.toHaveBeenCalled();
  });

  test("a result about no environment reads nothing", async () => {
    const { invoke, finish: done } = finish(async () => ({ nodeId: SELF }));
    const result = toolResult({ projects: [], total: 0 });
    expect(await done(result, {})).toEqual(result);
    expect(invoke).not.toHaveBeenCalled();
  });

  test.each<[string, () => unknown]>([
    [
      "that cannot be read",
      () => {
        throw new Error("not ready");
      },
    ],
    ["not known yet", () => ({ mode: "command" })],
    ["reported empty", () => ({ mode: "command", nodeId: "" })],
    ["with no status at all", () => null],
  ])("an identity %s leaves links out and is read again next time", async (_name, answer) => {
    let fail = true;
    const { finish: done } = finish(async () => (fail ? answer() : { nodeId: SELF }));
    const result = toolResult({ environmentId: "a" });
    expect(await done(result, {})).toEqual(result);
    fail = false;
    expect(structured(await done(result, {})).environmentLink).toBe(link(SELF, "a"));
  });
});
