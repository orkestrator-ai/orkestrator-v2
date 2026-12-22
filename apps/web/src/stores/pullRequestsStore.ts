import * as githubPullRequests from "@/lib/backend/github-pull-requests";
import { backendApiForScope } from "@/lib/backend/client";
import {
  createGithubPullRequestsApi,
  type GitHubPullRequestConditionalRead,
  type GitHubPullRequestStateAction,
} from "@/lib/backend/github-pull-requests";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { appCommandScope } from "@/lib/node-scope-slots";
import { defineScopedStore } from "@/lib/node-scope/scoped-store";
import { scopedStoreHook } from "@/lib/node-scope/scoped-store";
import {
  gitHubPullRequestComparisonKey,
  gitHubPullRequestKey,
  type GitHubPullRequestCheck,
  type GitHubPullRequestChecksState,
  type GitHubPullRequestComment,
  type GitHubPullRequestDetail,
  type GitHubPullRequestFilePatch,
  type GitHubPullRequestFilePatchInput,
  type GitHubPullRequestFiles,
  type GitHubPullRequestInlineCommentInput,
  type GitHubPullRequestLabel,
  type GitHubPullRequestListFilter,
  type GitHubPullRequestListResult,
  type GitHubPullRequestMergeMethod,
  type GitHubPullRequestMergeResult,
  type GitHubPullRequestRef,
  type GitHubPullRequestReviewEvent,
  type GitHubPullRequestReviewer,
  type GitHubPullRequestReviewThreadComment,
  type GitHubPullRequestTimeline,
} from "@orkestrator/protocol/github-pull-requests";

import {
  gitHubActionsJobOf,
  isFailingCheck,
  type GitHubCheckFixResult,
  type GitHubFailedChecksRerun,
} from "@orkestrator/protocol/github-pull-request-checks";

/**
 * Renderer cache for the in-app pull request viewer.
 *
 * GitHub is the source of truth: every resource here is a snapshot fetched on
 * demand, refreshed by polling while a view is visible, and re-fetched after
 * each mutation. Keys:
 * - pull request resources: `gitHubPullRequestKey(ref)`
 * - list results: `pullRequestListKey(projectId, filter, query)`
 * - single-file patches: `filePatchKey(prKey, comparisonKey, path)`
 * Loading and error state is keyed by `resourceKey(kind, key)`.
 */

export type PullRequestResourceKind = "detail" | "timeline" | "files" | "list" | "file-patch";

export const PULL_REQUEST_DETAIL_POLL_MS = 60_000;
export const PULL_REQUEST_LIST_POLL_MS = 120_000;
/** Cap on cached per-PR resources; files can carry large diffs. */
export const MAX_CACHED_PULL_REQUESTS = 30;
export const MAX_CACHED_PULL_REQUEST_LISTS = 40;
/**
 * How long re-run checks are shown as running while GitHub still reports the
 * attempt that failed. The new attempt has its own job, which ends this early.
 */
export const RERUN_CHECKS_PENDING_MS = 3 * 60_000;
/** Single-file patches kept, by count and by rendered rows (newest always kept). */
export const MAX_CACHED_FILE_PATCHES = 40;
export const MAX_CACHED_FILE_PATCH_ROWS = 60_000;

/** One file's patch at one comparison of one pull request. */
export function filePatchKey(pullRequestKey: string, comparisonKey: string, path: string): string {
  return `${pullRequestKey}\u0000${comparisonKey}\u0000${path}`;
}

function patchRows(patch: GitHubPullRequestFilePatch): number {
  return patch.hunks.reduce((total, hunk) => total + hunk.lines.length, 0);
}

/**
 * Adds a patch, then evicts the stalest until both caps hold. The patch just
 * added is never evicted, so a reader always gets the file it asked for.
 */
function setFilePatch(
  map: Map<string, GitHubPullRequestFilePatch>,
  key: string,
  patch: GitHubPullRequestFilePatch,
): Map<string, GitHubPullRequestFilePatch> {
  const next = new Map(map);
  next.delete(key);
  next.set(key, patch);
  let rows = 0;
  for (const value of next.values()) rows += patchRows(value);
  for (const [oldest, value] of Array.from(next)) {
    if (oldest === key) break;
    if (next.size <= MAX_CACHED_FILE_PATCHES && rows <= MAX_CACHED_FILE_PATCH_ROWS) break;
    next.delete(oldest);
    rows -= patchRows(value);
  }
  return next;
}

/** Drops every cached patch of one pull request. */
function withoutPullRequestPatches(
  map: Map<string, GitHubPullRequestFilePatch>,
  pullRequestKey: string,
): Map<string, GitHubPullRequestFilePatch> {
  const prefix = `${pullRequestKey}\u0000`;
  let next: Map<string, GitHubPullRequestFilePatch> | null = null;
  for (const key of map.keys()) {
    if (!key.startsWith(prefix)) continue;
    next ??= new Map(map);
    next.delete(key);
  }
  return next ?? map;
}

/** A search qualifier on the base branch, whose membership a retarget changes. */
const BASE_QUALIFIER = /(^|\s)-?base:/i;

/** Drops a pull request's patches from earlier comparisons. */
function withoutStalePatches(
  map: Map<string, GitHubPullRequestFilePatch>,
  pullRequestKey: string,
  comparisonKey: string,
): Map<string, GitHubPullRequestFilePatch> {
  const prefix = `${pullRequestKey}\u0000`;
  const current = `${prefix}${comparisonKey}\u0000`;
  let next: Map<string, GitHubPullRequestFilePatch> | null = null;
  for (const key of map.keys()) {
    if (!key.startsWith(prefix) || key.startsWith(current)) continue;
    next ??= new Map(map);
    next.delete(key);
  }
  return next ?? map;
}

export function pullRequestListKey(
  projectId: string,
  filter: GitHubPullRequestListFilter,
  query = "",
): string {
  return `${projectId}:${filter}:${query.trim()}`;
}

export function resourceKey(kind: PullRequestResourceKind, key: string): string {
  return `${kind}:${key}`;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

function setCapped<T>(map: Map<string, T>, key: string, value: T, cap: number): Map<string, T> {
  const next = new Map(map);
  // Delete-then-set moves the key to the tail, so the head is always the stalest.
  next.delete(key);
  next.set(key, value);
  while (next.size > cap) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

function withAdded(set: Set<string>, key: string): Set<string> {
  return new Set(set).add(key);
}

function without(set: Set<string>, key: string): Set<string> {
  const next = new Set(set);
  next.delete(key);
  return next;
}

function mapWithout<T>(map: Map<string, T>, key: string): Map<string, T> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}

/**
 * Request sequence per resource: a response only lands if no newer read
 * started. One per store instance, so per node.
 */
type RequestSequence = Map<string, number>;

function nextRequest(requestSequence: RequestSequence, key: string): number {
  const id = (requestSequence.get(key) ?? 0) + 1;
  requestSequence.set(key, id);
  return id;
}

/**
 * `background`: a poll. It does not mark the resource loading, and when the
 * backend answers that the held copy is current it leaves the state object
 * untouched (plan item 2005, PL-6a).
 */
export interface PullRequestReadOptions {
  background?: boolean;
}

export interface PullRequestsState {
  details: Map<string, GitHubPullRequestDetail>;
  timelines: Map<string, GitHubPullRequestTimeline>;
  files: Map<string, GitHubPullRequestFiles>;
  lists: Map<string, GitHubPullRequestListResult>;
  /** Patches of files the list deferred, keyed by `filePatchKey`. */
  filePatches: Map<string, GitHubPullRequestFilePatch>;
  /** Resource keys (`resourceKey(kind, key)`) with a read in flight. */
  loading: Set<string>;
  /** Last read error per resource key; cleared by the next successful read. */
  errors: Map<string, string>;
  /** Wall-clock ms of the last successful read per resource key. */
  loadedAt: Map<string, number>;
  /** Mutation keys in flight (`${action}:${prKey}[:${target}]`). */
  mutations: Set<string>;

  loadDetail: (ref: GitHubPullRequestRef, options?: PullRequestReadOptions) => Promise<void>;
  loadTimeline: (ref: GitHubPullRequestRef) => Promise<void>;
  loadFiles: (ref: GitHubPullRequestRef) => Promise<void>;
  /**
   * Loads one deferred patch at the list's comparison. If GitHub reports a
   * change, the patch stays pending while the store refreshes the file list.
   */
  loadFilePatch: (
    ref: GitHubPullRequestRef,
    file: GitHubPullRequestFilePatchInput,
  ) => Promise<void>;
  loadList: (
    projectId: string,
    filter: GitHubPullRequestListFilter,
    query?: string,
    options?: PullRequestReadOptions,
  ) => Promise<void>;
  /** Re-fetch the detail plus any timeline/files already loaded for this PR. */
  refreshAll: (ref: GitHubPullRequestRef) => Promise<void>;

  merge: (
    ref: GitHubPullRequestRef,
    options: {
      method: GitHubPullRequestMergeMethod;
      deleteBranch: boolean;
      expectedHeadSha?: string;
      expectedBaseRef?: string;
      expectedTargetBranch?: string | null;
      projectId?: string;
    },
  ) => Promise<GitHubPullRequestMergeResult>;
  changeBase: (
    ref: GitHubPullRequestRef,
    expectedBaseRef: string,
    baseRef: string,
  ) => Promise<void>;
  updateState: (ref: GitHubPullRequestRef, action: GitHubPullRequestStateAction) => Promise<void>;
  addComment: (ref: GitHubPullRequestRef, body: string) => Promise<GitHubPullRequestComment>;
  editComment: (
    ref: GitHubPullRequestRef,
    commentId: number,
    body: string,
  ) => Promise<GitHubPullRequestComment>;
  submitReview: (
    ref: GitHubPullRequestRef,
    review: { event: GitHubPullRequestReviewEvent; body: string; commitId?: string },
  ) => Promise<void>;
  addReviewComment: (
    ref: GitHubPullRequestRef,
    commitId: string,
    comment: GitHubPullRequestInlineCommentInput,
  ) => Promise<GitHubPullRequestReviewThreadComment>;
  replyToThread: (
    ref: GitHubPullRequestRef,
    threadId: string,
    body: string,
  ) => Promise<GitHubPullRequestReviewThreadComment>;
  setThreadResolved: (
    ref: GitHubPullRequestRef,
    threadId: string,
    resolved: boolean,
  ) => Promise<void>;
  setFileViewed: (ref: GitHubPullRequestRef, path: string, viewed: boolean) => Promise<void>;
  /**
   * Requests or withdraws reviews. Shown at once and rolled back when GitHub
   * refuses (ui-performance 2006, FB-10b); `people` supplies the avatars of
   * those added, when the caller has them.
   */
  setReviewers: (
    ref: GitHubPullRequestRef,
    changes: { add: string[]; remove: string[] },
    people?: readonly { login: string; avatarUrl?: string }[],
  ) => Promise<void>;
  /**
   * Adds or removes one label. Shown at once and rolled back when GitHub
   * refuses (FB-10b); `label` supplies its colour and description when added.
   */
  changeLabel: (
    ref: GitHubPullRequestRef,
    name: string,
    present: boolean,
    label?: GitHubPullRequestLabel,
  ) => Promise<void>;
  setLabels: (ref: GitHubPullRequestRef, labels: string[]) => Promise<void>;
  /** Runs the failed GitHub Actions jobs again and shows them as running. */
  rerunFailedChecks: (ref: GitHubPullRequestRef) => Promise<GitHubFailedChecksRerun>;
  /** Starts (or finds) the environment that fixes the failing checks. */
  fixChecks: (ref: GitHubPullRequestRef, projectId?: string) => Promise<GitHubCheckFixResult>;
}

type SetState = (
  partial: Partial<PullRequestsState> | ((state: PullRequestsState) => Partial<PullRequestsState>),
) => void;

async function runLoad<T>(
  set: SetState,
  requestSequence: RequestSequence,
  loadKey: string,
  fetcher: () => Promise<T>,
  apply: (state: PullRequestsState, data: T) => Partial<PullRequestsState>,
  fallback: string,
): Promise<void> {
  const requestId = nextRequest(requestSequence, loadKey);
  set((state) => ({ loading: withAdded(state.loading, loadKey) }));
  try {
    const data = await fetcher();
    if (requestSequence.get(loadKey) !== requestId) return;
    set((state) => ({
      ...apply(state, data),
      loading: without(state.loading, loadKey),
      errors: mapWithout(state.errors, loadKey),
      loadedAt: new Map(state.loadedAt).set(loadKey, Date.now()),
    }));
  } catch (error) {
    if (requestSequence.get(loadKey) !== requestId) return;
    set((state) => ({
      loading: without(state.loading, loadKey),
      errors: new Map(state.errors).set(loadKey, errorMessage(error, fallback)),
    }));
  }
}

/**
 * Fingerprint of each cached detail or list as the backend sent it, keyed by
 * the cached object: an entry replaced by a mutation or evicted has none, so
 * the next read asks for the whole record.
 */
type Fingerprints = WeakMap<object, string>;

/**
 * `runLoad` for a fingerprinted read (plan item 2005, PL-6a): sends the held
 * entry's fingerprint and, on `unchanged`, keeps the entry object. A
 * background read of a held entry does not mark it loading, and on
 * `unchanged` with nothing to clear makes no `set` at all (so `loadedAt`
 * keeps the last read that brought a body).
 */
async function runConditionalLoad<T extends object>(
  set: SetState,
  get: () => PullRequestsState,
  requestSequence: RequestSequence,
  fingerprints: Fingerprints,
  loadKey: string,
  held: (state: PullRequestsState) => T | undefined,
  fetcher: (knownFingerprint: string) => Promise<GitHubPullRequestConditionalRead<T>>,
  apply: (state: PullRequestsState, data: T) => Partial<PullRequestsState>,
  fallback: string,
  background: boolean,
): Promise<void> {
  const requestId = nextRequest(requestSequence, loadKey);
  const entry = held(get());
  const knownFingerprint = (entry && fingerprints.get(entry)) ?? "";
  // A poll of a held entry refreshes quietly; with nothing held it shows loading as before.
  const quiet = background && entry !== undefined;
  if (!quiet) set((state) => ({ loading: withAdded(state.loading, loadKey) }));
  try {
    const read = await fetcher(knownFingerprint);
    if (requestSequence.get(loadKey) !== requestId) return;
    if (read.unchanged) {
      const state = get();
      const evicted = entry !== undefined && held(state) === undefined;
      if (!evicted && quiet && !state.loading.has(loadKey) && !state.errors.has(loadKey)) return;
      set((current) => ({
        ...(evicted ? apply(current, entry) : {}),
        loading: without(current.loading, loadKey),
        errors: mapWithout(current.errors, loadKey),
        loadedAt: new Map(current.loadedAt).set(loadKey, Date.now()),
      }));
      return;
    }
    if (read.fingerprint) fingerprints.set(read.value, read.fingerprint);
    set((state) => ({
      ...apply(state, read.value),
      loading: without(state.loading, loadKey),
      errors: mapWithout(state.errors, loadKey),
      loadedAt: new Map(state.loadedAt).set(loadKey, Date.now()),
    }));
  } catch (error) {
    if (requestSequence.get(loadKey) !== requestId) return;
    set((state) => ({
      loading: without(state.loading, loadKey),
      errors: new Map(state.errors).set(loadKey, errorMessage(error, fallback)),
    }));
  }
}

async function runMutation<T>(
  set: SetState,
  get: () => PullRequestsState,
  mutationKey: string,
  action: () => Promise<T>,
): Promise<T> {
  if (get().mutations.has(mutationKey)) {
    throw new Error("This change is already in progress.");
  }
  set((state) => ({ mutations: withAdded(state.mutations, mutationKey) }));
  try {
    return await action();
  } finally {
    set((state) => ({ mutations: without(state.mutations, mutationKey) }));
  }
}

function patchDetail(
  state: PullRequestsState,
  key: string,
  patch: (detail: GitHubPullRequestDetail) => GitHubPullRequestDetail,
): Partial<PullRequestsState> {
  const detail = state.details.get(key);
  if (!detail) return {};
  return { details: new Map(state.details).set(key, patch(detail)) };
}

/** The reviewers as they will be once GitHub accepts `changes` (FB-10b). */
export function optimisticReviewers(
  reviewers: readonly GitHubPullRequestReviewer[],
  changes: { add: readonly string[]; remove: readonly string[] },
  people: readonly { login: string; avatarUrl?: string }[] = [],
): GitHubPullRequestReviewer[] {
  const removed = new Set(changes.remove.map((login) => login.toLowerCase()));
  const next: GitHubPullRequestReviewer[] = [];
  for (const reviewer of reviewers) {
    if (reviewer.kind !== "user" || !removed.has(reviewer.login.toLowerCase())) {
      next.push(reviewer);
    } else if (reviewer.state) {
      // Someone who already reviewed stays listed; only the request goes.
      next.push({ ...reviewer, requested: false });
    }
  }
  for (const login of changes.add) {
    const index = next.findIndex(
      (reviewer) =>
        reviewer.kind === "user" && reviewer.login.toLowerCase() === login.toLowerCase(),
    );
    if (index >= 0) {
      next[index] = { ...next[index]!, requested: true };
      continue;
    }
    const person = people.find(
      (candidate) => candidate.login.toLowerCase() === login.toLowerCase(),
    );
    next.push({
      login,
      kind: "user",
      requested: true,
      ...(person?.avatarUrl ? { avatarUrl: person.avatarUrl } : {}),
    });
  }
  return next;
}

/** Reconcile only this request's entries, keeping existing entries in place. */
function reconcileEntries<T>(
  current: readonly T[],
  response: readonly T[],
  isTouched: (entry: T) => boolean,
  identity: (entry: T) => string,
): T[] {
  const changed = new Map(response.filter(isTouched).map((entry) => [identity(entry), entry]));
  const result: T[] = [];
  for (const entry of current) {
    if (!isTouched(entry)) {
      result.push(entry);
      continue;
    }
    const key = identity(entry);
    const replacement = changed.get(key);
    if (replacement !== undefined) result.push(replacement);
    changed.delete(key);
  }
  return [...result, ...changed.values()];
}

/** Every cached list with this pull request's rolled-up checks replaced. */
function withListChecksState(
  lists: Map<string, GitHubPullRequestListResult>,
  ref: GitHubPullRequestRef,
  checksState: GitHubPullRequestChecksState,
): Map<string, GitHubPullRequestListResult> {
  const next = new Map(lists);
  for (const [key, list] of lists) {
    const { owner, repo } = list.repository;
    const isTouched = (number: number) =>
      gitHubPullRequestKey({ owner, repo, number }) === gitHubPullRequestKey(ref);
    if (!list.pullRequests.some((item) => isTouched(item.number))) continue;
    next.set(key, {
      ...list,
      pullRequests: list.pullRequests.map((item) =>
        isTouched(item.number) ? { ...item, checksState } : item,
      ),
    });
  }
  return next;
}

type DetailEdit = (detail: GitHubPullRequestDetail) => GitHubPullRequestDetail;

function patchFiles(
  state: PullRequestsState,
  key: string,
  patch: (files: GitHubPullRequestFiles) => GitHubPullRequestFiles,
): Partial<PullRequestsState> {
  const files = state.files.get(key);
  if (!files) return {};
  return { files: new Map(state.files).set(key, patch(files)) };
}

/**
 * Per node (plan item 3012): a pull request's project belongs to one node, and
 * its GitHub calls go there.
 */
export const pullRequestsStore = defineScopedStore<PullRequestsState>(
  "pull-requests",
  (scope) => (set, get) => {
    const requestSequence: RequestSequence = new Map();
    const fingerprints: Fingerprints = new WeakMap();
    const fileListReads = new Map<string, Promise<void>>();
    /** Arguments of each list read, so a retarget can re-issue it. */
    const listArgs = new Map<
      string,
      { projectId: string; filter: GitHubPullRequestListFilter; query: string }
    >();
    /**
     * Pull requests whose target changed and which have not had a detail
     * snapshot since: mergeability stays `unknown` until one lands, so a read
     * an edit supersedes is retried once the edits settle.
     */
    const baseRefreshPending = new Set<string>();
    /** The scope's node's GitHub commands (the named exports on the app's command scope). */
    const api = () => backendApiForScope(scope, createGithubPullRequestsApi, githubPullRequests);
    const reloadDetail = (ref: GitHubPullRequestRef) => get().loadDetail(ref);
    const reloadTimelineIfLoaded = (ref: GitHubPullRequestRef) => {
      const key = gitHubPullRequestKey(ref);
      return get().timelines.has(key) || get().loading.has(resourceKey("timeline", key))
        ? get().loadTimeline(ref)
        : Promise.resolve();
    };
    const reloadFilesIfLoaded = (ref: GitHubPullRequestRef) => {
      const key = gitHubPullRequestKey(ref);
      return get().files.has(key) || get().loading.has(resourceKey("files", key))
        ? get().loadFiles(ref)
        : Promise.resolve();
    };

    // Keep the authoritative toggle fields while edits are in flight. A poll
    // replaces that base and renders every pending edit over the new snapshot.
    const editing = new Map<
      string,
      {
        base: GitHubPullRequestDetail | undefined;
        pending: Map<string, DetailEdit>;
        overlapped: boolean;
      }
    >();
    const overlay = (key: string, detail: GitHubPullRequestDetail) => {
      for (const edit of editing.get(key)?.pending.values() ?? []) detail = edit(detail);
      return detail;
    };
    // Failed attempts GitHub accepted for a re-run, by their link. Checked when
    // a snapshot lands, so nothing here needs a timer.
    const reruns = new Map<string, { attempts: Set<string>; until: number }>();
    const withReruns = (key: string, detail: GitHubPullRequestDetail) => {
      const rerun = reruns.get(key);
      if (!rerun) return detail;
      const waiting = (check: GitHubPullRequestCheck) =>
        isFailingCheck(check) &&
        check.detailsUrl !== undefined &&
        rerun.attempts.has(check.detailsUrl);
      if (Date.now() >= rerun.until || !detail.checks.some(waiting)) {
        reruns.delete(key);
        return detail;
      }
      const checks = detail.checks.map((check) =>
        waiting(check) ? { ...check, conclusion: "pending" as const, summary: undefined } : check,
      );
      return {
        ...detail,
        checks,
        checksState: checks.some(isFailingCheck) ? detail.checksState : ("pending" as const),
      };
    };
    const applySnapshot = (key: string, detail: GitHubPullRequestDetail) => {
      baseRefreshPending.delete(key);
      const active = editing.get(key);
      if (active) active.base = detail;
      return overlay(key, withReruns(key, detail));
    };
    const toggle = (
      ref: GitHubPullRequestRef,
      key: string,
      mutationKeys: string[],
      edit: DetailEdit,
      write: () => Promise<
        (detail: GitHubPullRequestDetail, isolated: boolean) => GitHubPullRequestDetail
      >,
    ) => {
      const [mutationKey, ...otherKeys] = mutationKeys;
      if (!mutationKey || mutationKeys.some((item) => get().mutations.has(item))) {
        return Promise.reject(new Error("This change is already in progress."));
      }
      return runMutation(set, get, mutationKey, async () => {
        const loadKey = resourceKey("detail", key);
        const active = editing.get(key) ?? {
          base: get().details.get(key),
          pending: new Map(),
          overlapped: false,
        };
        if (active.pending.size > 0) active.overlapped = true;
        const before = active.base;
        editing.set(key, active);
        active.pending.set(mutationKey, edit);
        nextRequest(requestSequence, loadKey);
        set((state) => ({
          ...patchDetail(state, key, edit),
          mutations: new Set([...state.mutations, ...otherKeys]),
          loading: without(state.loading, loadKey),
        }));
        try {
          const apply = await write();
          if (active.base) {
            active.base = apply(active.base, !active.overlapped && before === active.base);
          }
        } finally {
          nextRequest(requestSequence, loadKey);
          active.pending.delete(mutationKey);
          const base = active.base;
          set((state) => ({
            ...patchDetail(state, key, (detail) =>
              base
                ? overlay(key, { ...detail, reviewers: base.reviewers, labels: base.labels })
                : detail,
            ),
            loading: without(state.loading, loadKey),
            mutations: new Set([...state.mutations].filter((item) => !otherKeys.includes(item))),
          }));
          if (active.pending.size === 0) {
            editing.delete(key);
            // The edit discarded any detail read in flight. After a retarget
            // that read was the one meant to report fresh mergeability.
            if (baseRefreshPending.has(key)) void reloadDetail(ref);
          }
        }
      });
    };

    return {
      details: new Map(),
      timelines: new Map(),
      files: new Map(),
      lists: new Map(),
      filePatches: new Map(),
      loading: new Set(),
      errors: new Map(),
      loadedAt: new Map(),
      mutations: new Set(),

      loadDetail: (ref, options) => {
        const key = gitHubPullRequestKey(ref);
        return runConditionalLoad(
          set,
          get,
          requestSequence,
          fingerprints,
          resourceKey("detail", key),
          (state) => state.details.get(key),
          (knownFingerprint) => api().readGitHubPullRequest(ref, knownFingerprint),
          (state, detail) => ({
            details: setCapped(
              state.details,
              key,
              applySnapshot(key, detail),
              MAX_CACHED_PULL_REQUESTS,
            ),
          }),
          "Could not load this pull request.",
          options?.background === true,
        );
      },

      loadTimeline: (ref) => {
        const key = gitHubPullRequestKey(ref);
        return runLoad(
          set,
          requestSequence,
          resourceKey("timeline", key),
          () => api().getGitHubPullRequestTimeline(ref),
          (state, timeline) => ({
            timelines: setCapped(state.timelines, key, timeline, MAX_CACHED_PULL_REQUESTS),
          }),
          "Could not load the pull request timeline.",
        );
      },

      loadFiles: (ref) => {
        const key = gitHubPullRequestKey(ref);
        const read = runLoad(
          set,
          requestSequence,
          resourceKey("files", key),
          () => api().getGitHubPullRequestFiles(ref),
          (state, files) => ({
            files: setCapped(state.files, key, files, MAX_CACHED_PULL_REQUESTS),
            filePatches: withoutStalePatches(
              state.filePatches,
              key,
              gitHubPullRequestComparisonKey(files),
            ),
          }),
          "Could not load the changed files.",
        ).finally(() => {
          if (fileListReads.get(key) === read) fileListReads.delete(key);
        });
        fileListReads.set(key, read);
        return read;
      },

      loadFilePatch: (ref, file) => {
        const key = gitHubPullRequestKey(ref);
        const comparisonKey = gitHubPullRequestComparisonKey(file);
        const patchKey = filePatchKey(key, comparisonKey, file.path);
        const loadKey = resourceKey("file-patch", patchKey);
        const isCurrent = (state: PullRequestsState) => {
          const latest = state.files.get(key);
          return !latest || gitHubPullRequestComparisonKey(latest) === comparisonKey;
        };
        if (!isCurrent(get()) || get().loading.has(loadKey)) return Promise.resolve();
        return runLoad(
          set,
          requestSequence,
          loadKey,
          async () => {
            const patch = await api().getGitHubPullRequestFilePatch(ref, file);
            if (!isCurrent(get())) return null;
            if (patch.outcome === "head-moved") {
              // Keep the patch pending through recovery so jumps wait for the
              // new diff. Other moved replies can join the same list read.
              let refresh: Promise<void> | undefined =
                fileListReads.get(key) ?? get().loadFiles(ref);
              while (refresh) {
                await refresh;
                if (!isCurrent(get())) return null;
                // A poll or mutation can have superseded the read we joined.
                refresh = fileListReads.get(key);
              }
              throw new Error("The pull request changed while loading this file.");
            }
            if (gitHubPullRequestComparisonKey(patch) !== comparisonKey) {
              throw new Error("GitHub returned a patch for a different comparison.");
            }
            return patch;
          },
          (state, patch) =>
            patch && isCurrent(state)
              ? { filePatches: setFilePatch(state.filePatches, patchKey, patch) }
              : {},
          "Could not load this file's changes.",
        );
      },

      loadList: (projectId, filter, query = "", options) => {
        const key = pullRequestListKey(projectId, filter, query);
        listArgs.delete(key);
        listArgs.set(key, { projectId, filter, query });
        while (listArgs.size > MAX_CACHED_PULL_REQUEST_LISTS * 2) {
          const oldest = listArgs.keys().next().value;
          if (oldest === undefined) break;
          listArgs.delete(oldest);
        }
        return runConditionalLoad(
          set,
          get,
          requestSequence,
          fingerprints,
          resourceKey("list", key),
          (state) => state.lists.get(key),
          (knownFingerprint) =>
            api().readGitHubPullRequestList(projectId, filter, query, knownFingerprint),
          (state, list) => ({
            lists: setCapped(state.lists, key, list, MAX_CACHED_PULL_REQUEST_LISTS),
          }),
          "Could not load pull requests.",
          options?.background === true,
        );
      },

      refreshAll: async (ref) => {
        await Promise.all([
          reloadDetail(ref),
          reloadTimelineIfLoaded(ref),
          reloadFilesIfLoaded(ref),
        ]);
      },

      merge: (ref, options) =>
        runMutation(set, get, `merge:${gitHubPullRequestKey(ref)}`, async () => {
          if (get().mutations.has(`base:${gitHubPullRequestKey(ref)}`)) {
            throw new Error("Wait for the target branch change to finish.");
          }
          const result = await api().mergeGitHubPullRequest(ref, options);
          void Promise.all([reloadDetail(ref), reloadTimelineIfLoaded(ref)]);
          return result;
        }),

      changeBase: (ref, expectedBaseRef, baseRef) => {
        const key = gitHubPullRequestKey(ref);
        return runMutation(set, get, `base:${key}`, async () => {
          if (get().mutations.has(`merge:${key}`)) {
            throw new Error("A merge is already in progress.");
          }
          // A state change's reply is a whole snapshot that may predate this
          // write, so the two never overlap (either order).
          if (get().mutations.has(`state:${key}`)) {
            throw new Error("Wait for the pull request state change to finish.");
          }
          let updated: { baseRef: string };
          try {
            updated = await api().changeGitHubPullRequestBase(ref, expectedBaseRef, baseRef);
          } catch (error) {
            // Another viewer may have changed the destination before our write.
            void reloadDetail(ref);
            throw error;
          }
          const filesLoadKey = resourceKey("files", key);
          const hadFiles = get().files.has(key) || get().loading.has(filesLoadKey);
          const rereadLists: string[] = [];
          // The PATCH confirmed the branch. Keep it even if a follow-up read
          // fails, but never offer a merge using the old comparison's checks.
          baseRefreshPending.add(key);
          set((state) => {
            const lists = new Map(state.lists);
            let loading = state.loading;
            const listKeys = new Set(state.lists.keys());
            for (const loadKey of state.loading) {
              if (loadKey.startsWith("list:")) listKeys.add(loadKey.slice("list:".length));
            }
            for (const listKey of listKeys) {
              const loadKey = resourceKey("list", listKey);
              const list = state.lists.get(listKey);
              // A first read has no cached repository yet; it may hold this PR.
              if (
                list &&
                gitHubPullRequestKey({ ...list.repository, number: ref.number }) !== key
              ) {
                continue;
              }
              const contains = list?.pullRequests.some((item) => item.number === ref.number);
              const qualified = BASE_QUALIFIER.test(listArgs.get(listKey)?.query ?? "");
              if (!contains && !qualified && !state.loading.has(loadKey)) continue;
              // Discard reads that started before the write.
              nextRequest(requestSequence, loadKey);
              loading = without(loading, loadKey);
              if (listArgs.has(listKey)) rereadLists.push(listKey);
              if (!list || !contains) continue;
              lists.set(listKey, {
                ...list,
                pullRequests: list.pullRequests.map((item) =>
                  item.number === ref.number ? { ...item, baseRef: updated.baseRef } : item,
                ),
              });
            }
            // The cached diff compares against the old target: drop it so the
            // Code tab cannot act on it while the new comparison loads.
            const files = mapWithout(state.files, key);
            return {
              ...patchDetail(state, key, (detail) => ({
                ...detail,
                baseRef: updated.baseRef,
                mergeability: "unknown",
              })),
              lists,
              loading,
              files,
              filePatches: withoutPullRequestPatches(state.filePatches, key),
            };
          });
          // Re-read affected lists so GitHub recomputes membership (base
          // qualifiers) and a first read cannot publish the old target.
          for (const listKey of rereadLists) {
            const args = listArgs.get(listKey);
            if (!args) continue;
            void get().loadList(args.projectId, args.filter, args.query, {
              background: get().lists.has(listKey),
            });
          }
          void Promise.all([
            reloadDetail(ref),
            reloadTimelineIfLoaded(ref),
            hadFiles ? get().loadFiles(ref) : Promise.resolve(),
          ]);
        });
      },

      updateState: (ref, action) =>
        runMutation(set, get, `state:${gitHubPullRequestKey(ref)}`, async () => {
          const key = gitHubPullRequestKey(ref);
          if (get().mutations.has(`base:${key}`)) {
            throw new Error("Wait for the target branch change to finish.");
          }
          const detail = await api().updateGitHubPullRequestState(ref, action);
          baseRefreshPending.delete(key);
          // Invalidate overlapping reads so a stale poll cannot overwrite this.
          nextRequest(requestSequence, resourceKey("detail", key));
          set((state) => ({
            details: setCapped(
              state.details,
              key,
              overlay(key, {
                ...detail,
                reviewers: editing.get(key)?.base?.reviewers ?? detail.reviewers,
                labels: editing.get(key)?.base?.labels ?? detail.labels,
              }),
              MAX_CACHED_PULL_REQUESTS,
            ),
            loading: without(state.loading, resourceKey("detail", key)),
          }));
          void reloadTimelineIfLoaded(ref);
        }),

      addComment: (ref, body) =>
        runMutation(set, get, `comment-add:${gitHubPullRequestKey(ref)}`, async () => {
          const comment = await api().addGitHubPullRequestComment(ref, body);
          const key = gitHubPullRequestKey(ref);
          set((state) =>
            patchDetail(state, key, (detail) =>
              detail.comments.some((candidate) => candidate.id === comment.id)
                ? detail
                : {
                    ...detail,
                    comments: [...detail.comments, comment],
                    commentsCount: detail.commentsCount + 1,
                  },
            ),
          );
          void Promise.all([reloadDetail(ref), reloadTimelineIfLoaded(ref)]);
          return comment;
        }),

      editComment: (ref, commentId, body) =>
        runMutation(
          set,
          get,
          `comment-edit:${gitHubPullRequestKey(ref)}:${commentId}`,
          async () => {
            const comment = await api().updateGitHubPullRequestComment(ref, commentId, body);
            const key = gitHubPullRequestKey(ref);
            set((state) =>
              patchDetail(state, key, (detail) => ({
                ...detail,
                comments: detail.comments.map((candidate) =>
                  candidate.id === comment.id ? comment : candidate,
                ),
              })),
            );
            void Promise.all([reloadDetail(ref), reloadTimelineIfLoaded(ref)]);
            return comment;
          },
        ),

      submitReview: (ref, review) =>
        runMutation(set, get, `review:${gitHubPullRequestKey(ref)}`, async () => {
          await api().submitGitHubPullRequestReview(ref, review);
          void get().refreshAll(ref);
        }),

      addReviewComment: (ref, commitId, comment) =>
        runMutation(
          set,
          get,
          `review-comment:${gitHubPullRequestKey(ref)}:${comment.side}:${comment.path}:${comment.line}`,
          async () => {
            const created = await api().addGitHubPullRequestReviewComment(ref, commitId, comment);
            void Promise.all([get().loadFiles(ref), reloadTimelineIfLoaded(ref)]);
            return created;
          },
        ),

      replyToThread: (ref, threadId, body) =>
        runMutation(set, get, `thread-reply:${gitHubPullRequestKey(ref)}:${threadId}`, async () => {
          const created = await api().replyGitHubPullRequestReviewThread(ref, threadId, body);
          const key = gitHubPullRequestKey(ref);
          set((state) =>
            patchFiles(state, key, (files) => ({
              ...files,
              threads: files.threads.map((thread) =>
                thread.id === threadId && !thread.comments.some((c) => c.id === created.id)
                  ? { ...thread, comments: [...thread.comments, created] }
                  : thread,
              ),
            })),
          );
          void get().loadFiles(ref);
          return created;
        }),

      setThreadResolved: (ref, threadId, resolved) =>
        runMutation(
          set,
          get,
          `thread-resolve:${gitHubPullRequestKey(ref)}:${threadId}`,
          async () => {
            const key = gitHubPullRequestKey(ref);
            const apply = (isResolved: boolean) =>
              set((state) =>
                patchFiles(state, key, (files) => ({
                  ...files,
                  threads: files.threads.map((thread) =>
                    thread.id === threadId ? { ...thread, isResolved } : thread,
                  ),
                })),
              );
            apply(resolved);
            try {
              const result = await api().setGitHubPullRequestThreadResolved(
                ref,
                threadId,
                resolved,
              );
              apply(result.isResolved);
            } catch (error) {
              apply(!resolved);
              throw error;
            }
            void get().loadFiles(ref);
          },
        ),

      setFileViewed: (ref, path, viewed) =>
        runMutation(set, get, `viewed:${gitHubPullRequestKey(ref)}:${path}`, async () => {
          const key = gitHubPullRequestKey(ref);
          const previous = get()
            .files.get(key)
            ?.files.find((file) => file.path === path)?.viewedState;
          const apply = (viewedState: GitHubPullRequestFiles["files"][number]["viewedState"]) =>
            set((state) =>
              patchFiles(state, key, (files) => ({
                ...files,
                files: files.files.map((file) =>
                  file.path === path ? { ...file, viewedState } : file,
                ),
              })),
            );
          // Invalidate any pre-write snapshot before applying the optimistic state.
          nextRequest(requestSequence, resourceKey("files", key));
          apply(viewed ? "viewed" : "unviewed");
          try {
            const result = await api().setGitHubPullRequestFileViewed(ref, path, viewed);
            nextRequest(requestSequence, resourceKey("files", key));
            apply(result.viewedState);
          } catch (error) {
            nextRequest(requestSequence, resourceKey("files", key));
            apply(previous ?? (viewed ? "unviewed" : "viewed"));
            throw error;
          } finally {
            // Reconcile while inactive too; the replacement read owns loading cleanup.
            void get().loadFiles(ref);
          }
        }),

      setReviewers: async (ref, changes, people) => {
        const key = gitHubPullRequestKey(ref);
        const logins = new Set(
          [...changes.add, ...changes.remove].map((login) => login.toLowerCase()),
        );
        if (logins.size === 0) return;
        await toggle(
          ref,
          key,
          Array.from(logins, (login) => `reviewers:${key}:${login}`),
          (detail) => ({
            ...detail,
            reviewers: optimisticReviewers(detail.reviewers, changes, people),
          }),
          async () => {
            const response = await api().setGitHubPullRequestReviewers(ref, changes);
            return (detail) => ({
              ...detail,
              reviewers: reconcileEntries(
                detail.reviewers,
                response.reviewers,
                (entry) => entry.kind === "user" && logins.has(entry.login.toLowerCase()),
                (entry) => entry.login.toLowerCase(),
              ),
            });
          },
        );
        void reloadTimelineIfLoaded(ref);
      },

      changeLabel: async (ref, name, present, label) => {
        const key = gitHubPullRequestKey(ref);
        const isTouched = (entry: GitHubPullRequestLabel) => entry.name === name;
        await toggle(
          ref,
          key,
          [`labels:${key}:${name}`],
          (detail) => ({
            ...detail,
            labels: reconcileEntries(
              detail.labels,
              present ? [detail.labels.find(isTouched) ?? label ?? { name, color: "" }] : [],
              isTouched,
              (entry) => entry.name,
            ),
          }),
          async () => {
            const labels = await api().changeGitHubPullRequestLabel(ref, name, present);
            return (detail, isolated) => ({
              ...detail,
              labels: isolated
                ? labels
                : reconcileEntries(detail.labels, labels, isTouched, (entry) => entry.name),
            });
          },
        );
        void reloadTimelineIfLoaded(ref);
      },

      setLabels: (ref, labels) =>
        runMutation(set, get, `labels:${gitHubPullRequestKey(ref)}`, async () => {
          const next = await api().setGitHubPullRequestLabels(ref, labels);
          const key = gitHubPullRequestKey(ref);
          nextRequest(requestSequence, resourceKey("detail", key));
          const active = editing.get(key);
          if (active?.base) active.base = { ...active.base, labels: next };
          set((state) =>
            patchDetail(state, key, (detail) => overlay(key, { ...detail, labels: next })),
          );
          void Promise.all([reloadDetail(ref), reloadTimelineIfLoaded(ref)]);
        }),

      rerunFailedChecks: (ref) =>
        runMutation(set, get, `rerun-checks:${gitHubPullRequestKey(ref)}`, async () => {
          const key = gitHubPullRequestKey(ref);
          const before = get().details.get(key);
          const result = await api().rerunGitHubPullRequestFailedChecks(ref);
          const attempts = new Set<string>();
          for (const check of [
            ...(before?.checks ?? []),
            ...(get().details.get(key)?.checks ?? []),
          ]) {
            const job = isFailingCheck(check) ? gitHubActionsJobOf(ref, check) : null;
            if (job && check.detailsUrl && result.runIds.includes(job.runId)) {
              attempts.add(check.detailsUrl);
            }
          }
          reruns.set(key, { attempts, until: Date.now() + RERUN_CHECKS_PENDING_MS });
          set((state) => {
            const patched = patchDetail(state, key, (detail) => withReruns(key, detail));
            const checksState = patched.details?.get(key)?.checksState;
            if (checksState !== "pending") return patched;
            return { ...patched, lists: withListChecksState(state.lists, ref, checksState) };
          });
          void reloadDetail(ref);
          return result;
        }),

      fixChecks: (ref, projectId) =>
        runMutation(set, get, `fix-checks:${gitHubPullRequestKey(ref)}`, async () => {
          const result = await api().fixGitHubPullRequestChecks(ref, projectId);
          // The commit or its checks changed since they were shown.
          if (result.outcome === "not-failing") void reloadDetail(ref);
          return result;
        }),
    };
  },
);

/**
 * Reads the nearest node scope's pull requests; other code uses
 * `scope.store(pullRequestsStore)`.
 */
export const usePullRequestsStore = scopedStoreHook(pullRequestsStore);

function documentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/**
 * Runs `tick` every `intervalMs` while the document is visible. A tick that
 * falls due while hidden is deferred until the document becomes visible again.
 * Uses a re-armed timeout (not an interval) so a slow tick never stacks.
 */
export function startVisiblePolling(intervalMs: number, tick: () => void): () => void {
  let stopped = false;
  let lastRun = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    timer = setTimeout(run, intervalMs);
  };
  const run = () => {
    if (stopped) return;
    if (documentVisible()) {
      lastRun = Date.now();
      tick();
    }
    arm();
  };
  const onVisibilityChange = () => {
    if (stopped || !documentVisible() || Date.now() - lastRun < intervalMs) return;
    lastRun = Date.now();
    tick();
    if (timer !== undefined) clearTimeout(timer);
    arm();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  arm();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

/**
 * Polls the detail of one pull request on `scope`'s node (the app's command
 * scope when omitted). Returns the stop function.
 */
export function startPullRequestDetailPolling(
  ref: GitHubPullRequestRef,
  scope: NodeScope = appCommandScope(),
): () => void {
  const store = scope.store(pullRequestsStore);
  return startVisiblePolling(PULL_REQUEST_DETAIL_POLL_MS, () => {
    if (!scope.disposed) void store.getState().loadDetail(ref, { background: true });
  });
}

/** Polls one list query on `scope`'s node. Returns the stop function. */
export function startPullRequestListPolling(
  projectId: string,
  filter: GitHubPullRequestListFilter,
  query = "",
  scope: NodeScope = appCommandScope(),
): () => void {
  const store = scope.store(pullRequestsStore);
  return startVisiblePolling(PULL_REQUEST_LIST_POLL_MS, () => {
    if (!scope.disposed) {
      void store.getState().loadList(projectId, filter, query, { background: true });
    }
  });
}
