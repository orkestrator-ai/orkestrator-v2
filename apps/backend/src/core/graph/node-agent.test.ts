import {
  MULTI_REVIEW_WORKFLOW_VERSION,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import {
  AmbiguousPromptDispatchError,
  ProviderDispatchPreparationError,
} from "../build-pipeline/provider.js";
import { KEPT_ENTRY_NOTE_PREFIX } from "@orkestrator/protocol/fix-report-entries";
import { FIX_REPORT_REPAIR_PRESERVE_INSTRUCTION } from "../build-pipeline/index.js";
import { projectMultiReviewGraphRun } from "../review/graph-projection.js";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { GraphRun, NodeActivation } from "@orkestrator/protocol/graphs/run";
import {
  AGENT_TEST_BASE_COMMIT,
  AGENT_TEST_COMMIT,
  TEST_DESCRIPTION,
  TEST_TICKET,
  TEST_WORKSPACE,
  agentTestTemplate,
  graphAgentWorld,
  submittingScript,
  toolContent,
  turnSlots,
  type GraphAgentWorld,
} from "./agent-test-support.js";

let world: GraphAgentWorld | undefined;

afterEach(async () => {
  await world?.cleanup();
  world = undefined;
});

function activationOf(run: GraphRun, nodeId = "describe"): NodeActivation {
  const found = run.activations.filter((activation) => activation.nodeId === nodeId).at(-1);
  if (!found) throw new Error(`no activation of ${nodeId}`);
  return found;
}

async function launched(
  options: Parameters<typeof agentTestTemplate>[0] = {},
  worldOptions: Parameters<typeof graphAgentWorld>[0] = {},
) {
  world = await graphAgentWorld({ script: submittingScript(), ...worldOptions });
  world.start();
  const run = await world.launch(agentTestTemplate(options), {
    ticket: TEST_TICKET,
    target: TEST_WORKSPACE,
  });
  return { world, run };
}

describe("graph agent node executor", () => {
  test("completes when every required port is accepted, with lineage and the workspace commit", async () => {
    const { world, run } = await launched();
    const deliver = spyOn(world.provider, "deliver");
    const done = await world.drive(run.id);
    expect(done.status).toBe("complete");
    // Whose notes its agent gets again after a compaction.
    expect(deliver.mock.calls.map(([, turn]) => turn.options.notesProjectId)).toEqual([
      run.projectId,
    ]);
    const activation = activationOf(done);
    expect(activation.state).toBe("complete");
    // The optional decision was not submitted; the required description was.
    expect(Object.keys(activation.outputs)).toEqual(["description"]);
    const artifact = await world.artifacts.get(run.id, activation.outputs.description!);
    expect(artifact?.type).toBe("pr-description@1");
    expect(artifact && "value" in artifact.body ? artifact.body.value : undefined).toEqual(
      TEST_DESCRIPTION,
    );
    // Lineage: the consumed input artifacts; workspace: HEAD after the turn.
    const consumed = Object.values(activation.inputs).flat().sort();
    expect([...(artifact?.inputs ?? [])].sort()).toEqual(consumed);
    expect(artifact?.workspace).toEqual({
      headRef: AGENT_TEST_COMMIT,
      baseRef: AGENT_TEST_BASE_COMMIT,
    });
    // Policy and tier were recorded, with the session they applied to.
    expect(activation.policy).toBeDefined();
    expect(activation.enforcement).toBeDefined();
    expect(activation.session?.turnMode).toBe("read-only");
    expect(activation.baseline?.headRef).toBe(AGENT_TEST_COMMIT);
    expect(world.provider.deliveries).toHaveLength(1);
  });

  test("result keys are UUIDs unique to the run, activation and request", async () => {
    const { world, run } = await launched();
    const first = await world.drive(run.id);
    const second = await world.drive(
      (await world.launch(agentTestTemplate(), { ticket: TEST_TICKET, target: TEST_WORKSPACE })).id,
    );
    const keys = (value: GraphRun) => Object.values(activationOf(value).session?.resultKeys ?? {});
    expect(keys(first)).toHaveLength(2);
    for (const key of [...keys(first), ...keys(second)]) {
      expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    expect(new Set([...keys(first), ...keys(second)]).size).toBe(4);
  });

  test("each output port gets its own tools, with read_artifact and ask_human only where granted", async () => {
    let listed: string[] = [];
    const { world, run } = await launched(
      { askHuman: true },
      {
        script: async (turn, tools, provider) => {
          listed = await tools.list();
          return submittingScript()(turn, tools, provider);
        },
      },
    );
    await world.drive(run.id);
    expect(listed).toEqual(
      [
        "validate_description",
        "submit_description",
        "validate_decision",
        "submit_decision",
        "get_workflow_result_status",
        "report_progress",
        "read_artifact",
        "ask_human",
      ].filter((name) => name !== "report_progress"),
    );
    // The turn declared its slots and extra tools to the bridge.
    const turn = world.provider.turns()[0]!;
    expect(turn.options.workflowResultSlots?.map((slot) => slot.tool)).toEqual([
      "submit_description",
      "submit_decision",
    ]);
    expect(turn.options.workflowResultExtraTools).toEqual(["read_artifact", "ask_human"]);
    expect(turn.options.readOnly).toBe(true);
    expect(turn.options.mode).toBe("plan");
  });

  test("a node that does not opt in has no ask_human", async () => {
    let listed: string[] = [];
    const { world, run } = await launched(
      {},
      {
        script: async (turn, tools, provider) => {
          listed = await tools.list();
          return submittingScript()(turn, tools, provider);
        },
      },
    );
    await world.drive(run.id);
    expect(listed).not.toContain("ask_human");
    expect(world.provider.turns()[0]!.prompt).toContain(
      "Nobody is watching this step: do not ask the user questions",
    );
  });

  test("read_artifact reads only the step's inputs, by path, within bounds", async () => {
    const reads: Record<string, unknown>[] = [];
    const { world, run } = await launched(
      {},
      {
        script: async (turn, tools, provider) => {
          const ticketId = /- ([a-f0-9]{64})/.exec(turn.prompt)?.[1];
          reads.push(toolContent(await tools.call("read_artifact", { id: ticketId })));
          reads.push(
            toolContent(
              await tools.call("read_artifact", { id: ticketId, path: "criteria[1].id" }),
            ),
          );
          reads.push(
            toolContent(await tools.call("read_artifact", { id: ticketId, path: "nothing.here" })),
          );
          reads.push(toolContent(await tools.call("read_artifact", { id: "f".repeat(64) })));
          return submittingScript()(turn, tools, provider);
        },
      },
    );
    await world.drive(run.id);
    expect(reads[0]).toMatchObject({ ok: true, type: "ticket@1", value: TEST_TICKET });
    expect(reads[1]).toMatchObject({ ok: true, path: "criteria.1.id", value: "ac-2" });
    expect(reads[2]).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(reads[3]).toMatchObject({ ok: false, error: { code: "not_an_input" } });
  });

  test("a builder runs as an ordinary turn", async () => {
    const { world, run } = await launched({ profile: "builder" });
    const done = await world.drive(run.id);
    const activation = activationOf(done);
    expect(activation.session?.turnMode).toBe("build");
    const turn = world.provider.turns()[0]!;
    expect(turn.options.readOnly).toBeUndefined();
    expect(turn.options.mode).toBe("build");
    const created = world.provider.session(turn.sessionId).createOptions;
    expect(created.readOnly).toBeUndefined();
    expect(created.reviewerSession).toBeUndefined();
  });

  test("a researcher on Claude keeps hosted search: an ordinary turn, tier at most provider-configured", async () => {
    const { world, run } = await launched({ profile: "researcher" });
    const done = await world.drive(run.id);
    const activation = activationOf(done);
    expect(activation.session?.turnMode).toBe("build");
    expect(activation.enforcement).not.toBe("enforced");
    expect(activation.enforcementReason).toContain("hosted web search stays available");
    expect(world.provider.turns()[0]!.options.readOnly).toBeUndefined();
  });

  test("a researcher on Codex runs read-only", async () => {
    const { world, run } = await launched({ profile: "researcher" }, { agent: "codex" });
    const done = await world.drive(run.id);
    expect(activationOf(done).session?.turnMode).toBe("read-only");
    expect(world.provider.turns()[0]!.options.readOnly).toBe(true);
  });

  test("a workspace output is filled from Git after the turn", async () => {
    const { world, run } = await launched({ profile: "builder", workspaceOutput: true });
    const done = await world.drive(run.id);
    const activation = activationOf(done);
    const code = await world.artifacts.get(run.id, activation.outputs.code!);
    expect(code && "value" in code.body ? code.body.value : undefined).toEqual({
      branch: "main",
      headRef: AGENT_TEST_COMMIT,
      baseRef: AGENT_TEST_BASE_COMMIT,
    });
  });

  test("one reminder after the idle-poll bound, in the same session, then completion", async () => {
    const { world, run } = await launched(
      {},
      {
        script: async (turn, tools, provider) =>
          turn.index === 1 ? "idle" : submittingScript()(turn, tools, provider),
      },
    );
    const done = await world.drive(run.id);
    expect(done.status).toBe("complete");
    const turns = world.provider.turns();
    expect(turns).toHaveLength(2);
    expect(turns[1]!.sessionId).toBe(turns[0]!.sessionId);
    expect(turns[1]!.requestId).not.toBe(turns[0]!.requestId);
    expect(turns[1]!.prompt).toContain("Orkestrator has not received your results");
    // The reminder carries the new request's own result instruction and keys.
    const keys = Object.values(turnSlots(turns[1]!));
    for (const key of keys) expect(turns[1]!.prompt).toContain(key);
    expect(activationOf(done).session?.reminderSent).toBe(true);
  });

  test("a second silent turn fails the step as an invalid result", async () => {
    const { world, run } = await launched({}, { script: async () => "idle" });
    const done = await world.drive(run.id);
    expect(done.status).toBe("failed");
    const activation = activationOf(done);
    expect(activation.errorCause).toBe("invalid-result");
    expect(activation.error).toContain("finished without calling submit_description");
  });

  test.each(["silent", "refused"] as const)(
    "the reminder and failure report refusals for the missing required output (%s reminder)",
    async (reminder) => {
      const { world, run } = await launched(
        { requiredDecision: true },
        {
          script: async (turn, tools, provider) => {
            if (turn.index === 2 && reminder === "silent") return "idle";
            await submittingScript()(turn, tools, provider);
            const refused = await tools.call("submit_decision", {
              resultKey: turnSlots(turn).decision,
              result: turn.index === 1 ? '{"choice":}' : '{"choice":"ship"}}',
            });
            expect(refused.isError).toBe(true);
            return "idle";
          },
        },
      );
      const failed = await world.drive(run.id);
      const turns = world.provider.turns();
      expect(turns).toHaveLength(2);
      expect(turns[1]!.prompt).toContain("The input check refused your 1 call before validation");
      expect(turns[1]!.prompt).toContain("Those calls targeted `submit_decision`");
      expect(turns[1]!.prompt).toContain("where a value of `$.choice` was expected");
      const activation = activationOf(failed);
      expect(activation.errorCause).toBe("invalid-result");
      const repeated = reminder === "refused";
      expect(activation.error).toContain(
        `called submit_decision (or its validation tool) ${repeated ? "2 times" : "once"}`,
      );
      expect(activation.error).toContain(
        repeated
          ? "Remove the extra `}` at character 17"
          : "where a value of `$.choice` was expected",
      );
    },
  );

  test("a provider restart that cut the turn short is continued once", async () => {
    const { world, run } = await launched(
      {},
      {
        script: async (turn, tools, provider) =>
          turn.index === 1 ? "restart" : submittingScript()(turn, tools, provider),
      },
    );
    const done = await world.drive(run.id);
    expect(done.status).toBe("complete");
    const turns = world.provider.turns();
    expect(turns).toHaveLength(2);
    expect(turns[1]!.prompt).toContain("Orkestrator restarted while you were working");
  });

  test("a turn the weekly limit stopped continues in its session on the new account", async () => {
    const { world, run } = await launched(
      {},
      {
        script: async (turn, tools, provider) =>
          turn.index === 1 ? "error" : submittingScript()(turn, tools, provider),
      },
    );
    const calls: number[] = [];
    world.provider.usageLimitStop = async (input) => {
      calls.push(input.resends);
      return "resend";
    };
    const done = await world.drive(run.id);
    expect(done.status).toBe("complete");
    expect(calls).toEqual([0]);
    const turns = world.provider.turns();
    expect(turns).toHaveLength(2);
    expect(turns[1]!.sessionId).toBe(turns[0]!.sessionId);
    expect(turns[1]!.requestId).not.toBe(turns[0]!.requestId);
    expect(turns[1]!.prompt).toContain("weekly usage limit ran out");
  });

  test("a reviewer waiting on a sibling's bridge switch resumes even when the replacement reports idle", async () => {
    const { world, run } = await launched(
      {},
      {
        script: async (turn, tools, provider) =>
          turn.index === 1 ? "error" : submittingScript()(turn, tools, provider),
      },
    );
    const stops: string[] = [];
    world.provider.hasPendingLimitStop = (id) => id === stops[0];
    world.provider.usageLimitStop = async ({ requestId }) => {
      stops.push(requestId);
      if (stops.length > 1) return "resend";
      // The sibling replaces the bridge before this stop's next poll.
      world.provider.session(world.provider.turns()[0]!.sessionId).status = "idle";
      return "wait";
    };
    const done = await world.drive(run.id);
    const turns = world.provider.turns();
    expect(stops).toEqual([turns[0]!.requestId, turns[0]!.requestId]);
    expect(done.status).toBe("complete");
    expect(turns).toHaveLength(2);
    expect(turns[1]!.prompt).toContain("weekly usage limit ran out");
  });

  test("a turn that cannot move fails the step, without a second turn", async () => {
    const { world, run } = await launched({}, { script: async () => "error" });
    world.provider.usageLimitStop = async () => "stop";
    const done = await world.drive(run.id);
    expect(activationOf(done).errorCause).toBe("provider-error");
    expect(world.provider.turns()).toHaveLength(1);
  });

  test("a session failure fails the step as a provider error", async () => {
    const { world, run } = await launched({}, { script: async () => "error" });
    const done = await world.drive(run.id);
    expect(activationOf(done).errorCause).toBe("provider-error");
  });
});

describe("structured output transport", () => {
  test("one combined schema; a contract failure gets a bounded repair turn", async () => {
    const { world, run } = await launched(
      {},
      {
        toolResults: false,
        script: async (turn, _tools, provider) => {
          const value =
            turn.index === 1
              ? { description: { title: "" }, decision: null }
              : { description: TEST_DESCRIPTION, decision: { choice: "ship", rationale: "Done." } };
          provider.session(turn.sessionId).structured.set(turn.requestId, {
            ok: true,
            provider: "claude",
            requestId: turn.requestId,
            value,
          });
          return "idle";
        },
      },
    );
    const done = await world.drive(run.id);
    expect(done.status).toBe("complete");
    const turns = world.provider.turns();
    expect(turns[0]!.options.schema).toMatchObject({
      type: "object",
      required: ["description", "decision"],
    });
    expect(turns[1]!.prompt).toContain("did not satisfy the result contract");
    expect(turns[1]!.prompt).not.toContain(FIX_REPORT_REPAIR_PRESERVE_INSTRUCTION);
    const activation = activationOf(done);
    expect(Object.keys(activation.outputs).sort()).toEqual(["decision", "description"]);
    expect(activation.session?.repairAttempts).toBe(1);
  });

  test("a Fix report's repair turn is told what it may do with a failed check", async () => {
    const limitation = "Not tested on Windows.";
    const fix = {
      complete: true,
      summary: "Fixed it.",
      filesChanged: [],
      commandsRun: [],
      notes: [],
      limitations: [] as string[],
    };
    const template = agentTestTemplate();
    const node = template.nodes[0] as unknown as { outputs: object[] };
    node.outputs.push({ name: "fix", type: "address-findings-result@2" });
    world = await graphAgentWorld({
      toolResults: false,
      script: async (turn, _tools, provider) => {
        provider.session(turn.sessionId).structured.set(turn.requestId, {
          ok: true,
          provider: "claude",
          requestId: turn.requestId,
          value: {
            description: TEST_DESCRIPTION,
            decision: null,
            fix: turn.index === 1 ? { ...fix, limitations: [limitation] } : fix,
          },
        });
        return "idle";
      },
    });
    world.start();
    const run = await world.launch(template, { ticket: TEST_TICKET, target: TEST_WORKSPACE });
    const done = await world.drive(run.id);
    expect(done.status).toBe("complete");
    const repair = world.provider.turns()[1]!.prompt;
    expect(repair).toContain(limitation);
    expect(repair).toContain(FIX_REPORT_REPAIR_PRESERVE_INSTRUCTION);
    const artifact = await world.artifacts.get(run.id, activationOf(done).outputs.fix!);
    const stored = artifact && "value" in artifact.body ? artifact.body.value : undefined;
    expect((stored as typeof fix & { notes: string[] }).notes).toEqual([
      `${KEPT_ENTRY_NOTE_PREFIX}limitation: ${limitation}`,
    ]);
  });

  test("a decision outside the port's choices is repaired, not accepted", async () => {
    const { world, run } = await launched(
      {},
      {
        toolResults: false,
        script: async (turn, _tools, provider) => {
          provider.session(turn.sessionId).structured.set(turn.requestId, {
            ok: true,
            provider: "claude",
            requestId: turn.requestId,
            value: {
              description: TEST_DESCRIPTION,
              decision: { choice: turn.index === 1 ? "maybe" : "hold", rationale: "Wait." },
            },
          });
          return "idle";
        },
      },
    );
    const done = await world.drive(run.id);
    expect(done.status).toBe("complete");
    expect(world.provider.turns()).toHaveLength(2);
  });
});

describe("restart recovery", () => {
  test("a crash between the durable dispatching and the send re-sends under the same id", async () => {
    world = await graphAgentWorld({ script: submittingScript() });
    world.start();
    const run = await world.launch(agentTestTemplate(), {
      ticket: TEST_TICKET,
      target: TEST_WORKSPACE,
    });
    let crashed = false;
    let journaled: string | undefined;
    world.provider.beforeSend = async () => {
      if (crashed) return;
      crashed = true;
      const stored = await world!.run(run.id);
      journaled = activationOf(stored).session?.dispatchState;
      // The process dies here: the send never happens.
      await new Promise(() => {});
    };
    void world.current().service.advanceNow(run.id);
    while (!crashed) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(journaled).toBe("dispatching");
    world.restart();
    const done = await world.drive(run.id);
    expect(done.status).toBe("complete");
    const turns = world.provider.turns();
    expect(turns).toHaveLength(1);
    expect(world.provider.duplicateDeliveries).toBe(0);
  });

  test("a send that landed before the crash is proven and observed, never run twice", async () => {
    world = await graphAgentWorld({ script: submittingScript() });
    world.start();
    const run = await world.launch(agentTestTemplate(), {
      ticket: TEST_TICKET,
      target: TEST_WORKSPACE,
    });
    let crashed = false;
    world.provider.beforeSend = async (turn) => {
      if (crashed) return;
      crashed = true;
      // The prompt reached the provider, then the backend died before the
      // send returned: a late delivery of the first attempt.
      world!.provider.deliver(world!.provider.session(turn.sessionId), turn);
      await new Promise(() => {});
    };
    void world.current().service.advanceNow(run.id);
    while (!crashed) await new Promise((resolve) => setTimeout(resolve, 5));
    world.restart();
    const done = await world.drive(run.id);
    expect(done.status).toBe("complete");
    expect(world.provider.deliveries).toHaveLength(1);
  });

  test("a dispatch the provider retired as lost fails the step", async () => {
    world = await graphAgentWorld({ script: submittingScript() });
    world.start();
    const run = await world.launch(agentTestTemplate(), {
      ticket: TEST_TICKET,
      target: TEST_WORKSPACE,
    });
    let crashed = false;
    world.provider.beforeSend = async (turn) => {
      if (crashed) return;
      crashed = true;
      world!.provider.journal.set(turn.requestId, "lost");
      await new Promise(() => {});
    };
    void world.current().service.advanceNow(run.id);
    while (!crashed) await new Promise((resolve) => setTimeout(resolve, 5));
    world.restart();
    const done = await world.drive(run.id);
    expect(done.status).toBe("failed");
    expect(activationOf(done).error).toContain("lost in a provider restart");
    expect(activationOf(done).errorCause).toBe("provider-error");
    expect(world.provider.deliveries).toHaveLength(0);
  });

  test("an unprovable dispatch parks within the idle bound and then fails, never re-sent", async () => {
    world = await graphAgentWorld({ script: submittingScript() });
    world.provider.provesAbsence = false;
    world.start();
    const run = await world.launch(agentTestTemplate(), {
      ticket: TEST_TICKET,
      target: TEST_WORKSPACE,
    });
    let crashed = false;
    world.provider.beforeSend = async () => {
      if (crashed) return;
      crashed = true;
      await new Promise(() => {});
    };
    void world.current().service.advanceNow(run.id);
    while (!crashed) await new Promise((resolve) => setTimeout(resolve, 5));
    world.restart();
    const done = await world.drive(run.id);
    expect(done.status).toBe("failed");
    expect(activationOf(done).error).toContain("acceptance could not be confirmed");
    expect(world.provider.deliveries).toHaveLength(0);
  });
});

for (const failure of ["setup", "lost"] as const) {
  test(`unstartable review activation persists and projects a ${failure} failure`, async () => {
    world = await graphAgentWorld();
    world.provider.beforeSend = (turn) => {
      if (failure === "lost") {
        world!.provider.journal.set(turn.requestId, "lost");
        throw new AmbiguousPromptDispatchError("acceptance unknown");
      }
      throw new ProviderDispatchPreparationError("MCP registration unavailable");
    };
    world.start();
    // Exercise the real executor and journal with a review-named agent node.
    const template = JSON.parse(
      JSON.stringify(agentTestTemplate()).replaceAll('"describe"', '"review"'),
    ) as ReturnType<typeof agentTestTemplate>;
    const review = template.nodes[0]!;
    if (review.kind !== "agent") throw new Error("expected agent");
    review.replicate = { over: "panel", role: "worker" };
    template.roles = [{ key: "worker", multiplicity: "panel" }];
    template.outputs = [];
    template.limits.maxAgentSessions = 40;
    const run = await world.launch(
      template,
      { ticket: TEST_TICKET, target: TEST_WORKSPACE },
      { worker: [{ platform: "opencode", model: "model" }] },
    );
    const done = await world.drive(run.id);
    const activation = activationOf(done, "review");
    expect(activation.state).toBe("failed");
    expect(activation.session?.agentStarted).toBe(false);
    expect(activation.session?.providerSessionId).toBeDefined();
    expect(activation.error).toContain(
      failure === "setup" ? "MCP registration unavailable" : "lost",
    );
    const workflow: MultiReviewWorkflow = {
      version: MULTI_REVIEW_WORKFLOW_VERSION,
      controller: "backend",
      id: "workflow",
      projectId: "p1",
      environmentId: "e1",
      targetBranch: "main",
      phase: "reviewing",
      engine: "graph",
      graphRun: { runId: run.id },
      backendRevision: 0,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      reviewers: [{ id: "reviewer", agent: "opencode", model: "model", status: "pending" }],
      addressFindingsModel: { agent: "opencode", model: "model" },
    };
    const projected = await projectMultiReviewGraphRun(workflow, done, (id) =>
      world!.artifacts.get(run.id, id),
    );
    expect(projected.reviewers[0]).toMatchObject({
      status: "failed",
      startFailed: true,
      error: activation.error,
    });
  });
}

test("graph Multi Review structured Claude preflight refuses before sends, including retry", async () => {
  let probes = 0;
  const explanation = "Container cannot reach the agent tools server";
  const { world, run } = await launched(
    {},
    {
      runId: "multi-review-preflight",
      environmentType: "containerized",
      toolResults: false,
      assertAgentToolsReachable: async () => {
        probes++;
        throw new Error(explanation);
      },
    },
  );
  for (let attempt = 0; attempt < 2; attempt++) {
    const failed = await world.drive(run.id);
    const activation = activationOf(failed);
    expect(activation.state).toBe("failed");
    expect(activation.error).toContain(explanation);
    expect(world.provider.deliveries).toHaveLength(0);
    expect(probes).toBe(attempt + 1);
    if (attempt === 0) await world.current().service.restart(run.id, activation.key);
  }
});

for (const scope of ["codex", "local", "other-graph"] as const) {
  test(`graph structured preflight skips ${scope}`, async () => {
    let probes = 0;
    const { world, run } = await launched(
      {},
      {
        agent: scope === "codex" ? "codex" : "claude",
        runId: scope === "other-graph" ? "ordinary-graph" : "multi-review-preflight",
        environmentType: scope === "local" ? "local" : "containerized",
        toolResults: false,
        assertAgentToolsReachable: async () => {
          probes++;
          throw new Error("unreachable");
        },
      },
    );
    await world.drive(run.id);
    expect(world.provider.deliveries.length).toBeGreaterThan(0);
    expect(probes).toBe(0);
  });
}
