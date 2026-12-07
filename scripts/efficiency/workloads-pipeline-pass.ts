/**
 * Build-pipeline pass reads (efficiency item 2005, finding L-1): the bridge
 * requests one supervisor pass makes over a running session that sits at no
 * persist boundary, against a real `HttpBridgeProvider` and a counting stub
 * bridge that does or does not report state revisions.
 *
 * A pass lists the session's pending interactions (the side routes) and reads
 * its status. From item 2005 on, both go through `observePipelinePass`
 * (`build-pipeline/pass-observation.ts`), which the supervisor calls; at an
 * older root, which has no such function, the case reproduces the order the
 * supervisor used then, call for call: the interaction snapshot, then
 * `readProviderStatus`. Nothing touches a profile, a provider or the network.
 *
 * The `reviewer` cases are an unattended reviewer's poll (efficiency item
 * 2011): `observeUnattendedSession` where it exists, else the order reviewer
 * polls used before it, which the `sequential` case keeps as a reference.
 */
import type { CaseDefinition, WorkloadContext, WorkloadDefinition } from "./harness.js";

type Json = Record<string, unknown>;

interface PassProvider {
  interactions: { listPendingInteractions(sessionId: string): Promise<{ requests: unknown[] }> };
  observeSession?: (sessionId: string) => Promise<unknown>;
  status(sessionId: string): Promise<unknown>;
}

interface PassModule {
  observePipelinePass(input: {
    provider: unknown;
    sessionId: string;
    requestId?: string;
    enforcePendingInteraction: () => Promise<boolean>;
  }): Promise<{ handled: boolean; status?: { status: string } }>;
  observeUnattendedSession?(input: {
    provider: unknown;
    sessionId: string;
    requestId?: string;
    answerInteractions: () => Promise<number>;
  }): Promise<{ status: string }>;
}

/** How a pass reads: the pipeline's, the earlier order, or a reviewer poll's. */
type PassOrder = "pipeline" | "sequential" | "reviewer";

const SESSION = "s1";
const PASSES = 20;

/** The stub bridge: one running session, its state route and side routes. */
function stubBridge(agent: "claude" | "codex", revisions: boolean) {
  const state = {
    revision: 1,
    approvals: [] as unknown[],
    body: {
      status: "running",
      phase: "running",
      title: "Pipeline stage",
      turnId: "7",
    } as Json,
  };
  const counters: Record<string, number> = {};
  const count = (name: string) => {
    counters[name] = (counters[name] ?? 0) + 1;
  };
  const statePath = agent === "claude" ? `/session/${SESSION}` : `/session/${SESSION}/status`;
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    count("requests");
    if (url.pathname === statePath) {
      const stateRevision = `gen:${state.revision}`;
      const known = url.searchParams.get("knownStateRevision");
      if (known === null) count("state.unconditional");
      else count("state.conditional");
      if (!revisions) return json(state.body);
      if (known === stateRevision) {
        count("state.unchangedAnswers");
        return json({ unchanged: true, stateRevision });
      }
      return json({ ...state.body, stateRevision });
    }
    const side = url.pathname.slice(`/session/${SESSION}/`.length);
    count(`side.${side}`);
    count("side.total");
    if (side === "approvals") return json({ approvals: state.approvals });
    if (side === "interactions") return json({ interactions: [] });
    if (side === "questions") return json({ questions: [] });
    if (side === "plan-approvals") return json({ approvals: [] });
    if (side === "config") return json({ model: "gpt", mode: "build" });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { state, counters, fetchImpl };
}

export async function pipelinePassWorkload(context: WorkloadContext): Promise<WorkloadDefinition> {
  const providerModule = await context.load<{
    HttpBridgeProvider: new (connection: Json, fetchImpl: typeof fetch) => PassProvider;
  }>("apps/backend/src/core/http-bridge/provider.ts");
  const contract = await context.load<{
    readProviderStatus: (provider: unknown, sessionId: string) => Promise<{ status: string }>;
  }>("apps/backend/src/core/agent-provider-contract.ts");
  const pass = await context.loadOptional<PassModule>(
    "apps/backend/src/core/build-pipeline/pass-observation.ts",
  );

  const onePass = async (provider: PassProvider, order: PassOrder): Promise<string> => {
    // Pending interactions with nothing to apply: `enforcePendingInteraction`
    // reads the provider's snapshot and returns false.
    const enforce = async () => {
      await provider.interactions.listPendingInteractions(SESSION);
      return false;
    };
    if (order === "reviewer" && pass?.observeUnattendedSession) {
      // An unattended reviewer answers what it lists; here there is nothing.
      const status = await pass.observeUnattendedSession({
        provider,
        sessionId: SESSION,
        answerInteractions: async () =>
          (await provider.interactions.listPendingInteractions(SESSION)).requests.length,
      });
      return status.status;
    }
    if (pass && order === "pipeline") {
      const result = await pass.observePipelinePass({
        provider,
        sessionId: SESSION,
        enforcePendingInteraction: enforce,
      });
      return result.status?.status ?? "handled";
    }
    await enforce();
    return (await contract.readProviderStatus(provider, SESSION)).status;
  };

  const caseFor = (
    id: string,
    description: string,
    agent: "claude" | "codex",
    options: { revisions: boolean; moves: boolean; order?: PassOrder },
  ): CaseDefinition => ({
    id,
    description,
    run: async () => {
      const bridge = stubBridge(agent, options.revisions);
      const provider = new providerModule.HttpBridgeProvider(
        { agent, baseUrl: "http://bridge.invalid", authToken: "token" },
        bridge.fetchImpl,
      );
      // The first pass after a provider is created has nothing to be
      // conditional on; the counters are the steady state after it.
      await onePass(provider, options.order ?? "pipeline");
      await onePass(provider, options.order ?? "pipeline");
      for (const key of Object.keys(bridge.counters)) delete bridge.counters[key];
      let running = 0;
      const started = performance.now();
      for (let index = 0; index < PASSES; index += 1) {
        if (options.moves) {
          bridge.state.revision += 1;
          bridge.state.body = { ...bridge.state.body, title: `Pipeline stage ${index}` };
        }
        if ((await onePass(provider, options.order ?? "pipeline")) === "running") running += 1;
      }
      const measuredMs = performance.now() - started;
      return {
        counters: {
          passes: PASSES,
          runningPasses: running,
          requests: bridge.counters.requests ?? 0,
          requestsPerPass: (bridge.counters.requests ?? 0) / PASSES,
          "state.unconditional": bridge.counters["state.unconditional"] ?? 0,
          "state.conditional": bridge.counters["state.conditional"] ?? 0,
          "state.unchangedAnswers": bridge.counters["state.unchangedAnswers"] ?? 0,
          "side.total": bridge.counters["side.total"] ?? 0,
          "side.config": bridge.counters["side.config"] ?? 0,
        },
        measuredMs,
      };
    },
  });

  return {
    id: "p-pipeline-pass-reads",
    title: "Build-pipeline pass: bridge requests per pass over a running session",
    findings: ["2005 L-1", "2011"],
    fixture: { passes: PASSES, session: "one running session, no pending interaction" },
    method:
      "Real HttpBridgeProvider over a counting stub bridge. Each pass lists pending interactions and reads the status, through observePipelinePass where it exists, else (and in the `sequential` case, the order reviewer polls used before item 2011) the interaction snapshot, then readProviderStatus. `reviewer` cases go through observeUnattendedSession where it exists, else that earlier order. Warm-up discovers revision support and primes the side cache before counting passes. `moving` cases advance the state revision before every pass.",
    cases: [
      caseFor("claude-revisions-unchanged", "Claude bridge with revisions, unchanged", "claude", {
        revisions: true,
        moves: false,
      }),
      caseFor("codex-revisions-unchanged", "Codex bridge with revisions, unchanged", "codex", {
        revisions: true,
        moves: false,
      }),
      caseFor("claude-revisions-moving", "Claude bridge with revisions, state moves", "claude", {
        revisions: true,
        moves: true,
      }),
      caseFor("codex-revisions-moving", "Codex bridge with revisions, state moves", "codex", {
        revisions: true,
        moves: true,
      }),
      caseFor(
        "claude-revisions-unchanged-sequential",
        "Claude bridge with revisions, unchanged, read in the earlier order (a reviewer poll's order)",
        "claude",
        { revisions: true, moves: false, order: "sequential" },
      ),
      caseFor(
        "claude-reviewer-revisions-unchanged",
        "Claude reviewer poll with revisions, unchanged",
        "claude",
        { revisions: true, moves: false, order: "reviewer" },
      ),
      caseFor(
        "codex-reviewer-revisions-unchanged",
        "Codex reviewer poll with revisions, unchanged",
        "codex",
        { revisions: true, moves: false, order: "reviewer" },
      ),
      caseFor(
        "claude-reviewer-revisions-moving",
        "Claude reviewer poll with revisions, state moves",
        "claude",
        { revisions: true, moves: true, order: "reviewer" },
      ),
      caseFor("claude-reviewer-no-revisions", "Claude reviewer poll without revisions", "claude", {
        revisions: false,
        moves: false,
        order: "reviewer",
      }),
      caseFor("claude-no-revisions", "Claude bridge without revisions", "claude", {
        revisions: false,
        moves: false,
      }),
      caseFor("codex-no-revisions", "Codex bridge without revisions", "codex", {
        revisions: false,
        moves: false,
      }),
    ],
  };
}
