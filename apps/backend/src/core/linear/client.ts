import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

import type { LinearCommentOutcome } from "../storage/index.js";

const log = createLogger("linear");
type LinearGraphQLError = {
  extensions?: { code?: string };
  message?: string;
};

type LinearGraphQLResponse<T> = {
  data?: T;
  errors?: LinearGraphQLError[];
};

export type LinearViewer = {
  id: string;
  name: string;
  email?: string;
};

export type LinearConnectionStatus = {
  connected: boolean;
  hasToken: boolean;
  viewer?: LinearViewer;
  error?: string;
  keyFingerprint?: string;
  connectedAt?: string;
};

/** A label on an issue, with Linear's colour (`#rrggbb`) for the board's chips. */
export type LinearIssueLabel = {
  id?: string;
  name: string;
  color?: string;
};

/** Labels a list or detail read asks Linear for per issue. */
const ISSUE_LABEL_LIMIT = 25;

export type LinearIssueListItem = {
  id: string;
  identifier: string;
  title: string;
  status: string;
  stateId?: string;
  teamId?: string;
  projectId?: string;
  statusType?: string;
  statusPosition?: number;
  sortOrder?: number;
  priority?: number;
  prioritySortOrder?: number;
  updatedAt: string;
  createdAt?: string;
  url?: string;
  teamKey?: string;
  teamName?: string;
  assigneeName?: string;
  /** The assignee's Linear avatar image (`https:` only); absent when they have none. */
  assigneeAvatarUrl?: string;
  /** Linear's colour (`#rrggbb`) for an assignee with no avatar image, behind their initials. */
  assigneeAvatarColor?: string;
  priorityLabel?: string;
  /** The issue's labels with their colours, in Linear's order; absent from an older backend. */
  issueLabels?: LinearIssueLabel[];
};

export type LinearIssueComment = {
  id: string;
  body: string;
  createdAt: string;
  updatedAt?: string;
  authorName?: string;
};

export type LinearIssueDetail = LinearIssueListItem & {
  description: string;
  creatorName?: string;
  projectName?: string;
  cycleName?: string;
  labels: string[];
  comments: LinearIssueComment[];
};

export type LinearCompletionCommentResult = {
  status: "posted" | "already-posted";
  commentId: string;
  postedAt?: string;
};

type LinearIssuesResponse = {
  issues?: {
    nodes?: unknown[];
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
  };
};

type LinearCommentsResponse = {
  issue?: {
    comments?: {
      nodes?: unknown[];
      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
    };
  } | null;
};

type LinearCommentCreateResponse = {
  commentCreate?: {
    success?: boolean;
    comment?: unknown;
  };
};

const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function nextPageCursor(
  pageInfo: { hasNextPage?: boolean; endCursor?: string | null } | undefined,
  seenCursors: Set<string>,
  resourceName: string,
): string | null {
  if (!pageInfo?.hasNextPage) return null;
  const cursor = pageInfo.endCursor;
  if (!cursor) throw new Error(`Linear ${resourceName} pagination did not return a cursor`);
  if (seenCursors.has(cursor)) throw new Error(`Linear ${resourceName} pagination cursor repeated`);
  seenCursors.add(cursor);
  return cursor;
}

export function sanitizeLinearError(error: unknown, secret?: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  let sanitized = raw
    .replace(/lin_api_[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");

  const trimmedSecret = secret?.trim();
  if (trimmedSecret) {
    sanitized = sanitized.split(trimmedSecret).join("[redacted]");
  }

  return sanitized || "Linear request failed";
}

// A provider refusal is safe to retry. Network loss after dispatch is not.
export class LinearRateLimit extends Error {
  constructor(readonly until: number) {
    super("Linear rate limit reached");
  }
}
/**
 * The longest cooldown one `Retry-After` can impose. The cooldown is shared by
 * every Linear move on this backend and survives restarts, so an extreme or
 * malformed header must not block moves indefinitely.
 */
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
function rateLimit(response: Response) {
  const now = Date.now();
  const value = response.headers.get("retry-after");
  const until = value
    ? Number.isFinite(Number(value))
      ? now + Number(value) * 1000
      : Date.parse(value)
    : NaN;
  return new LinearRateLimit(
    Number.isFinite(until)
      ? Math.min(now + MAX_RETRY_AFTER_MS, Math.max(now + 1000, until))
      : now + 60000,
  );
}
export async function linearGraphql<T>(
  apiKey: string,
  query: string,
  variables: Record<string, unknown> = {},
  signal?: AbortSignal,
  headers: Readonly<Record<string, string>> = {},
): Promise<T> {
  const token = apiKey.trim();
  if (!token) throw new Error("Linear API key is not configured");

  let response: Response;
  try {
    response = await fetch(LINEAR_GRAPHQL_URL, {
      method: "POST",
      signal,
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Authorization: token,
      },
      body: JSON.stringify({ query, variables }),
    });
  } catch (error) {
    throw new Error(sanitizeLinearError(error, token));
  }

  if (response.status === 429) {
    void response.body?.cancel().catch(() => undefined);
    throw rateLimit(response);
  }
  let payload: LinearGraphQLResponse<T>;
  try {
    payload = (await response.json()) as LinearGraphQLResponse<T>;
  } catch {
    throw new Error(`Linear returned HTTP ${response.status}`);
  }

  if (payload.errors?.some((error) => error.extensions?.code === "RATELIMITED"))
    throw rateLimit(response);
  if (!response.ok) {
    const message = payload.errors
      ?.map((item) => item.message)
      .filter(Boolean)
      .join("; ");
    throw new Error(message || `Linear returned HTTP ${response.status}`);
  }

  if (payload.errors?.length) {
    throw new Error(payload.errors.map((item) => item.message || "GraphQL error").join("; "));
  }

  if (!payload.data) throw new Error("Linear returned an empty response");
  return payload.data;
}

function readViewer(value: unknown): LinearViewer | undefined {
  if (!isRecord(value)) return undefined;
  const id = asString(value.id);
  const name = asString(value.name);
  if (!id || !name) return undefined;
  return { id, name, email: optionalString(value.email) };
}

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** A Linear colour when it is a hex value, so the renderer never gets an arbitrary style. */
function hexColor(value: unknown): string | undefined {
  const color = optionalString(value);
  return color && HEX_COLOR.test(color) ? color : undefined;
}

/**
 * A user's avatar image URL when it is a well-formed `https:` URL. Linear accepts
 * HTTP or HTTPS avatars; a plain `http:` one would load insecurely, so the card
 * shows the user's initials instead.
 */
function linearAvatarUrl(value: unknown): string | undefined {
  const raw = optionalString(value);
  if (!raw || raw.length > 2048) return undefined;
  try {
    return new URL(raw).protocol === "https:" ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** An issue's `labels { nodes { id name color } }`, or undefined when the read did not ask. */
export function issueLabelsFromNode(value: unknown): LinearIssueLabel[] | undefined {
  if (!isRecord(value) || !isRecord(value.labels)) return undefined;
  const nodes = Array.isArray(value.labels.nodes) ? value.labels.nodes : [];
  return nodes.flatMap((node) => {
    if (!isRecord(node)) return [];
    const name = optionalString(node.name);
    if (!name) return [];
    const id = optionalString(node.id);
    const color = hexColor(node.color);
    return [
      {
        ...(id ? { id } : {}),
        name,
        ...(color ? { color } : {}),
      },
    ];
  });
}

export function issueFromNode(value: unknown): LinearIssueListItem | null {
  if (!isRecord(value)) return null;

  const state = isRecord(value.state) ? value.state : {};
  const team = isRecord(value.team) ? value.team : {};
  const assignee = isRecord(value.assignee) ? value.assignee : {};

  const id = asString(value.id);
  const identifier = asString(value.identifier);
  const title = asString(value.title);
  const updatedAt = asString(value.updatedAt);
  if (!id || !identifier || !title || !updatedAt) return null;
  const issueLabels = issueLabelsFromNode(value);
  const assigneeName = optionalString(assignee.name);
  const assigneeAvatarUrl = assigneeName ? linearAvatarUrl(assignee.avatarUrl) : undefined;
  const assigneeAvatarColor = assigneeName ? hexColor(assignee.avatarBackgroundColor) : undefined;

  return {
    id,
    identifier,
    title,
    ...(optionalString(state.id) ? { stateId: optionalString(state.id) } : {}),
    status: asString(state.name, "No status"),
    statusType: optionalString(state.type),
    statusPosition: optionalNumber(state.position),
    sortOrder: optionalNumber(value.sortOrder),
    priority: optionalNumber(value.priority),
    prioritySortOrder: optionalNumber(value.prioritySortOrder),
    updatedAt,
    createdAt: optionalString(value.createdAt),
    url: optionalString(value.url),
    teamKey: optionalString(team.key),
    teamName: optionalString(team.name),
    assigneeName,
    ...(assigneeAvatarUrl ? { assigneeAvatarUrl } : {}),
    ...(assigneeAvatarColor ? { assigneeAvatarColor } : {}),
    priorityLabel: optionalString(value.priorityLabel),
    ...(issueLabels ? { issueLabels } : {}),
  };
}

export function detailFromNode(value: unknown): LinearIssueDetail | null {
  const listItem = issueFromNode(value);
  if (!listItem || !isRecord(value)) return null;

  const creator = isRecord(value.creator) ? value.creator : {};
  const project = isRecord(value.project) ? value.project : {};
  const cycle = isRecord(value.cycle) ? value.cycle : {};
  const labelsConnection = isRecord(value.labels) ? value.labels : {};
  const labelNodes = Array.isArray(labelsConnection.nodes) ? labelsConnection.nodes : [];
  const labels = labelNodes
    .map((node) => (isRecord(node) ? optionalString(node.name) : undefined))
    .filter((label): label is string => !!label);

  return {
    ...listItem,
    description: asString(value.description),
    creatorName: optionalString(creator.name),
    projectName: optionalString(project.name),
    cycleName: optionalString(cycle.name),
    labels,
    comments: [],
  };
}

function commentFromNode(value: unknown): LinearIssueComment | null {
  if (!isRecord(value)) return null;

  const user = isRecord(value.user) ? value.user : {};
  const id = asString(value.id);
  const body = asString(value.body);
  const createdAt = asString(value.createdAt);
  if (!id || !createdAt) return null;

  return {
    id,
    body,
    createdAt,
    updatedAt: optionalString(value.updatedAt),
    authorName: optionalString(user.name),
  };
}

function compareLinearCommentPosition(a: LinearIssueComment, b: LinearIssueComment): number {
  const createdAtDelta = a.createdAt.localeCompare(b.createdAt);
  if (createdAtDelta !== 0) return createdAtDelta;
  return a.id.localeCompare(b.id);
}

export function compareLinearIssuePosition(a: LinearIssueListItem, b: LinearIssueListItem): number {
  if (a.sortOrder !== undefined && b.sortOrder !== undefined && a.sortOrder !== b.sortOrder) {
    return a.sortOrder - b.sortOrder;
  }
  if (a.sortOrder !== undefined && b.sortOrder === undefined) return -1;
  if (a.sortOrder === undefined && b.sortOrder !== undefined) return 1;
  const updatedAtDelta = b.updatedAt.localeCompare(a.updatedAt);
  if (updatedAtDelta !== 0) return updatedAtDelta;
  return a.identifier.localeCompare(b.identifier);
}

export async function verifyLinearConnection(apiKey: string): Promise<LinearViewer> {
  const data = await linearGraphql<{ viewer: unknown }>(
    apiKey,
    `query OrkestratorLinearViewer {
      viewer {
        id
        name
        email
      }
    }`,
  );
  const viewer = readViewer(data.viewer);
  if (!viewer) throw new Error("Linear viewer response was incomplete");
  return viewer;
}

/** One Linear board: a team, optionally narrowed to one Linear project in it. */
export type LinearBoardFilter = { teamId: string; linearProjectId?: string };

/** Linear's `IssueFilter` for a board, or `undefined` for every issue the key can see. */
export function linearBoardIssueFilter(
  board?: LinearBoardFilter,
): Record<string, unknown> | undefined {
  if (!board) return undefined;
  return {
    team: { id: { eq: board.teamId } },
    ...(board.linearProjectId ? { project: { id: { eq: board.linearProjectId } } } : {}),
  };
}

export async function listLinearIssues(
  apiKey: string,
  board?: LinearBoardFilter,
  signal?: AbortSignal,
): Promise<LinearIssueListItem[]> {
  const filter = linearBoardIssueFilter(board);
  const issues: LinearIssueListItem[] = [];
  let cursor: string | null = null;
  const seenCursors = new Set<string>();

  while (true) {
    const data: LinearIssuesResponse = await linearGraphql<LinearIssuesResponse>(
      apiKey,
      `query OrkestratorLinearIssues($after: String, $filter: IssueFilter) {
        issues(first: 100, after: $after, filter: $filter, sort: [{ manual: { order: Ascending } }]) {
          nodes {
            id
            identifier
            title
            sortOrder
            priority
            prioritySortOrder
            updatedAt
            createdAt
            url
            priorityLabel
            state { id name type position }
            team { key name }
            assignee { name avatarUrl avatarBackgroundColor }
            labels(first: ${ISSUE_LABEL_LIMIT}) {
              nodes { id name color }
              pageInfo { hasNextPage endCursor }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }`,
      { after: cursor, ...(filter ? { filter } : {}) },
      signal,
    );

    const nodes = Array.isArray(data.issues?.nodes) ? data.issues.nodes : [];
    for (const node of nodes) {
      const issue = issueFromNode(await completeLinearIssueLabels(apiKey, node, signal));
      if (issue) issues.push(issue);
    }

    const nextCursor = nextPageCursor(data.issues?.pageInfo, seenCursors, "issues");
    if (!nextCursor) break;
    cursor = nextCursor;
  }

  return issues.sort(compareLinearIssuePosition);
}

/** Complete a nested label connection before exposing counts or checking membership. */
export async function completeLinearIssueLabels(
  apiKey: string,
  node: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!isRecord(node) || !isRecord(node.labels)) return node;
  type Connection = {
    nodes?: unknown[];
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
  };
  let connection = node.labels as Connection;
  const nodes = [...(connection.nodes ?? [])];
  const seen = new Set<string>();
  while (true) {
    const after = nextPageCursor(connection.pageInfo, seen, "issue labels");
    if (!after) break;
    const page = await linearGraphql<{ issue?: { labels?: Connection } }>(
      apiKey,
      `query OrkestratorLinearIssueLabelPage($id: String!, $after: String!) {
        issue(id: $id) { labels(first: 100, after: $after) {
          nodes { id name color }
          pageInfo { hasNextPage endCursor }
        } }
      }`,
      { id: asString(node.id), after },
      signal,
    );
    if (!page.issue?.labels) throw new Error("Linear issue label page was incomplete");
    connection = page.issue.labels;
    nodes.push(...(connection.nodes ?? []));
  }
  return { ...node, labels: { nodes } };
}

export async function getLinearIssue(apiKey: string, issueId: string): Promise<LinearIssueDetail> {
  const data = await linearGraphql<{ issue: unknown }>(
    apiKey,
    `query OrkestratorLinearIssue($id: String!) {
      issue(id: $id) {
        id
        identifier
        title
        description
        sortOrder
        priority
        prioritySortOrder
        updatedAt
        createdAt
        url
        priorityLabel
        state { name type position }
        team { key name }
        assignee { name avatarUrl avatarBackgroundColor }
        creator { name }
        project { name }
        cycle { name }
        labels(first: ${ISSUE_LABEL_LIMIT}) {
          nodes { id name color }
          pageInfo { hasNextPage endCursor }
        }
      }
    }`,
    { id: issueId },
  );

  const issue = detailFromNode(await completeLinearIssueLabels(apiKey, data.issue));
  if (!issue) throw new Error(`Linear issue not found: ${issueId}`);

  // Comments are a secondary concern: a failure fetching them must not block the
  // core issue detail (description, metadata, build actions) from rendering.
  let comments: LinearIssueComment[] = [];
  try {
    comments = await listLinearIssueComments(apiKey, issueId);
  } catch (error) {
    log.warn("comments.load-failed", {
      issueId,
      error: formatLogError(
        { name: "LinearError", message: sanitizeLinearError(error, apiKey) },
        { stack: false },
      ),
    });
  }

  return { ...issue, comments };
}

export async function listLinearIssueComments(
  apiKey: string,
  issueId: string,
): Promise<LinearIssueComment[]> {
  const comments: LinearIssueComment[] = [];
  let cursor: string | null = null;
  const seenCursors = new Set<string>();

  while (true) {
    const data: LinearCommentsResponse = await linearGraphql<LinearCommentsResponse>(
      apiKey,
      `query OrkestratorLinearIssueComments($id: String!, $after: String) {
        issue(id: $id) {
          comments(first: 100, after: $after) {
            nodes {
              id
              body
              createdAt
              updatedAt
              user { name }
            }
            pageInfo {
              hasNextPage
              endCursor
            }
          }
        }
      }`,
      { id: issueId, after: cursor },
    );

    const nodes = Array.isArray(data.issue?.comments?.nodes) ? data.issue.comments.nodes : [];
    for (const node of nodes) {
      const comment = commentFromNode(node);
      if (comment) comments.push(comment);
    }

    const nextCursor = nextPageCursor(data.issue?.comments?.pageInfo, seenCursors, "comments");
    if (!nextCursor) break;
    cursor = nextCursor;
  }

  return comments.sort(compareLinearCommentPosition);
}

async function findExistingCompletionComment(
  apiKey: string,
  issueId: string,
  marker: string,
  legacySuccessMarker: string | undefined,
  signal?: AbortSignal,
): Promise<{ id: string; createdAt?: string } | null> {
  let cursor: string | null = null;
  const seenCursors = new Set<string>();

  while (true) {
    const data: LinearCommentsResponse = await linearGraphql<LinearCommentsResponse>(
      apiKey,
      `query OrkestratorLinearCompletionComments($id: String!, $after: String) {
        issue(id: $id) {
          comments(first: 100, after: $after) {
            nodes {
              id
              body
              createdAt
            }
            pageInfo {
              hasNextPage
              endCursor
            }
          }
        }
      }`,
      { id: issueId, after: cursor },
      signal,
    );

    const nodes = Array.isArray(data.issue?.comments?.nodes) ? data.issue.comments.nodes : [];
    for (const node of nodes) {
      if (!isRecord(node)) continue;
      const body = asString(node.body).trim();
      if (
        body.endsWith(marker) ||
        (legacySuccessMarker &&
          body.endsWith(legacySuccessMarker) &&
          body.startsWith("✅ Orkestrator build completed"))
      ) {
        const id = asString(node.id);
        if (id) return { id, createdAt: optionalString(node.createdAt) };
      }
    }

    const nextCursor = nextPageCursor(data.issue?.comments?.pageInfo, seenCursors, "comments");
    if (!nextCursor) break;
    cursor = nextCursor;
  }

  return null;
}

export async function postLinearIssueComment(
  apiKey: string,
  params: {
    issueId: string;
    body: string;
  },
): Promise<LinearIssueComment> {
  const body = params.body.trim();
  if (!body) throw new Error("Linear comment body is required");

  const data = await linearGraphql<LinearCommentCreateResponse>(
    apiKey,
    `mutation OrkestratorLinearIssueComment($issueId: String!, $body: String!) {
      commentCreate(input: { issueId: $issueId, body: $body }) {
        success
        comment {
          id
          body
          createdAt
          updatedAt
          user { name }
        }
      }
    }`,
    { issueId: params.issueId, body },
  );

  const comment = commentFromNode(data.commentCreate?.comment);
  if (!data.commentCreate?.success || !comment) {
    throw new Error("Linear did not confirm comment creation");
  }

  return comment;
}

/**
 * The hidden marker that makes a run's comment findable, so it is posted once.
 * A completed run has its own: a build that failed, was retried and then
 * completed already left a failure comment under the plain marker.
 */
function linearCompletionMarker(pipelineId: string, outcome?: LinearCommentOutcome): string {
  return `<!-- orkestrator-linear-run:${pipelineId}${outcome === "complete" ? ":complete" : ""} -->`;
}

export async function postLinearCompletionComment(
  apiKey: string,
  params: {
    pipelineId: string;
    issueId: string;
    body: string;
    outcome?: LinearCommentOutcome;
  },
  signal?: AbortSignal,
  beforeMutation?: () => Promise<void>,
): Promise<LinearCompletionCommentResult> {
  const marker = linearCompletionMarker(params.pipelineId, params.outcome);
  const legacySuccessMarker =
    params.outcome === "complete" ? linearCompletionMarker(params.pipelineId) : undefined;
  const existing = await findExistingCompletionComment(
    apiKey,
    params.issueId,
    marker,
    legacySuccessMarker,
    signal,
  );
  if (existing) {
    return { status: "already-posted", commentId: existing.id, postedAt: existing.createdAt };
  }

  if (beforeMutation) await beforeMutation();
  signal?.throwIfAborted();
  const body = `${params.body.trim()}\n\n${marker}`;
  const data = await linearGraphql<{
    commentCreate?: {
      success?: boolean;
      comment?: { id?: string; createdAt?: string };
    };
  }>(
    apiKey,
    `mutation OrkestratorLinearCompletionComment($issueId: String!, $body: String!) {
      commentCreate(input: { issueId: $issueId, body: $body }) {
        success
        comment {
          id
          createdAt
        }
      }
    }`,
    { issueId: params.issueId, body },
    signal,
  );

  const commentId = data.commentCreate?.comment?.id;
  if (!data.commentCreate?.success || !commentId) {
    throw new Error("Linear did not confirm comment creation");
  }

  return {
    status: "posted",
    commentId,
    postedAt: data.commentCreate.comment?.createdAt,
  };
}
