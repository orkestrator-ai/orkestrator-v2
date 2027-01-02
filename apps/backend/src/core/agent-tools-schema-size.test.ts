import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import { AgentToolsServer } from "./agent-tools.js";
import { StorageService } from "./storage/service.js";

/**
 * What a worker's general agent tool list costs on every request.
 *
 * A provider that loads tools up front sends every tool's name, description
 * and input schema with each model request, so the list is a per-request
 * cost (network-bytes 1007, finding M-2). This measures the general server
 * with every optional tool group a tab-scoped worker can be offered and
 * bounds it, as `control-mcp/coordinator-schema-size.test.ts` does for the
 * coordinator. Raise a bound only for a real new tool, and record the figure.
 */
// Measured 2026-12-12 with this fixture: 41 tools and 43,569 bytes with
// `$schema` and the length and count bounds published, 37,143 bytes without
// them (network-bytes 1007). 38,230 bytes once the artifact kinds' rules
// moved out of the system and server instructions into create_artifact's
// payload description, which update_artifact still shared (network-bytes
// 2030: 1,840 bytes left those instructions, 1,087 joined this list).
// 34,781 bytes once update_artifact and update_ticket took a patch that
// points at create_artifact's and create_ticket's shapes instead of
// publishing them again (network-bytes 2031).
// 2026-12-23: 34,766 bytes with `on` and the `tell` action on create_schedule
// (docs/architecture/automations.md); its other texts were trimmed to pay.
// 2026-12-23: 42 tools and 34,963 bytes with get_machine as well
// (docs/architecture/agent-messaging.md, "Which machine an agent is on").
// 2026-12-27: 43 tools and 35,259 bytes with get_project_notes
// (docs/architecture/backend-operations.md, "Project notes"), which reads what
// a first prompt had to cut from long notes.
// 2026-12-30: 35,291 bytes with needsUser on send_message and reply_message
// (docs/architecture/coordinator.md, "Messages for the user"); the mail tools'
// other texts were trimmed to pay.
const MAX_TOOLS = 43;
const MAX_SCHEMA_BYTES = 35_300;
/** Keywords the published lists leave to the backend's own validation. */
const STRIPPED = ["$schema", "minLength", "maxLength", "minItems", "maxItems"];

let dataDir: string;
let storage: StorageService;
let server: AgentToolsServer;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "ork-agent-tool-size-"));
  storage = new StorageService(dataDir);
  await storage.init();
  await storage.addProject({ id: "project-1", name: "Project", localPath: dataDir } as never);
  await storage.addEnvironment({
    id: "env-1",
    projectId: "project-1",
    name: "Environment",
    branch: "main",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    worktreePath: dataDir,
  } as never);
  // A tab with a mailbox: its mail tools carry the longer texts.
  await storage.savePaneLayout(
    "env-1",
    {
      version: PANE_LAYOUT_VERSION,
      containerId: null,
      activePaneId: "pane",
      root: {
        kind: "leaf",
        id: "pane",
        tabs: [
          {
            id: "tab-1",
            type: "agent-native",
            displayTitle: "Worker",
            nativeAgentData: { environmentId: "env-1", platform: "claude" },
          },
        ],
        activeTabId: "tab-1",
      },
    },
    0,
  );
  await storage.synchronizeAgentMailboxes();
  const config = await storage.loadConfig();
  await storage.updateGlobalConfig({
    ...config.global,
    agentMessaging: { ...config.global.agentMessaging!, enabled: true },
    experimentalScheduling: true,
  });
  server = new AgentToolsServer(storage, "127.0.0.1");
  // Registration reads none of these hosts; calls are not made here.
  server.setScheduledJobs({} as never);
  server.setGoalToolHost({} as never);
  server.setTranscriptArtifactToolHost({} as never);
  server.setCredentialToolHost({} as never);
  server.setRichInteractionService({} as never);
  server.setSuborkToolHost({} as never);
  server.setMachineToolHost({} as never);
  server.setWebAnnotationToolHost({} as never);
  await server.start();
});

afterEach(async () => {
  await server.stop();
  await rm(dataDir, { recursive: true, force: true });
});

type ListedTool = { name: string; description?: string; inputSchema?: unknown };

async function listTools(): Promise<ListedTool[]> {
  const { url, token } = server.connection("env-1", "project-1", "host", "tab-1");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const text = await response.text();
  const line = text.startsWith("{")
    ? text
    : text
        .split("\n")
        .find((entry) => entry.startsWith("data: "))
        ?.slice("data: ".length);
  return (JSON.parse(line ?? "{}") as { result?: { tools?: [] } }).result?.tools ?? [];
}

test("a worker's general tool list stays within its bound", async () => {
  const tools = await listTools();
  const total = tools.reduce(
    (sum, tool) =>
      sum +
      Buffer.byteLength(
        JSON.stringify({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }),
        "utf8",
      ),
    0,
  );
  process.stdout.write(`worker tool surface: ${tools.length} tools, ${total} bytes\n`);
  expect(tools.length).toBeGreaterThan(0);
  expect(tools.length).toBeLessThanOrEqual(MAX_TOOLS);
  expect(total).toBeLessThanOrEqual(MAX_SCHEMA_BYTES);
});

test("each artifact kind's rules are published by one tool only", async () => {
  const tools = await listTools();
  // Rules and shapes, not the kind names an enum lists.
  for (const term of [
    "--ork-foreground",
    "dependencyIds",
    "expectedWorkflowRevision",
    "valueLabel",
  ]) {
    const carriers = tools.filter((tool) =>
      JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema }).includes(
        term,
      ),
    );
    expect(carriers.map((tool) => tool.name)).toEqual(["create_artifact"]);
  }
});

/** Every keyword name used anywhere in a schema, property names excluded. */
function keywords(node: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(node)) for (const entry of node) keywords(entry, found);
  else if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      found.add(key);
      if (key === "properties" && typeof value === "object" && value !== null) {
        for (const subschema of Object.values(value)) keywords(subschema, found);
      } else if (key !== "enum" && key !== "const" && key !== "default") keywords(value, found);
    }
  }
  return found;
}

test("the published list carries no dialect URI or length and count bounds", async () => {
  const tools = await listTools();
  const used = new Set<string>();
  for (const tool of tools) keywords(tool.inputSchema, used);
  for (const keyword of STRIPPED) expect(used.has(keyword)).toBe(false);
  // Numeric bounds, enums and required sets are still published.
  expect(used.has("required")).toBe(true);
});

test("the backend still refuses an argument outside a bound it no longer publishes", async () => {
  const { url, token } = server.connection("env-1", "project-1", "host", "tab-1");
  const call = async (title: string) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_ticket", arguments: { title } },
      }),
    });
    const text = await response.text();
    return text.startsWith("{") ? text : text.slice(text.indexOf("data: ") + "data: ".length);
  };
  const refused = JSON.parse(await call("t".repeat(1_000))) as {
    result?: { isError?: boolean; content?: Array<{ text: string }> };
  };
  expect(refused.result?.isError).toBe(true);
  // The same refusal the published `maxLength` used to announce.
  expect(refused.result?.content?.[0]?.text).toBe(
    "Input validation error: Invalid arguments for tool create_ticket: title: Expected a string of at most 500 characters",
  );
});
