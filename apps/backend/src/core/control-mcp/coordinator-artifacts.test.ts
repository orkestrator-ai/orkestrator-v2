/**
 * Transcript artifact tools on a coordinator's credential: bound to that
 * conversation, listed only when the backend has an artifact service.
 */
import { expect, test } from "bun:test";
import type { ArtifactCallerScope } from "../transcript-artifacts/owner.js";
import { COORDINATOR_ARTIFACT_TOOL_CAPABILITIES } from "./coordinator-artifacts.js";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";
import { coordinatorRoleCapabilities } from "./tools.js";

const harness = useControlMcpServerHarness();
const names = COORDINATOR_ARTIFACT_TOOL_CAPABILITIES.map(([name]) => name);

function recordingHost() {
  const calls: Array<{ name: string; scope: ArtifactCallerScope; args: Record<string, unknown> }> =
    [];
  harness.useArtifactHost({
    handleTool: async (name, scope, args) => {
      calls.push({ name, scope, args });
      return { value: { schemaVersion: 1, ok: true, artifactId: "art-1" }, isError: false };
    },
  });
  return calls;
}

async function listed(token: { url: string; token: string }) {
  const answer = await rpc(token.url, token.token, "tools/list", {});
  return answer.body.result?.tools ?? [];
}

test.each(["main", "side"] as const)("a %s conversation has the artifact tools", async (role) => {
  recordingHost();
  const tools = await listed(harness.coordinatorCredential(coordinatorRoleCapabilities(role)));
  for (const name of names) {
    const tool = tools.find((item) => item.name === name);
    expect(tool).toBeDefined();
    // The credential names the conversation, so no grant is asked for.
    expect(Object.keys(tool!.inputSchema?.properties ?? {})).not.toContain("scopeCapability");
  }
  expect(tools.map((tool) => tool.name)).not.toContain("get_artifact");
});

test("a workflow snapshot is neither offered nor accepted: a coordinator has no runs", async () => {
  const calls = recordingHost();
  const credential = harness.coordinatorCredential(coordinatorRoleCapabilities("main"));
  const tools = await listed(credential);
  for (const name of ["create_artifact", "update_artifact"]) {
    const schema = JSON.stringify(tools.find((tool) => tool.name === name));
    expect(schema).toContain("html-interactive");
    expect(schema.toLowerCase()).not.toContain("workflow");
  }
  const payload = { kind: "workflow-snapshot", workflowId: "multi-review", runId: "mr-1" };
  for (const [name, extra] of [
    ["create_artifact", {}],
    ["update_artifact", { artifactId: "art_abcdefgh1", expectedRevision: 1 }],
  ] as const) {
    const refused = await rpc(credential.url, credential.token, "tools/call", {
      name,
      arguments: {
        requestKey: `key-${name}`,
        draft: { title: "T", summary: "S", payload },
        ...extra,
      },
    });
    expect(refused.body.result?.isError ?? Boolean(refused.body.error)).toBe(true);
  }
  expect(calls).toEqual([]);
});

test("without an artifact service the tools are not listed", async () => {
  const tools = await listed(harness.coordinatorCredential(coordinatorRoleCapabilities("main")));
  for (const name of names) expect(tools.map((tool) => tool.name)).not.toContain(name);
});

test("a call acts for the credential's own conversation, whatever it passes", async () => {
  const calls = recordingHost();
  const credential = harness.coordinatorCredential(coordinatorRoleCapabilities("main"));
  const args = {
    requestKey: "key-1",
    draft: { title: "T", summary: "S", payload: { kind: "html-static", html: "<p>x</p>" } },
  };
  const called = await rpc(credential.url, credential.token, "tools/call", {
    name: "create_artifact",
    arguments: args,
  });
  expect(called.body.result?.structuredContent).toMatchObject({ ok: true, artifactId: "art-1" });
  expect(calls).toEqual([
    {
      name: "create_artifact",
      scope: {
        environmentId: "coordinator:coordinator-1:conversation-1",
        projectId: "project-1",
        tabId: "coordinator-tab",
      },
      args,
    },
  ]);

  const forged = await rpc(credential.url, credential.token, "tools/call", {
    name: "create_artifact",
    arguments: { ...args, scopeCapability: "another-conversation" },
  });
  expect(forged.body.result?.isError ?? Boolean(forged.body.error)).toBe(true);
  expect(calls).toHaveLength(1);
});
