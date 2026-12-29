import { isTransferFailureKind, TransferError } from "./errors.js";
import type { DestinationProgress } from "./destination-end.js";
import type { EndRole } from "./journal.js";
import type { IssuedPass } from "./passes.js";
import type { RouteTarget } from "./remote-ends.js";
import type { SourcePage } from "./source-end.js";
import type { PendingFile } from "./ends.js";
import {
  NAMED_RESULTS,
  type EndFile,
  type EndResult,
  type EndStatus,
  type Omissions,
  type OpenedEnd,
  type OpenEndInput,
  type PeerEnd,
  type TransferEnds,
} from "./transfer-ends.js";

/**
 * The ends of one machine as the command node uses them: its own directly,
 * another machine's over its commands. Control only; file data never passes
 * through here.
 */
export interface EndsApi {
  /** `page` asks for the first page of a source's list in the same answer. */
  open(input: OpenEndInput, page: boolean): Promise<OpenedEnd & { page?: ListPage }>;
  page(transferId: string, after: number): Promise<ListPage>;
  /**
   * Adds a page of the source's list `listing`. `last` seals the list: the
   * destination then checks it and its free space, and answers with the first
   * files it needs.
   */
  add(
    transferId: string,
    listing: string | undefined,
    files: readonly EndFile[],
    last: boolean,
  ): Promise<{ progress?: EndStatus["progress"]; pending?: PendingFile[] }>;
  pass(transferId: string, role: EndRole, peerKey: string): Promise<IssuedPass>;
  probe(
    transferId: string,
    target: Omit<RouteTarget, "url" | "transferId">,
    urls: readonly string[],
  ): Promise<ProbeAnswer>;
  run(
    transferId: string,
    role: EndRole | "relay",
    ends: { source: PeerEnd | null; destination: PeerEnd | null },
    waitMs: number,
  ): Promise<EndStatus>;
  status(transferId: string, role: EndRole | "relay", waitMs: number): Promise<EndStatus>;
  close(transferId: string, role: EndRole, parked: boolean): Promise<FinishedEnd>;
}

/** The last page says what the list left out. */
export interface ListPage extends SourcePage {
  omissions?: Omissions;
}

export type ProbeAnswer =
  { url: string } | { failure: { kind: string; code: string; message: string } };

export interface FinishedEnd {
  progress?: DestinationProgress;
  /** The first files, for a receipt. */
  results?: EndResult[];
  omissions?: Omissions;
}

const FIRST_PAGE_MS = 1_000;

export function localEndsApi(ends: TransferEnds): EndsApi {
  const pageOf = async (transferId: string, after: number, waitMs?: number): Promise<ListPage> => {
    const page = await ends.files(transferId, after, waitMs);
    return page.done ? { ...page, omissions: ends.omissions(transferId) } : page;
  };
  return {
    async open(input, page) {
      const opened = await ends.open(input);
      if (!page || input.role !== "source") return opened;
      return { ...opened, page: await pageOf(input.transferId, -1, FIRST_PAGE_MS) };
    },
    page: (transferId, after) => pageOf(transferId, after),
    async add(transferId, listing, files, last) {
      await ends.addFiles(transferId, listing, files);
      if (!last) return {};
      await ends.seal(transferId);
      return {
        progress: (await ends.status(transferId, "destination")).progress,
        pending: await ends.pending(transferId),
      };
    },
    pass: async (transferId, role, peerKey) => ends.issuePass(transferId, role, peerKey),
    async probe(transferId, target, urls) {
      const answer = await ends.probe(transferId, target, urls);
      if ("url" in answer) return answer;
      const { kind, code, message } = answer.failure;
      return { failure: { kind, code, message } };
    },
    async run(transferId, role, to, waitMs) {
      await ends.run(transferId, to);
      return ends.status(transferId, role, waitMs);
    },
    status: (transferId, role, waitMs) => ends.status(transferId, role, waitMs),
    async close(transferId, role, parked) {
      const finished: FinishedEnd =
        role === "source"
          ? { omissions: ends.omissions(transferId) }
          : {
              progress: (await ends.status(transferId, role)).progress,
              ...(parked ? {} : { results: ends.results(transferId, -1, NAMED_RESULTS) }),
            };
      await ends.close(transferId, role, parked);
      return finished;
    },
  };
}

/** A failure as an answer of a command, whose own errors lose their code on the way. */
export function failureAnswer(error: TransferError) {
  return { failure: { kind: error.kind, code: error.code, message: error.message } };
}

/** Throws the failure an answer carries. */
export function unwrapAnswer<T extends object>(
  answer: T & { failure?: { kind?: unknown; code?: unknown; message?: unknown } },
): T {
  const { failure } = answer;
  if (!failure) return answer;
  throw new TransferError(
    isTransferFailureKind(failure.kind) ? failure.kind : "fatal",
    typeof failure.code === "string" ? failure.code : "failed",
    typeof failure.message === "string" ? failure.message : "The transfer failed.",
  );
}
