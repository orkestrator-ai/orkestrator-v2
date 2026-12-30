import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import { IMPLEMENTATION_HANDOVER_JSON_SCHEMA } from "@orkestrator/protocol/implementation-handover";
import type { StructuredOutputResult } from "@orkestrator/protocol/structured-output";
import type { SubmittedTestList } from "@orkestrator/protocol/change-tests";
import { TEST_LIST_BLOCK } from "@orkestrator/protocol/test-list-block";
import type { FakeRepository } from "../build-pipeline/test-step-test-support.js";
import type { StorageService } from "../storage/service.js";
import { dispatchMultiReviewAddressFindingsPrompt } from "./address-findings-dispatch.js";
import type { InteractiveAddressFindingsTurnOutcome } from "./auto-pr.js";
import {
  graphReviewIssue,
  graphReviewReport,
  graphReviewWorld,
  type GraphReviewWorld,
} from "./graph-test-support.js";
import type { MultiReviewService, MultiReviewServiceOptions } from "./service.js";
import {
  autoPrAddressFindingsDispatch,
  autoPrInvoker,
  consolidatedReport,
  Provider,
  REVIEW_FINGERPRINT,
  withService,
} from "./service-test-support.js";
import { multiReviewFixPrompt } from "./test-step-prompts.js";

export type Engine = "bespoke" | "graph";
export const ENGINES: Engine[] = ["bespoke", "graph"];

/** The code block an Address Findings turn ends with. */
export function listBlock(list: SubmittedTestList | string): string {
  const body = typeof list === "string" ? list : JSON.stringify(list);
  return `Done.\n\n\`\`\`${TEST_LIST_BLOCK}\n${body}\n\`\`\`\n`;
}

export interface TestedReview {
  service: MultiReviewService;
  storage: StorageService;
  provider: Provider;
  repo: FakeRepository;
  id: string;
  /** The PR agent launches. */
  prs: Record<string, unknown>[];
  /** The prompt of every Address Findings turn, in order. */
  fixes: string[];
  /** Every phase the review went through, without repeats. */
  phases: string[];
  /** How the next Address Findings turns end; `completed` unless set. `refused` ones never start. */
  turn: {
    outcome: Exclude<InteractiveAddressFindingsTurnOutcome, "pending">;
    refused?: boolean;
  };
  read(): Promise<MultiReviewWorkflow>;
  pass(): Promise<MultiReviewWorkflow>;
  until(predicate: (workflow: MultiReviewWorkflow) => boolean): Promise<MultiReviewWorkflow>;
  /** Passes until nothing is left to do for the review. */
  settle(): Promise<MultiReviewWorkflow>;
}

export interface TestedReviewOptions {
  engine?: Engine;
  autoAddressFindings?: boolean;
  autoPr?: boolean;
  findings?: boolean;
  /** Delivers Address Findings turns through the production dispatcher to these agents. */
  nativeAgents?: Parameters<typeof dispatchMultiReviewAddressFindingsPrompt>[0];
  serviceOptions?: Partial<MultiReviewServiceOptions>;
}

/**
 * Runs a Multi Review in the default order on either engine, with scripted
 * agents and no provider. The first handover of `repo` is preparation's; each
 * later one is an Address Findings turn's, in order.
 */
export async function withTestedReview(
  repo: FakeRepository,
  run: (review: TestedReview) => Promise<void>,
  options: TestedReviewOptions = {},
): Promise<void> {
  const provider = new Provider();
  const pr = autoPrInvoker();
  const fixes: string[] = [];
  const turn: TestedReview["turn"] = { outcome: "completed" };
  let turns = 0;
  const preparationKey = "preparation";
  const invoke = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    const answered = repo.intercept(command, args);
    if (answered !== undefined) {
      return (
        command === "get_environment_uncommitted_paths"
          ? { fingerprint: REVIEW_FINGERPRINT, ...(answered as object) }
          : answered
      ) as T;
    }
    return pr.invoke<T>(command, args);
  };
  const structured = provider.structured.bind(provider);
  provider.structured = async <T>(sessionId: string, requestId: string) =>
    provider.sends.get(requestId)?.options.schema === IMPLEMENTATION_HANDOVER_JSON_SCHEMA
      ? ({
          ok: true,
          provider: "claude",
          requestId,
          value: repo.answer("build", preparationKey),
        } as StructuredOutputResult<T>)
      : structured<T>(sessionId, requestId);
  // An Address Findings turn commits as its last message is first read.
  provider.messages = async () => {
    const answer = repo.answer("address-findings", `turn-${turns}`) as {
      testList: SubmittedTestList | string | null;
    };
    return [
      { id: "prompt", role: "user", content: "Address the findings" },
      {
        id: "answer",
        role: "assistant",
        content: answer.testList === null ? "Done." : listBlock(answer.testList),
      },
    ];
  };
  if (options.findings) provider.reviewerReport = { ...consolidatedReport };
  const serviceOptions: Partial<MultiReviewServiceOptions> = {
    provider: async () => provider,
    dispatchAddressFindingsPrompt: async (workflow, ...rest) => {
      if (turn.refused) throw new Error("The agent could not start");
      turns += 1;
      fixes.push(multiReviewFixPrompt(workflow, "excuse"));
      if (options.nativeAgents) {
        return dispatchMultiReviewAddressFindingsPrompt(options.nativeAgents, workflow);
      }
      return autoPrAddressFindingsDispatch(workflow, ...rest);
    },
    interactiveAddressFindingsTurnOutcome: async () => turn.outcome,
    ...options.serviceOptions,
  };

  const drive = async (
    context: Pick<TestedReview, "service" | "storage" | "id"> & { graph?: GraphReviewWorld },
  ) => {
    const { service, storage, id, graph } = context;
    const phases: string[] = [];
    const read = async () =>
      (await storage.getMultiReviewWorkflow(id))!.snapshot as MultiReviewWorkflow;
    const pass = async () => {
      await service.advanceNow(id);
      const current = await read();
      if (current.graphRun && !current.graphRun.settled) {
        graph!.time.jump(3_000);
        await graph!.graphRuns.advanceNow(current.graphRun.runId);
      }
      if (phases.at(-1) !== current.phase) phases.push(current.phase);
      return current;
    };
    const until: TestedReview["until"] = async (predicate) => {
      let current = await read();
      for (let count = 0; count < 150 && !predicate(current); count += 1) current = await pass();
      if (!predicate(current)) {
        throw new Error(
          `Stuck in ${current.phase}: ${current.error ?? current.testing?.problem ?? phases.join(" > ")}`,
        );
      }
      return current;
    };
    await run({
      service,
      storage,
      provider,
      repo,
      id,
      prs: pr.launches,
      fixes,
      phases,
      turn,
      read,
      pass,
      until,
      settle: () => until(settled),
    });
  };

  if (options.engine === "graph") {
    const graph = await graphReviewWorld({ testOrder: "after-fixes", invoke, serviceOptions });
    try {
      scriptGraph(graph, repo, options.findings === true, preparationKey);
      const started = await graph.start({
        autoAddressFindings: options.autoAddressFindings === true,
        autoPr: options.autoPr === true,
      });
      await drive({
        service: graph.service,
        storage: graph.fixture.storage,
        id: started.id,
        graph,
      });
    } finally {
      await graph.close();
    }
    return;
  }
  await withService(
    "env-tested-review",
    provider,
    async ({ service, storage, start }) => {
      const started = await start();
      await drive({ service, storage, id: started.id });
    },
    {
      packageFlow: true,
      testOrder: "after-fixes",
      autoAddressFindings: options.autoAddressFindings === true,
      autoPr: options.autoPr === true,
      invoke,
      serviceOptions,
    },
  );
}

function scriptGraph(
  graph: GraphReviewWorld,
  repo: FakeRepository,
  findings: boolean,
  preparationKey: string,
): void {
  graph.fakes.scripts.set("plan", ({ port }) => {
    if (port !== "tests") return undefined;
    const { testList } = repo.answer("build", preparationKey) as {
      testList: SubmittedTestList | null;
    };
    return { markdown: testList === null ? "Nothing to hand over." : listBlock(testList) };
  });
  graph.fakes.scripts.set("review", ({ port }) =>
    port === "report"
      ? graphReviewReport(findings ? { issues: [graphReviewIssue("Broken")] } : {})
      : undefined,
  );
  graph.fakes.scripts.set("consolidate", ({ port }) =>
    port === "report"
      ? graphReviewReport(
          findings
            ? {
                issues: [
                  { ...graphReviewIssue("Broken"), reviewSourceIds: ["review/panel.1/issue-1"] },
                ],
                verdict: { ready: "with-fixes", reasoning: "Fix first" },
              }
            : {},
        )
      : undefined,
  );
}

/** Whether the review waits for nothing but the user. */
export function settled(workflow: MultiReviewWorkflow): boolean {
  if (workflow.graphRun && !workflow.graphRun.settled) return false;
  if (workflow.phase !== "ready" && workflow.phase !== "interactive") {
    return ["failed", "cancelled", "completed", "paused"].includes(workflow.phase);
  }
  return (
    workflow.testing?.active !== true &&
    workflow.addressPromptPending !== true &&
    workflow.addressFindingsSession?.status !== "running" &&
    workflow.autoPrLaunch?.state !== "pending"
  );
}
