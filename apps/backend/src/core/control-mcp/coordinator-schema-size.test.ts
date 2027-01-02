import { expect, test } from "bun:test";
import { coordinatorRoleCapabilities, RETIRED_COORDINATOR_TOOLS } from "./tools.js";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";

/**
 * What a main coordinator's tool list costs on every turn.
 *
 * Every tool's name, description and input schema is sent to the provider with
 * each turn, so the surface is a per-turn cost that grows silently as tools are
 * added. This measures it for the largest surface (a main coordinator with
 * messaging and scheduling on) and bounds it. Raise a bound only for a real new
 * tool, and record the new figure where the tool is reviewed.
 */
// Measured 2026-11-05: 89 tools and 125,040 bytes before the legacy node tools
// and start_multi_review were removed, 82 tools and 115,114 bytes after.
// 2026-11-07: 85 tools and 118,361 bytes with the three ticket label tools.
// Two conversation mark tools added for the Actions panel.
// 2026-11-11: 93 tools and 124,994 bytes with the six Linear board tools
// (docs/architecture/tickets.md, "Linear"); their descriptions were trimmed to
// stay under the byte bound.
// 2026-11-15: 124,991 bytes once request_root_changes took nodeId (to-do
// 0395 (retired) task 2); its description was trimmed to pay for the field.
// 2026-11-16: 124,990 bytes once acceptance criteria were asked for as
// user-facing Given/When/Then requirements; the ticket sections guidance that
// carries the rule was trimmed to pay for it.
// 2026-11-17: 94 tools and 125,615 bytes with delete_ticket, so a coordinator
// can remove a duplicate or mistaken ticket (docs/architecture/tickets.md,
// "Deleting a ticket").
// 2026-11-29: 96 tools and 129,257 bytes with github_read and github_write
// (docs/architecture/coordinator.md, "GitHub"): two tools with a `kind`
// rather than eleven, to keep the per-turn cost to about 3.6 KB.
// 2026-12-11: 129,265 bytes once start_build_pipeline's taskSnapshot was
// described as context only (a build quotes its ticket); the description's
// list of saved defaults was trimmed to pay for it.
// 2026-12-12: 110,286 bytes (from 129,269) once the list stopped publishing
// `$schema` and length and count bounds; the backend still validates them
// (network-bytes 1007, `tool-schema.ts`, `leanToolJsonSchema`).
// 2026-12-12: 105,521 bytes once update_ticket and update_schedule published
// their sections, kind and action as pointers to create_ticket's and
// create_schedule's instead of second copies (network-bytes 2031).
// 2026-12-13: start_build_pipeline took expectedRevision and includeComments
// (docs/architecture/tickets.md, "Build lifecycle"); its taskId description
// was trimmed to pay for them.
// 2026-12-18: 97 tools and 106,262 bytes with get_node_diagnostics
// (docs/architecture/command-nodes.md, "Read a machine's logs and
// diagnostics"), a machine-wide read no existing node tool carries; its
// description and argument notes were trimmed to pay for part of it.
// 2026-12-20: 98 tools and 106,659 bytes with report_project_work
// (docs/architecture/agent-messaging.md, "Delegated work in Orkestrator"), the only
// return path a project's main has to the Orkestrator conversation that
// delegated to it; its description was trimmed to about 400 bytes.
// 2026-12-21: 106,699 bytes once request_environment_deletion took targets
// and requestId (docs/architecture/coordinator.md, one confirmation for
// several deletions); its description and the single nodeId note were
// trimmed to pay for them.
// 2026-12-21: 106,696 bytes once propose_agents_md_update took occurrence
// (target one copy of a duplicated entry); its texts were trimmed to pay for it.
// 2026-12-22: 103 tools and 113,275 bytes with five transcript artifact tools
// (docs/architecture/coordinator.md, "Visuals"), so a coordinator can show a
// chart or an interactive page in its own conversation instead of launching a
// worker whose visual lands in the worker's. create_artifact is 3,003 of them;
// get_artifact and cancel_artifact_operation are left out.
// 2026-12-22: 104 tools and 113,708 bytes with answer_status_question
// (docs/architecture/coordinator.md, "Status questions"), the one reply a
// status question's turn may send. It stays separate from report_project_work
// so that turn can be refused everything that reports or changes work.
// 2026-12-23: 113,518 bytes with `on` and the `tell` action on create_schedule
// and update_schedule (docs/architecture/automations.md); the schedule tools'
// other texts were trimmed to pay for them.
// 2026-12-23: 105 tools and 114,468 bytes with list_recent_work
// (docs/architecture/work-history.md): finished builds and reviews whose
// environment is gone, which no existing read can reach.
// 2026-12-27: 107 tools and 115,247 bytes with get_project_notes and
// save_project_notes (docs/architecture/backend-operations.md, "Project
// notes"): notes past the prompt's limit are read in parts, and only a tool
// can save them against the revision that was read. The rules for changing
// notes live in the save tool's description, so they cost no prompt text.
// 2026-12-28: 115,298 bytes once list_workflows described each open row's
// standing (docs/architecture/coordinator.md, "The pending-work line"); the
// rest of its description was trimmed to pay for it.
// 2026-12-29: 108 tools with show_images (docs/architecture/coordinator.md,
// "Showing pictures"), which copies picture files into the conversation:
// nothing else can put an image file into a reply. The nodeId field's text, on
// 35 tools, was shortened to pay for it.
// 2026-12-29: 108 tools and 115,715 bytes with manage_file_transfer
// (docs/architecture/file-transfers.md, "For agents"): a transfer of any size
// goes on in the background, so its coordinator has to be able to look at it,
// stop it and continue it. One tool with an action instead of three (110 tools
// and 116,883 bytes), and transfer_files's texts were trimmed.
// 2026-12-29: 109 tools and 115,433 bytes with show_images and
// manage_file_transfer together; the texts of the two transfer tools were
// trimmed again to pay for part of it.
// 2026-12-30: 109 tools and 114,047 bytes (from 115,456, over the bound once
// two changes that each fitted had both merged). Repetition was removed from
// the launch, build, review and mail texts: the rules for a build step's
// `instructions` are stated once, on `steps`, instead of on all eight fields.
// The bound stays, so that changes in progress at the same time fit together.
// 2027-01-01: 109 tools and 114,534 bytes with standing_instruction (the stored
// keep-going instruction, docs/architecture/coordinator.md, "Standing work").
// list_linear_board_options became list_linear_issues with `options: true` to
// make room for it. Saying whose time an end without an offset is adds 42.
// 2027-01-01: 109 tools and 114,810 bytes with resume_multi_review too
// (docs/architecture/coordinator.md, "Resuming a paused Multi Review").
// clear_worker_goal became pause_worker_goal with `clear` to make room for it.
// 2027-01-01: 114,950 bytes once standing_instruction took `needs_user` too
// (docs/architecture/coordinator.md, "Waking an idle coordinator").
// 2027-01-01: 115,082 bytes once get_environment showed a waiting merge's tests
// (docs/architecture/coordinator.md, `prMergeTests`).
// 2027-01-01: 115,188 bytes (from the 115,260 of the next entry) once
// get_node_diagnostics also says what a machine can run and what keeps it busy
// (docs/architecture/command-nodes.md, "What a machine can run and what keeps
// it busy"), which alone made it 115,404. Wordy texts were shortened to pay for
// it: list_nodes, the pull request fields of the two environment reads and the
// requestId field of 11 tools.
// 2027-01-01: 115,260 bytes with both that and get_node_diagnostics, which took
// `heartbeats` and also answers how Orkestrator is set up on a machine
// (docs/architecture/command-nodes.md, "How Orkestrator is set up on a machine").
// 2027-01-01: 115,313 bytes once github_read's path named the comparison form.
// 2027-01-01: 109 tools and 115,329 bytes with restart_nodes
// (docs/architecture/coordinator.md, "Restarting Orkestrator on a machine").
// open_multi_review_address_findings became open_multi_review with
// `addressFindings` to make room for it.
const MAX_TOOLS = 109;
const MAX_SCHEMA_BYTES = 115_450;

const harness = useControlMcpServerHarness();

test("a main coordinator's tool surface stays within its bound", async () => {
  harness.useArtifactHost({ handleTool: async () => ({ value: {}, isError: false }) });
  const credential = harness.coordinatorCredential(coordinatorRoleCapabilities("main"));
  const listed = await rpc(credential.url, credential.token, "tools/list", {});
  const tools = (listed.body.result?.tools ?? []) as Array<{
    name: string;
    description?: string;
    inputSchema?: unknown;
  }>;
  const sizes = tools
    .map((tool) => ({
      name: tool.name,
      bytes: Buffer.byteLength(
        JSON.stringify({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }),
        "utf8",
      ),
    }))
    .sort((a, b) => b.bytes - a.bytes);
  const total = sizes.reduce((sum, tool) => sum + tool.bytes, 0);
  // Printed so a change's effect on the surface can be read off the test log.
  process.stdout.write(
    `coordinator tool surface: ${tools.length} tools, ${total} bytes (~${Math.round(total / 4)} tokens); largest: ${sizes
      .slice(0, 8)
      .map((tool) => `${tool.name} ${tool.bytes}`)
      .join(", ")}\n`,
  );
  expect(tools.length).toBeGreaterThan(0);
  expect(tools.length).toBeLessThanOrEqual(MAX_TOOLS);
  expect(total).toBeLessThanOrEqual(MAX_SCHEMA_BYTES);
  // The lean form: no dialect URI and no length or count bounds.
  const published = JSON.stringify(tools.map((tool) => tool.inputSchema));
  for (const keyword of ["$schema", "minLength", "maxLength", "minItems", "maxItems"]) {
    expect(published).not.toContain(`"${keyword}":`);
  }
});

test("retired tools are not offered, and a call to one names its replacement", async () => {
  const credential = harness.coordinatorCredential(coordinatorRoleCapabilities("main"));
  const listed = await rpc(credential.url, credential.token, "tools/list", {});
  const names = ((listed.body.result?.tools ?? []) as Array<{ name: string }>).map(
    (tool) => tool.name,
  );
  for (const [retired, replacement] of RETIRED_COORDINATOR_TOOLS) {
    expect(names).not.toContain(retired);
    // A saved schedule that names one is paused with this, not left failing.
    const called = await harness.server.callCoordinatorTool(
      {
        role: "coordinator",
        projectId: "project-1",
        coordinatorId: "coordinator-1",
        conversationId: "conversation-1",
        mailboxIncarnationId: "incarnation-1",
        capabilities: coordinatorRoleCapabilities("main"),
      },
      retired,
      {},
    );
    expect(called.isError).toBe(true);
    expect(called.text).toStartWith("capability-denied:");
    expect(called.text).toContain(`use ${replacement} instead`);
  }
});

test("neither the instructions nor a tool's text sends a coordinator to a retired tool", async () => {
  const credential = harness.coordinatorCredential(coordinatorRoleCapabilities("main"));
  const initialized = await rpc(credential.url, credential.token, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  });
  const { instructions } = initialized.body.result as unknown as { instructions: string };
  expect(instructions).toContain("open_multi_review");
  const listed = await rpc(credential.url, credential.token, "tools/list", {});
  const texts = `${instructions}\n${JSON.stringify(listed.body.result?.tools)}`;
  for (const retired of RETIRED_COORDINATOR_TOOLS.keys())
    expect(texts).not.toMatch(new RegExp(`\\b${retired}\\b`));
});
