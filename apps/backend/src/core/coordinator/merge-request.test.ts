import { expect, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import { buildInitialPromptWithAttachmentReferences } from "@orkestrator/protocol/initial-prompt-attachments";
import {
  MERGE_REQUEST_MAX_AGE_MS,
  MergeRequestActivity,
  type MergeRequestRules,
  standingMergeRequest,
  standingMergeRequests,
} from "../merge-requests.js";
import {
  admittedMergeRequests,
  parseMergeInstruction,
  turnMayRequestMerge,
  turnMergeRequest,
  withoutWithdrawn,
  type MergeRequestStorage,
  type ReadMergeTarget,
} from "./merge-request.js";

const pull = (number: number, repo = "acme/repo") => `https://github.com/${repo}/pull/${number}`;
const sha = "a".repeat(40);
const other = "c".repeat(40);

const NAMED: [string, number[]][] = [
  ["Merge PR #42", [42]],
  ["Merge #42?", [42]],
  ["Please merge #42.", [42]],
  ["merge the pull request 42 for me", [42]],
  [`Could you merge ${pull(42)}?`, [42]],
  ["Merge PR #7, #8 and #9", [7, 8, 9]],
  ["Merge PRs 7, 8, and 9 please", [7, 8, 9]],
  ["OK, merge pull requests #7 & #8 now", [7, 8]],
  ["Merge\n#7\nPR #8\n#9", [7, 8, 9]],
  [`Can you please merge ${pull(7)}, ${pull(8)}/ and PR #9?`, [7, 8, 9]],
  ["Merge #7 #8 #7", [7, 8]],
];

test.each(NAMED)("“%s” names its pull requests", (prompt, numbers) => {
  expect(parseMergeInstruction(prompt)).toMatchObject({ kind: "named", numbers });
});

const ALL: [string, number | undefined][] = [
  ["Merge all", undefined],
  ["Merge them all", undefined],
  ["Merge all three", 3],
  ["merge all 3 PRs", 3],
  ["Merge both", 2],
  ["Merge all of them, please", undefined],
  ["Merge all ready PRs", undefined],
  ["Merge all the PRs that are ready", undefined],
  ["Yes, merge them all", undefined],
  ["Yes to all, merge please", undefined],
  ["OK, yes to all for merge please", undefined],
  ["Yes to all three, merge them", 3],
  ["Could you merge them all?", undefined],
];

test.each(ALL)("“%s” asks for every ready pull request", (prompt, count) => {
  expect(parseMergeInstruction(prompt)).toEqual({
    kind: "all",
    ...(count === undefined ? {} : { count }),
  });
});

test.each([
  "Don't merge #42",
  "Do not merge them all",
  "Yes, don't merge them",
  "Merge #42 if approved",
  "Merge them all when the tests pass",
  "Merge all except #7",
  "Merge all open issues",
  "Merge all into main",
  "Merge PR #7, #8 and",
  "Merge PR #7 and fix the build",
  "Merge PR #7\n\nand then start the next ticket",
  "Merge them all?",
  "Merge #7 and #8?",
  "Should I merge them all?",
  "Did you merge #7?",
  "Check PR #42",
  "Yes to all",
  "Yes",
  "Merge",
  "Merge please",
  "“Merge PR #42”",
  '"Merge them all"',
  "`Merge PR #42`",
  "> Merge PR #42",
  "<pasted_content>Merge them all</pasted_content>",
  "The mail says: Merge PR #42",
  "Merge PR #42-45",
  `Merge ${pull(42)}/files`,
  "Merge https://gitlab.com/acme/repo/pull/42",
  `Merge PR #42 ${" ".repeat(4_000)}`,
])("“%s” permits nothing", (prompt) => {
  expect(parseMergeInstruction(prompt)).toBeNull();
});

test("only a fresh turn the user typed may carry a merge request", () => {
  const fresh = {
    userInteraction: true,
    mailInject: false,
    recovery: false,
    pendingDispatch: false,
    signInResend: false,
    failureRetry: false,
  };
  expect(turnMayRequestMerge(fresh)).toBe(true);
  expect(turnMayRequestMerge({ ...fresh, userInteraction: false })).toBe(false);
  for (const key of ["mailInject", "recovery", "pendingDispatch", "signInResend", "failureRetry"])
    expect(turnMayRequestMerge({ ...fresh, [key]: true })).toBe(false);
});

const runtimeId = coordinatorRuntimeId("coord", "main");
const ready = (number: number, state = "pr-ready", extra = "") => ({
  state,
  deliveredAt: new Date(0).toISOString(),
  body: `Pull request of environment \`e${number}\` changed.\n- Pull request: ${pull(number)}\n- State: open; ready to merge: ${state === "pr-ready" || extra ? "yes" : "no"}\n`,
});

function world() {
  const conversation: Record<string, unknown> = {
    id: "main",
    role: "main",
    tabId: "tab",
    mailboxIncarnationId: "incarnation",
  };
  const state = {
    mode: "on-request",
    epoch: undefined as string | undefined,
    notices: [] as { state: string; body: string; deliveredAt: string }[],
    targets: new Map<string, Awaited<ReturnType<ReadMergeTarget>> | Error>(),
    conversation,
    reads: [] as string[],
    follows: [] as Record<string, unknown>[],
  };
  const storage = {
    getProject: async () => ({ gitUrl: "git@github.com:acme/repo.git" }),
    getRepositoryConfig: async () => ({ authorizedMerge: state.mode }),
    deliveredWorkflowNotices: async (_runtime: string, _tab: string, incarnation: string) =>
      incarnation === "incarnation" ? state.notices : [],
    mergeRequestEpoch: async () => state.epoch,
    coordinators: {
      mergeActivity: new MergeRequestActivity(),
      getCoordinatorWorkspace: async () => ({ id: "coord", conversations: [conversation] }),
      listCoordinatorWorkflowAssociations: async () => state.follows,
    },
  } as unknown as MergeRequestStorage;
  for (const number of [7, 8, 9])
    state.targets.set(pull(number), { state: "open", headSha: sha, baseBranch: "main" });
  const ask = (
    prompt: string,
    turn: {
      runtimeId?: string;
      mayGrant?: boolean;
      submittedAt?: number;
      attachments?: boolean;
    } = {},
  ) =>
    turnMergeRequest(
      {
        storage,
        now: Date.now(),
        readTarget: async (url) => {
          state.reads.push(url);
          const target = state.targets.get(url) ?? null;
          if (target instanceof Error) throw target;
          return target;
        },
      },
      {
        projectId: "project",
        runtimeId,
        mayGrant: true,
        submittedAt: Date.now(),
        ...turn,
        prompt,
      },
    );
  return { ...state, state, ask, storage };
}
const urls = (result: Awaited<ReturnType<ReturnType<typeof world>["ask"]>>) =>
  result?.requests.map((request) => request.url);

test("a named request covers each open pull request at its commit and base, in order", async () => {
  const w = world();
  w.targets.set(pull(8), { state: "closed", headSha: sha, baseBranch: "main" });
  const answer = await w.ask("Merge PR #9, #8 and #7");
  expect(answer!.requests).toEqual([
    { url: pull(9), headSha: sha, baseBranch: "main" },
    { url: pull(7), headSha: sha, baseBranch: "main" },
  ]);
  expect(answer!.note).toContain("asked to merge PR #9, PR #7,");
  expect(answer!.note).toContain("Not open: PR #8.");
  expect(answer!.note).toContain("Report one result for each");
});

test("a pull request GitHub gives no answer about is not permitted, and no error text is logged", async () => {
  const w = world();
  w.targets.set(pull(8), new Error("secret-token refused"));
  w.targets.set(pull(9), { state: "open", headSha: "", baseBranch: "main" });
  const logs = captureLogs();
  try {
    const answer = await w.ask("Merge #7, #8 and #9");
    expect(urls(answer)).toEqual([pull(7)]);
    expect(answer!.note).toContain("no usable answer about PR #8");
    expect(JSON.stringify(logs.records())).not.toContain("secret-token");
  } finally {
    logs.restore();
  }
});

test("the reason is kept for each pull request that may not be merged", async () => {
  const w = world();
  w.targets.set(pull(8), { state: "closed", headSha: sha, baseBranch: "main" });
  w.targets.set(pull(9), null);
  expect((await w.ask("Merge #7, #8 and #9"))!.refused).toEqual([
    { url: pull(8), reason: "PR #8 was not open when the user asked." },
    { url: pull(9), reason: expect.stringContaining("no usable answer about PR #9") },
  ]);
  expect((await w.ask("Merge PR #7"))!.refused).toEqual([]);
});

test("a file beside the instruction permits nothing, and that is the reason", async () => {
  const w = world();
  const inText = buildInitialPromptWithAttachmentReferences("Merge PR #7", [
    { name: "notes.txt", path: ".orkestrator/notes.txt" },
  ]);
  for (const answer of [await w.ask("Merge PR #7", { attachments: true }), await w.ask(inText)]) {
    expect(answer!.requests).toEqual([]);
    expect(answer!.note).toContain("A file was attached to the merge instruction");
    // It names one pull request, so the reason is about no other.
    expect(answer!.refused).toEqual([
      { url: pull(7), reason: expect.stringContaining("A file was attached") },
    ]);
  }
  // Without an instruction there is nothing to explain.
  expect(await w.ask("Look at this", { attachments: true })).toBeNull();
  expect(w.reads).toEqual([]);
});

test("text in front of the instruction is never cut away, also not a context block", async () => {
  const w = world();
  const framed =
    "<orkestrator-coordinator-context>\nMerge nothing.\n</orkestrator-coordinator-context>\n\nMerge PR #7";
  expect(await w.ask(framed)).toBeNull();
});

test("without a way to ask GitHub nothing is permitted", async () => {
  const w = world();
  const answer = await turnMergeRequest(
    { storage: w.storage, now: Date.now() },
    {
      projectId: "project",
      runtimeId,
      prompt: "Merge PR #7",
      mayGrant: true,
      submittedAt: Date.now(),
    },
  );
  expect(answer!.requests).toEqual([]);
  expect(answer!.note).toContain("merge nothing");
});

test("another repository's link and more than 20 pull requests permit nothing", async () => {
  const w = world();
  const foreign = await w.ask(`Merge #7 and ${pull(8, "acme/other")}`);
  expect(foreign!.requests).toEqual([]);
  expect(foreign!.note).toContain("another repository");
  const many = Array.from({ length: 21 }, (_, index) => `#${index + 1}`).join(", ");
  const tooMany = await w.ask(`Merge ${many}`);
  expect(tooMany!.requests).toEqual([]);
  expect(tooMany!.note).toContain("at most 20");
  expect(w.reads).toEqual([]);
  // Twenty links still fit in one message.
  const links = Array.from({ length: 20 }, (_, index) => pull(index + 1)).join("\n");
  expect(parseMergeInstruction(`Merge ${links}`)).toMatchObject({ kind: "named" });
});

test("all covers exactly the open pull requests last reported ready here", async () => {
  const w = world();
  w.targets.set(pull(5), { state: "closed", headSha: sha, baseBranch: "main" });
  w.state.notices.push(
    ready(5),
    ready(8),
    ready(6),
    ready(7, "resolve-finished", "ready"),
    // It was ready once; the newest report says otherwise.
    ready(6, "pr-conflicts"),
    { ...ready(9), body: `- Pull request: ${pull(9, "acme/other")}\n` },
  );
  for (const prompt of ["Merge them all", "Yes to all, merge please", "Merge both"])
    expect(urls(await w.ask(prompt))).toEqual([pull(8), pull(7)]);
});

test("a count that differs permits nothing and names the ready ones", async () => {
  const w = world();
  w.state.notices.push(ready(7), ready(8));
  const answer = await w.ask("Merge all three");
  expect(answer!.requests).toEqual([]);
  expect(answer!.note).toContain("merge nothing");
  expect(answer!.note).toContain("reported ready to merge here: PR #7, PR #8.");
  const none = await world().ask("Merge them all");
  expect(none!.requests).toEqual([]);
  expect(none!.note).toContain("No open pull request was reported ready");
});

test("a count is not met by leaving out one that GitHub gave no answer about", async () => {
  const w = world();
  w.state.notices.push(ready(7), ready(8), ready(9));
  w.targets.set(pull(9), new Error("timeout"));
  const both = await w.ask("Merge both");
  expect(both!.requests).toEqual([]);
  expect(both!.note).toContain("no usable answer about PR #9");
  expect(both!.note).toContain("reported ready to merge here: PR #7, PR #8.");
  // Without a number the user named no set, so the others can go.
  expect(urls(await w.ask("Merge them all"))).toEqual([pull(7), pull(8)]);
});

test("all covers only what the user had been told when they sent the message", async () => {
  const w = world();
  const submittedAt = Date.parse("2026-12-30T12:00:00.000Z");
  const at = (offset: number) => ({ deliveredAt: new Date(submittedAt + offset).toISOString() });
  w.state.notices.push(
    { ...ready(7), ...at(-1) },
    { ...ready(8), ...at(-1) },
    { ...ready(9), ...at(1) },
    // Reported again just now: it was ready before, and still is.
    { ...ready(7), ...at(1) },
    // Not ready any more, which counts whenever it came.
    { ...ready(8, "pr-conflicts"), ...at(1) },
  );
  expect(urls(await w.ask("Merge them all", { submittedAt }))).toEqual([pull(7)]);
});

test("a request carries the On request period it was made in", async () => {
  const w = world();
  expect((await w.ask("Merge PR #7"))!.requests[0]).not.toHaveProperty("epoch");
  w.state.epoch = "second";
  expect((await w.ask("Merge PR #7"))!.requests).toMatchObject([{ epoch: "second" }]);
});

test("Off, Autonomous, a side agent and a turn that is not the user's ask GitHub nothing", async () => {
  const w = world();
  for (const mode of ["off", "autonomous"]) {
    w.state.mode = mode;
    expect(await w.ask("Merge PR #7")).toBeNull();
  }
  w.state.mode = "on-request";
  expect(await w.ask("Merge PR #7", { mayGrant: false })).toBeNull();
  expect(
    await w.ask("Merge PR #7", { runtimeId: coordinatorRuntimeId("coord", "side") }),
  ).toBeNull();
  expect(await w.ask("Look at PR #7")).toBeNull();
  expect(w.reads).toEqual([]);
});

const waiting = (number: number, headSha = sha) => ({
  url: pull(number),
  requestedAt: new Date().toISOString(),
  headSha,
  baseBranch: "main",
  waiting: true as const,
});

test("every later turn hears which requests wait and how to end one", async () => {
  const w = world();
  w.conversation.requestedMerges = [waiting(8)];
  const answer = await w.ask("Anything", { mayGrant: false });
  expect(answer!.requests).toEqual([]);
  expect(answer!.note).toContain("wait for tests: PR #8.");
  expect(answer!.note).toContain("cancel-merge");
});

test("a wake is promised only for a request whose pull request is followed here", async () => {
  const w = world();
  w.conversation.requestedMerges = [waiting(7), waiting(8)];
  const follow = (number: number, extra: Record<string, unknown> = {}) => ({
    kind: "pull-request",
    coordinatorId: "coord",
    conversationId: "main",
    pullRequest: { source: "create-pr", prUrl: pull(number, "Acme/Repo") },
    ...extra,
  });
  const note = async (...follows: Record<string, unknown>[]) => {
    w.state.follows = follows;
    return (await w.ask("Anything", { mayGrant: false }))!.note;
  };
  const some = await note(follow(7));
  expect(some).toContain("Nothing needs to be done now for PR #7: you are woken");
  expect(some).toContain("You are not woken for PR #8: call github_write kind merge again");
  expect(await note(follow(7), follow(8))).not.toContain("not woken");
  // None of these wakes this conversation for #8.
  for (const other of [
    follow(8, { terminalNotifiedAt: "2026-12-30T10:00:00.000Z" }),
    follow(8, { coordinatorId: "another" }),
    follow(8, { conversationId: "side" }),
    follow(8, { pullRequest: { source: "create-pr" } }),
    follow(8, { kind: "environment" }),
  ])
    expect(await note(follow(7), other)).toContain("not woken for PR #8");
});

test("a new turn keeps what waits, ends the rest and never extends a wait by itself", () => {
  const before = waiting(8);
  expect(admittedMergeRequests([before], [], "later")).toEqual([before]);
  expect(admittedMergeRequests([], [], "later")).toBeUndefined();
  const asked = (headSha: string) => ({ url: pull(8), headSha, baseBranch: "main" });
  // Asked again: from now, and still waiting when it is the same change.
  expect(admittedMergeRequests([before], [asked(sha)], "later")).toEqual([
    { ...before, requestedAt: "later" },
  ]);
  expect(admittedMergeRequests([before], [asked(other)], "later")).toEqual([
    { ...asked(other), requestedAt: "later" },
  ]);
});

test("a message sent before its turn counts from then, and never replaces a later request", () => {
  const before = { ...waiting(8), requestedAt: "2026-12-30T10:00:00.000Z" };
  const asked = (number: number) => ({ url: pull(number), headSha: other, baseBranch: "main" });
  const startedAt = "2026-12-30T12:00:00.000Z";
  const admit = (number: number, askedAt: string) =>
    admittedMergeRequests([before], [asked(number)], startedAt, askedAt);
  const own = (number: number, requestedAt: string) => ({
    ...asked(number),
    requestedAt,
    turnStartedAt: startedAt,
  });
  expect(admit(8, "2026-12-30T11:00:00.000Z")).toEqual([own(8, "2026-12-30T11:00:00.000Z")]);
  expect(admit(8, "2026-12-30T09:00:00.000Z")).toEqual([before]);
  // No two messages share a time.
  expect(admit(7, before.requestedAt)).toEqual([before, own(7, "2026-12-30T10:00:00.001Z")]);
});

test("taking back some of a message's pull requests leaves the others, and says so", () => {
  const request = (number: number) => ({ url: pull(number), headSha: sha, baseBranch: "main" });
  const answer = { requests: [request(7), request(8)], note: "Both.", refused: [] };
  expect(withoutWithdrawn(answer, [pull(9)])).toBe(answer);
  const left = withoutWithdrawn(answer, [pull(7).toUpperCase()]);
  expect(left.requests).toEqual([request(8)]);
  expect(left.note).toContain("asked to merge PR #8,");
  expect(left.note).toContain("took back the request for PR #7");
  expect(left.refused).toEqual([{ url: pull(7), reason: "The user took this request back." }]);
  const none = withoutWithdrawn(answer, [pull(7), pull(8)]);
  expect(none.requests).toEqual([]);
  expect(none.note).toContain("merge nothing");
});

const rules = (now: number, more: Partial<MergeRequestRules> = {}): MergeRequestRules => ({
  now,
  epoch: undefined,
  turnRuns: () => true,
  ...more,
});

test("a request counts in its own user turn, or for 24 hours while it waits", () => {
  const now = Date.parse("2026-12-30T12:00:00.000Z");
  const requestedAt = new Date(now).toISOString();
  const request = { url: pull(7), requestedAt, headSha: sha, baseBranch: "main" };
  const turn = {
    lastTurnOrigin: "user" as const,
    lastTurnStartedAt: requestedAt,
    requestedMerges: [request],
  };
  expect(standingMergeRequest(turn, pull(7).toUpperCase(), rules(now))).toEqual(request);
  expect(
    standingMergeRequest({ ...turn, lastTurnOrigin: "mail" }, pull(7), rules(now)),
  ).toBeUndefined();
  // Its turn is over, or this process never ran it.
  expect(
    standingMergeRequest(turn, pull(7), rules(now, { turnRuns: () => false })),
  ).toBeUndefined();
  // An older backend starts turns without clearing a field it does not know.
  expect(
    standingMergeRequest(
      { ...turn, lastTurnStartedAt: "2026-12-30T13:00:00.000Z" },
      pull(7),
      rules(now),
    ),
  ).toBeUndefined();
  const waits = {
    lastTurnOrigin: "mail" as const,
    requestedMerges: [{ ...request, waiting: true as const }],
  };
  expect(standingMergeRequests(waits, rules(now + MERGE_REQUEST_MAX_AGE_MS - 1))).toHaveLength(1);
  expect(standingMergeRequests(waits, rules(now + MERGE_REQUEST_MAX_AGE_MS))).toEqual([]);
  expect(standingMergeRequests(waits, rules(now - 24 * 60 * 60_000))).toEqual([]);
  // It does not need its turn, but the On request period it was made in.
  expect(standingMergeRequests(waits, rules(now, { turnRuns: () => false }))).toHaveLength(1);
  expect(standingMergeRequests(waits, rules(now, { epoch: "second" }))).toEqual([]);
});

test("a turn's requests end with that turn, and a withdrawn send gives back the one before", () => {
  const activity = new MergeRequestActivity();
  activity.beginTurn(runtimeId, "first", "1");
  activity.beginTurn(runtimeId, "second", "2");
  expect([activity.runs(runtimeId, "1"), activity.runs(runtimeId, "2")]).toEqual([true, true]);
  activity.endTurns(runtimeId, ["second"]);
  expect([activity.runs(runtimeId, "1"), activity.runs(runtimeId, "2")]).toEqual([true, false]);
  activity.endTurns(runtimeId, ["unrelated"]);
  expect(activity.runs(runtimeId, "1")).toBe(true);
  expect(activity.runs(coordinatorRuntimeId("coord", "side"), "1")).toBe(false);
  activity.endTurns(runtimeId, ["first"]);
  expect(activity.runs(runtimeId, "1")).toBe(false);
});

test("malformed and older records hold no request", () => {
  const turn = { lastTurnOrigin: "user" as const, lastTurnStartedAt: "t" };
  for (const requestedMerges of [undefined, "x", {}, [null, 1, { url: pull(7) }]])
    expect(standingMergeRequests({ ...turn, requestedMerges } as never, rules(0))).toEqual([]);
  expect(standingMergeRequests({ ...turn, requestedMergeUrl: pull(7) } as never, rules(0))).toEqual(
    [],
  );
});

test("a steer keeps its turn known until that ends, or takes it back when it never arrived", () => {
  const activity = new MergeRequestActivity();
  activity.beginTurn(runtimeId, "prompt", "t1");
  const leave = activity.joinTurn(runtimeId, "t1", ["steer", "prompt"]);
  leave();
  activity.endTurns(runtimeId, ["steer"]);
  expect(activity.runs(runtimeId, "t1")).toBe(true);
  activity.joinTurn(runtimeId, "t1", ["steer", "prompt"]);
  activity.endTurns(runtimeId, ["steer"]);
  expect(activity.runs(runtimeId, "t1")).toBe(false);
  // A turn that began before a restart is known from the steer on.
  const forget = activity.joinTurn(runtimeId, "t0", ["steer", "prompt"]);
  expect(activity.runs(runtimeId, "t0")).toBe(true);
  forget();
  expect(activity.runs(runtimeId, "t0")).toBe(false);
});

test("the newest reason about a pull request is the one that is given", () => {
  const activity = new MergeRequestActivity();
  activity.noteRefused(runtimeId, { reason: "No turn runs." });
  activity.beginTurn(runtimeId, "prompt", "t1", [{ url: pull(7), reason: "It was not open." }]);
  activity.noteRefused(runtimeId, { url: pull(7), reason: "It changed." }, { reason: "A file." });
  expect(activity.refusal(runtimeId, "t1", pull(7))).toBe("It changed.");
  expect(activity.refusal(runtimeId, "t1", pull(8))).toBe("A file.");
  expect(activity.refusal(runtimeId, "t2", pull(7))).toBeUndefined();
  for (let count = 0; count < 200; count += 1)
    activity.noteRefused(runtimeId, { url: pull(9), reason: String(count) });
  expect(activity.refusal(runtimeId, "t1", pull(9))).toBe("199");
  expect(activity.refusal(runtimeId, "t1", pull(7))).toBeUndefined();
});
