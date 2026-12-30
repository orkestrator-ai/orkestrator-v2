/**
 * What a user's message asks the coordinator to merge under Authorized merge
 * "On request" (docs/architecture/coordinator.md, "GitHub"). The whole message
 * has to be the instruction. Orkestrator reads it here and decides which pull
 * requests it covers; the agent never does.
 */
import {
  coordinatorConversationIdFromRuntimeId,
  coordinatorMainConversation,
  coordinatorRuntimeId,
  type CoordinatorMergeRequest,
} from "@orkestrator/protocol/coordinator";
import { parseGitHubRepositoryRemote } from "@orkestrator/protocol/github-repository";
import {
  gitHubPullRequestUrl,
  parseGitHubPullRequestLink,
} from "@orkestrator/protocol/github-pull-requests";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { mergeRequestRules, sameMergeUrl, standingMergeRequests } from "../merge-requests.js";
import type { StorageService } from "../storage/index.js";

const log = createLogger("coordinator");

/** Pull requests one message can ask for. */
export const MAX_MERGE_REQUESTS = 20;
/** Room for that many links. */
const MAX_INSTRUCTION_LENGTH = 4_000;

/** Wordings that work, for a refusal. */
export const mergeWordings = (number: number): string =>
  `“Merge PR #${number}” for one, or “Merge PR #7, #8 and #9” or “Merge them all” for several`;

export async function projectPullUrl(
  storage: Pick<StorageService, "getProject">,
  projectId: string,
  number: number,
) {
  const project = await storage.getProject(projectId);
  const parsed = parseGitHubRepositoryRemote(project?.gitUrl ?? "");
  if (!parsed.ok || !Number.isSafeInteger(number) || number < 1) return undefined;
  return gitHubPullRequestUrl({
    owner: parsed.repository.owner,
    repo: parsed.repository.name,
    number,
  });
}

/**
 * Whether a turn's prompt may grant On request merge permission: only a fresh
 * turn the user typed. Mail, recovery, a replay of a parked dispatch, a retry
 * after a failure and a sign-in resend are never a new instruction, and a
 * prompt sent without user interaction (an API or automation caller) is not
 * the user's own. Attachments are content beside the instruction.
 */
export function turnMayRequestMerge(turn: {
  userInteraction: boolean;
  mailInject: boolean;
  recovery: boolean;
  pendingDispatch: boolean;
  signInResend: boolean;
  failureRetry: boolean;
  attachments: boolean;
}): boolean {
  return (
    turn.userInteraction &&
    !turn.mailInject &&
    !turn.recovery &&
    !turn.pendingDispatch &&
    !turn.signInResend &&
    !turn.failureRetry &&
    !turn.attachments
  );
}

export type MergeInstruction =
  /** `links` are the ones given as a link, which must be this project's. */
  | { kind: "named"; numbers: number[]; links: string[] }
  /** Every pull request reported ready; `count` when the message says how many. */
  | { kind: "all"; count?: number };

const COUNT_WORDS = [
  ..."two three four five six seven eight nine ten eleven twelve thirteen fourteen".split(" "),
  ..."fifteen sixteen seventeen eighteen nineteen twenty".split(" "),
];
const COUNT = `\\d{1,3}|${COUNT_WORDS.join("|")}`;
const LABEL = "(?:PRs?|pull requests?)";
const YES = /^(?:ok|okay|yes|yep|yeah|sure)\b[ ,.!:;–—-]*/i;
const POLITE_END = /[ ,]+(?:please|now|for me|thanks|thank you)$/i;
const VERB = /^(?:(?:can|could|would) you )?(?:please[ ,]+)?merge (?=\S)/i;
/** “Yes to all, merge please”: the verb comes last. */
const YES_TO_ALL = new RegExp(
  `^to all(?: (?:of (?:them|these|those)|(${COUNT})))?(?:,? (?:for |to |please )?merge(?: them)?(?: all)?)$`,
  "i",
);
const ALL = new RegExp(
  `^(?:them )?(all|both)(?: of)?(?: (?:the|them|these|those))?(?: (${COUNT}))?(?: of them)?` +
    `(?: ready)?(?: ${LABEL})?(?: (?:that|which) are ready)?(?: to merge)?$`,
  "i",
);
const ITEM = new RegExp(
  `(?:the )?(?:${LABEL} ?)?(?:#?(\\d{1,9})|(https://github\\.com/[\\w.-]+/[\\w.-]+/pull/(\\d{1,9}))/?)(?![\\w/#-])`,
  "iy",
);
const SEPARATOR = /(?: ?, ?(?:and |& ?)?| and | ?& ?| )/iy;

const countOf = (text: string): number =>
  /^\d/.test(text) ? Number(text) : COUNT_WORDS.indexOf(text.toLowerCase()) + 2;

function namedPulls(text: string): Extract<MergeInstruction, { kind: "named" }> | null {
  const numbers = new Set<number>();
  const links: string[] = [];
  for (let at = 0; ;) {
    ITEM.lastIndex = at;
    const item = ITEM.exec(text);
    if (!item) return null;
    numbers.add(Number(item[1] ?? item[3]));
    if (item[2]) links.push(item[2]);
    at = ITEM.lastIndex;
    if (at === text.length) return { kind: "named", numbers: [...numbers], links };
    SEPARATOR.lastIndex = at;
    if (!SEPARATOR.exec(text)) return null;
    at = SEPARATOR.lastIndex;
  }
}

/**
 * The merge instruction a message consists of, or null. Anything left over
 * makes it none: a condition, a negation, a quote, pasted text or another task.
 */
export function parseMergeInstruction(prompt: string): MergeInstruction | null {
  if (prompt.length > MAX_INSTRUCTION_LENGTH) return null;
  const whole = prompt.trim().replace(/\s+/g, " ");
  const question = whole.endsWith("?");
  let text = whole.replace(/ ?[.!?]$/, "");
  while (POLITE_END.test(text)) text = text.replace(POLITE_END, "");
  let yes = false;
  while (YES.test(text)) {
    text = text.replace(YES, "");
    yes = true;
  }
  const toAll = yes && !question ? YES_TO_ALL.exec(text) : null;
  if (toAll) return { kind: "all", ...(toAll[1] ? { count: countOf(toAll[1]) } : {}) };
  const verb = VERB.exec(text)?.[0];
  if (!verb) return null;
  const rest = text.slice(verb.length);
  const asked = question && !/^(?:can|could|would) /i.test(verb);
  const named = namedPulls(rest);
  // One pull request was always accepted with a question mark; several and all
  // need the words that make it a request.
  if (named) return asked && named.numbers.length > 1 ? null : named;
  const all = asked ? null : ALL.exec(rest);
  if (!all) return null;
  const count = all[2] ? countOf(all[2]) : all[1]!.toLowerCase() === "both" ? 2 : undefined;
  return { kind: "all", ...(count === undefined ? {} : { count }) };
}

/** GitHub's answer about one pull request; null when it gave none. */
export type ReadMergeTarget = (
  url: string,
) => Promise<{ state: "open" | "closed"; headSha: string; baseBranch: string } | null>;

export type MergeRequestStorage = Pick<
  StorageService,
  | "coordinators"
  | "deliveredWorkflowNotices"
  | "getProject"
  | "getRepositoryConfig"
  | "mergeRequestEpoch"
>;

/** What a turn's message grants, and what its context block says about merging. */
export interface TurnMergeRequest {
  requests: Omit<CoordinatorMergeRequest, "requestedAt">[];
  note: string;
}

/** The conversation a message was sent in, and when. */
interface AskingTurn {
  projectId: string;
  runtimeId: string;
  tabId: string;
  incarnationId: string;
  submittedAt: number;
}

const NOTICE_URL = /^- Pull request: (https:\/\/github\.com\/\S+)$/m;

/**
 * The pull requests whose newest notice in this conversation said that they are
 * ready, in the order they were reported. Only Orkestrator's own notices count
 * that the conversation was given: never an agent's mail or another machine's.
 * One given after the user sent the message adds nothing to it, because they
 * had not been told; it can only take a pull request away.
 */
async function reportedReady(
  storage: MergeRequestStorage,
  { runtimeId, tabId, incarnationId, submittedAt }: AskingTurn,
): Promise<string[]> {
  const ready = new Map<string, string>();
  for (const { state, body, deliveredAt } of await storage.deliveredWorkflowNotices(
    runtimeId,
    tabId,
    incarnationId,
    "pull-request",
  )) {
    const url = NOTICE_URL.exec(body)?.[1];
    if (!url) continue;
    const isReady =
      state === "pr-ready" ||
      (state === "resolve-finished" && body.includes("; ready to merge: yes"));
    if (isReady && Date.parse(deliveredAt) > submittedAt) continue;
    ready.delete(url.toLowerCase());
    if (isReady) ready.set(url.toLowerCase(), url);
  }
  return [...ready.values()];
}

const pullName = (url: string): string => {
  const ref = parseGitHubPullRequestLink(url);
  return ref ? `PR #${ref.number}` : url;
};
const pullNames = (urls: string[]): string => urls.map(pullName).join(", ");

const NOTHING = "Merge permission: this message permits no merge, so merge nothing.";

async function grantFor(
  deps: { storage: MergeRequestStorage; readTarget?: ReadMergeTarget },
  turn: AskingTurn,
  instruction: MergeInstruction,
): Promise<TurnMergeRequest> {
  const { storage, readTarget } = deps;
  const refuse = (why: string): TurnMergeRequest => ({
    requests: [],
    note: `${NOTHING} ${why} Tell the user.`,
  });
  // Any valid number says which repository a link has to name.
  const base = (await projectPullUrl(storage, turn.projectId, 1))?.slice(0, -1);
  if (!base) return refuse("This project has no GitHub repository.");
  let urls: string[];
  if (instruction.kind === "named") {
    urls = instruction.numbers.map((number) => `${base}${number}`);
    if (instruction.links.some((link) => !urls.some((url) => sameMergeUrl(link, url))))
      return refuse("It names a pull request of another repository.");
  } else {
    const prefix = base.toLowerCase();
    urls = (await reportedReady(storage, turn)).filter((url) =>
      url.toLowerCase().startsWith(prefix),
    );
  }
  const tooMany = `One message can ask for at most ${MAX_MERGE_REQUESTS} pull requests.`;
  if (instruction.kind === "named" && urls.length > MAX_MERGE_REQUESTS) return refuse(tooMany);
  const read = await Promise.all(
    urls.map(async (url) => ({
      url,
      target: readTarget
        ? await readTarget(url).catch((error: unknown) => {
            log.warn("pr.merge-request-unread", {
              error: formatLogError(error, { message: false }),
            });
            return null;
          })
        : null,
    })),
  );
  const requests = read.flatMap(({ url, target }) =>
    target?.state === "open" && /^[a-f0-9]{40}$/.test(target.headSha) && target.baseBranch
      ? [{ url, headSha: target.headSha, baseBranch: target.baseBranch }]
      : [],
  );
  const granted = requests.map((request) => request.url);
  const unread = read.filter((item) => !item.target).map((item) => item.url);
  const closed = read.filter((item) => item.target?.state === "closed").map((item) => item.url);
  const unreadNote = unread.length
    ? ` GitHub gave no usable answer about ${pullNames(unread)}, so that needs a new request.`
    : "";
  if (instruction.kind === "all") {
    const ready = granted.length
      ? `The open pull requests that were reported ready to merge here: ${pullNames(granted)}.`
      : "No open pull request was reported ready to merge in this conversation.";
    if (instruction.count !== undefined && instruction.count !== granted.length)
      return refuse(`It says ${instruction.count}, which does not match. ${ready}${unreadNote}`);
    // One that could not be read may be open, so the number cannot be checked.
    if (instruction.count !== undefined && unread.length > 0)
      return refuse(
        `It says ${instruction.count}, which cannot be checked, because GitHub gave no usable answer about ${pullNames(unread)}. ${ready}`,
      );
    if (granted.length === 0)
      return refuse(`${ready}${unreadNote} The user can name them, such as “Merge PR #7 and #8”.`);
    if (granted.length > MAX_MERGE_REQUESTS) return refuse(`${tooMany} ${ready}`);
  }
  const closedNote =
    closed.length && instruction.kind === "named" ? ` Not open: ${pullNames(closed)}.` : "";
  if (granted.length === 0) return refuse(`${closedNote}${unreadNote}`.trim());
  return {
    requests,
    note:
      `Merge permission: the user asked to merge ${pullNames(granted)}, each at its current commit, and nothing else.${closedNote}${unreadNote} ` +
      "Call github_write kind merge once for each, in that order. Go on with the next when one is refused or waits. Report one result for each.",
  };
}

/**
 * Reads what a coordinator's turn may merge, before the turn is admitted. Only
 * a message that `mayGrant` can grant anything; every turn hears which earlier
 * requests still wait. Null when there is nothing to say. GitHub is asked only
 * about a message that is a merge instruction.
 */
export async function turnMergeRequest(
  deps: { storage: MergeRequestStorage; readTarget?: ReadMergeTarget; now: number },
  turn: {
    projectId: string;
    runtimeId: string;
    prompt: string;
    mayGrant: boolean;
    /** When the user sent it (ms). */
    submittedAt: number;
  },
): Promise<TurnMergeRequest | null> {
  const { storage, now } = deps;
  // Before anything else is read: when the setting changes from here on, the
  // requests carry a period that is over, and never count.
  const epoch = await storage.mergeRequestEpoch(turn.projectId);
  if ((await storage.getRepositoryConfig(turn.projectId)).authorizedMerge !== "on-request")
    return null;
  const workspace = await storage.coordinators.getCoordinatorWorkspace(turn.projectId);
  const main = workspace ? coordinatorMainConversation(workspace) : undefined;
  if (
    !workspace ||
    main?.id !== coordinatorConversationIdFromRuntimeId(turn.runtimeId) ||
    coordinatorRuntimeId(workspace.id, main.id) !== turn.runtimeId
  )
    return null;
  const rules = await mergeRequestRules(
    storage,
    { projectId: turn.projectId, coordinatorId: workspace.id, conversationId: main.id },
    now,
  );
  const waiting = standingMergeRequests(main, rules).filter((request) => request.waiting);
  const instruction = turn.mayGrant ? parseMergeInstruction(turn.prompt) : null;
  const granted = instruction
    ? await grantFor(
        deps,
        { ...turn, tabId: main.tabId, incarnationId: main.mailboxIncarnationId },
        instruction,
      )
    : null;
  if (!granted && waiting.length === 0) return null;
  const waitingNote = waiting.length
    ? `Merge requests that wait for tests: ${pullNames(waiting.map((request) => request.url))}. You are woken when each can merge; do not ask the user again. If the user no longer wants one, call github_write kind cancel-merge with its number.`
    : "";
  return {
    requests: (granted?.requests ?? []).map((request) => ({
      ...request,
      ...(epoch === undefined ? {} : { epoch }),
    })),
    note: [granted?.note, waitingNote].filter(Boolean).join("\n"),
  };
}

/**
 * The requests an admitted turn leaves on the conversation: what the user just
 * asked for, and earlier ones that still wait. Everything else ends here.
 */
export function admittedMergeRequests(
  waiting: CoordinatorMergeRequest[],
  requests: TurnMergeRequest["requests"],
  startedAt: string,
): CoordinatorMergeRequest[] | undefined {
  const asked = requests.map((request): CoordinatorMergeRequest => {
    const before = waiting.find((item) => sameMergeUrl(item.url, request.url));
    const same = before?.headSha === request.headSha && before.baseBranch === request.baseBranch;
    return { ...request, requestedAt: startedAt, ...(same ? { waiting: true } : {}) };
  });
  const kept = waiting.filter(
    (item) => item.waiting && !asked.some((request) => sameMergeUrl(item.url, request.url)),
  );
  const next = [...kept, ...asked];
  return next.length > 0 ? next : undefined;
}
