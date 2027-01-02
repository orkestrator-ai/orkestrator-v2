import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AGENT_ACCOUNTS_CHANGED_EVENT,
  AGENT_PLATFORM_LABELS,
  AGENT_PLATFORMS,
  normalizeAgentPlatforms,
  type AgentPlatform,
} from "@orkestrator/protocol/agent-platforms";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  environmentAttentionItems,
  type AttentionTab,
  type EnvironmentAttentionItems,
  type UnreadFailure,
} from "@orkestrator/protocol/attention-list";
import {
  toNodeEnvironmentSummary,
  type NodeEnvironmentSummary,
  type UserRequestSummary,
} from "@orkestrator/protocol/node-summaries";
import { LOCAL_AGENT_SUMMARY_SOURCE } from "@/components/environments/EnvironmentAgentSummary";
import { useAgentRegistryRead } from "@/components/environments/useAgentRegistryRead";
import { useRemoteMachineViews } from "@/components/federation/useMachineViews";
import { usePortalState } from "@/components/federation/FederationProvider";
import { useEnvironmentActions } from "@/hooks/useEnvironments";
import { loadProjectsFromBackend } from "@/hooks/useProjects";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { unreadFailureWords, unreadWords } from "@/lib/attention-words";
import { nodeAgentSummarySource } from "@/lib/federation/node-environment-reads";
import { subscribeCommandNodeEvents, subscribeNodeEvents } from "@/lib/federation/node-events";
import { useNodeScope } from "@/lib/node-scope/providers";
import { portalStore } from "@/lib/portal/portal-store";
import {
  subscribeAlertsAcrossWindows,
  useAlertsStore,
  type AlertErrorCause,
  type AlertSource,
  type UnavailableMachine,
  type WindowAlert,
} from "@/stores/alertsStore";
import { environmentStore, useEnvironmentStore } from "@/stores/environmentStore";
import { projectStore, useProjectStore } from "@/stores/projectStore";
import { useConfigStore } from "@/stores/configStore";
import { inEnvironment } from "@/lib/attention-list";
import { AutomationObserver, type OnAutomationRead } from "./AutomationAlertObserver";
import { LinkRepairedNotice } from "./LinkRepairedNotice";
import {
  UnfinishedDeletionObserver,
  type OnUnfinishedDeletionRead,
} from "./UnfinishedDeletionAlertObserver";
import {
  StoppedCoordinatorObserver,
  type OnStoppedCoordinatorRead,
} from "./StoppedCoordinatorAlertObserver";

interface Owner {
  nodeId: BackendId | null;
  machine?: string;
}

/**
 * A window focus re-reads sign-in status for a login made outside the app.
 * Some platforms answer that by starting a CLI, and every connected machine
 * has its own observer, so a focus refreshes each at most once a minute.
 */
export const ACCOUNT_FOCUS_REFRESH_MS = 60_000;

/** How a machine's last read of its account sign-ins went. */
type AccountRead = "read" | "failed";
/** null once nobody reads the machine any more, so a later read starts afresh. */
type OnAccountRead = (nodeId: BackendId | null, read: AccountRead | null) => void;

/**
 * Platforms whose `unknown` is a complete answer: a key may be in a place
 * their credential store does not show (`agent-sign-in-status.ts`). From any
 * other platform it means the check itself did not work.
 */
const UNPROVABLE_SIGN_IN: ReadonlySet<AgentPlatform> = new Set(["pi", "opencode"]);

function AccountObserver({ nodeId, machine, onRead }: Owner & { onRead: OnAccountRead }) {
  const retry = useAlertsStore((state) => state.retryRevision);
  const api = useScopeBackend();
  const enabled = useConfigStore((state) => state.config.global.enabledAgentPlatforms);
  const loaded = useConfigStore((state) => state.hasLoaded);
  useEffect(() => () => onRead(nodeId, null), [nodeId, onRead]);
  useEffect(() => {
    if (!loaded) return;
    // A leaf can have a different set of installed platforms. Keep just the
    // selection, and invalidate it on config changes or a transport gap.
    let platforms = nodeId ? undefined : normalizeAgentPlatforms(enabled);
    let generation = 0;
    let stopped = false;
    const refresh = async () => {
      const current = ++generation;
      const valid = () => !stopped && current === generation;
      const update = (
        platform: AgentPlatform,
        accounts: { id: string; label: string }[],
        unresolvedId?: string,
      ) => {
        if (!valid()) return;
        useAlertsStore.getState().reconcile(
          (row) =>
            row.nodeId === nodeId &&
            row.target.kind === "account" &&
            row.target.platform === platform &&
            row.target.accountId !== unresolvedId,
          accounts.map(({ id, label }) => ({
            nodeId,
            machine,
            title: "Sign in again",
            subtitle: `${AGENT_PLATFORM_LABELS[platform]} · ${label}`,
            target: { kind: "account", platform, accountId: id },
          })),
        );
      };
      const target = nodeId ?? undefined;
      if (!platforms && nodeId) {
        const config = await api.getConfig(nodeId).catch(() => undefined);
        if (!valid()) return;
        if (config?.global)
          platforms = normalizeAgentPlatforms(config.global.enabledAgentPlatforms);
      }
      // Without its platforms, only the machine's named logins can be checked.
      let failed = !platforms;
      const selected = platforms;
      const accounts = api.listAgentAccounts(target);
      const readPlatform = async (platform: AgentPlatform) => {
        if (platform === "claude" || platform === "codex") {
          const rows = (await accounts).accounts.filter((account) => account.platform === platform);
          // Named accounts are explicit. An implicit host slot exists even
          // on a machine where the platform has never been enabled.
          const missing = rows.filter(
            (account) => !account.isDefault && account.signedIn === false,
          );
          const host = rows.find((account) => account.isDefault);
          // A switch to a named login leaves the host slot as it was. An alert
          // already raised for it stays, with its decisions, until the host is
          // seen signed in; an unused host never raises one.
          if (host && !host.isActive)
            return update(platform, missing, host.signedIn === true ? undefined : host.id);
          if (host && host.signedIn === false && !selected)
            return update(platform, missing, host.id);
          if (host && host.signedIn === false && selected?.includes(platform)) {
            // Settings also knows about logins supplied via the environment.
            const status = await api.getAgentSignInStatus(platform, target).catch(() => undefined);
            if (!status || status.state === "unknown") failed = true;
            if (status && ["signed-out", "needs-auth", "expired"].includes(status.state))
              missing.push(host);
            else if (status?.state !== "signed-in") return update(platform, missing, host.id);
          }
          update(platform, missing);
          return;
        }
        if (!selected) return;
        if (!selected.includes(platform)) return update(platform, []);
        const status = await api.getAgentSignInStatus(platform, target);
        if (status.state === "unknown" && !UNPROVABLE_SIGN_IN.has(platform)) failed = true;
        if (status.state === "signed-in") update(platform, []);
        if (["signed-out", "needs-auth", "expired"].includes(status.state)) {
          update(platform, [{ id: "host", label: status.account?.label ?? "Host account" }]);
        }
      };
      // A failed status read is not evidence of sign-in or sign-out, and
      // should not prevent a different provider's update reaching the list.
      const reads = await Promise.allSettled(AGENT_PLATFORMS.map(readPlatform));
      if (reads.some((read) => read.status === "rejected")) failed = true;
      if (valid()) onRead(nodeId, failed ? "failed" : "read");
    };
    const resync = () => {
      if (nodeId) platforms = undefined;
      void refresh();
    };
    const subscriber = {
      events: nodeId
        ? [AGENT_ACCOUNTS_CHANGED_EVENT, RESOURCE_CHANGED_EVENT]
        : [AGENT_ACCOUNTS_CHANGED_EVENT],
      onEvent: (event: string, payload: unknown) => {
        if (event === AGENT_ACCOUNTS_CHANGED_EVENT) void refresh();
        else if ((payload as { resource?: unknown } | null)?.resource === "config") resync();
      },
      onResync: resync,
    };
    const stop = nodeId
      ? subscribeNodeEvents(nodeId, subscriber)
      : subscribeCommandNodeEvents(subscriber);
    // A terminal login made outside the app may not announce an account change.
    let focusedAt = Date.now();
    const onFocus = () => {
      const now = Date.now();
      if (now - focusedAt < ACCOUNT_FOCUS_REFRESH_MS) return;
      focusedAt = now;
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      stopped = true;
      stop();
      window.removeEventListener("focus", onFocus);
    };
  }, [api, enabled, loaded, nodeId, machine, onRead, retry]);
  return null;
}

interface Issue extends Owner {
  environment: NodeEnvironmentSummary;
  project: string;
}

function sourceFor(
  { environment, project, nodeId, machine }: Issue,
  kind: "error" | "question" | "finished",
  title: string,
  details: {
    tabId?: string;
    interactionId?: string;
    request?: string;
    failureAt?: string;
    failureSource?: UnreadFailure["source"];
    finishedAt?: string;
    cause?: AlertErrorCause;
    provisional?: true;
    since?: number;
  } = {},
): AlertSource {
  return {
    nodeId,
    machine,
    title,
    since: details.since,
    subtitle: `${project} · ${environment.isProjectHome ? "Project home" : environment.name}`,
    target: {
      kind,
      projectId: environment.projectId,
      environmentId: environment.ref.environmentId,
      home: environment.isProjectHome,
      tabId: details.tabId,
      interactionId: details.interactionId,
      failureAt: details.failureAt,
      ...(details.request ? { request: details.request } : {}),
      ...(details.failureSource ? { failureSource: details.failureSource } : {}),
      ...(details.finishedAt ? { finishedAt: details.finishedAt } : {}),
      ...(details.cause ? { cause: details.cause } : {}),
      ...(details.provisional ? { provisional: true as const } : {}),
    },
  };
}

interface ObservedIssue extends Issue {
  /** What the environment's summary says needs attention. */
  items: EnvironmentAttentionItems;
}

const since = ({ at }: AttentionTab) => Date.parse(at ?? "");

/** What is asked, never by whom or for what: the request's own card says that. */
const REQUEST_TITLES: Record<UserRequestSummary["kind"], string> = {
  credential: "Credential request",
  card: "Card awaiting your answer",
  shell: "Command waiting for you",
  "setup-approval": "Setup commands need approval",
};

/** Everything the summary itself settles: all but an agent's wait, which the registry details. */
function summarySources(issue: ObservedIssue): AlertSource[] {
  const { problem, failedTurns, failedTurnsSettled, requests, finished } = issue.items;
  const result: AlertSource[] = [];
  // The environment's own failure and a failed agent turn are separate
  // alerts: dismissing one never hides the other.
  if (problem)
    result.push(
      sourceFor(
        issue,
        "error",
        problem === "deletion" ? "Environment deletion failed" : "Environment error",
        { cause: problem },
      ),
    );
  // A session's unread marker can outlast a restart. Keep its occurrence
  // matched until the marker clears or another turn replaces it.
  for (const turn of failedTurns)
    result.push({
      ...sourceFor(issue, "error", unreadFailureWords(turn), {
        tabId: turn.tabId,
        failureAt: turn.at,
        failureSource: turn.source,
        cause: "turn",
        since: since(turn),
      }),
      settled: failedTurnsSettled,
    });
  for (const request of requests)
    result.push(
      sourceFor(issue, "question", REQUEST_TITLES[request.kind], {
        tabId: request.tabId,
        request: request.id,
        since: Date.parse(request.since ?? ""),
      }),
    );
  for (const work of finished)
    result.push(
      sourceFor(issue, "finished", unreadWords("agent_finished").title, {
        tabId: work.tabId,
        finishedAt: work.at,
        since: since(work),
      }),
    );
  return result;
}

/** Read only while the owner reports a wait. Registry reads are event-driven,
 * including a fresh read after a relay gap. The unread bell is only a hint
 * about which tab to open while the registry cannot name it. */
function QuestionObserver({ issue }: { issue: Issue }) {
  const { nodeId, environment } = issue;
  const { environmentId } = environment.ref;
  const registry = useAgentRegistryRead(
    environmentId,
    true,
    nodeId ? nodeAgentSummarySource(nodeId) : LOCAL_AGENT_SUMMARY_SOURCE,
    { includePending: true, mode: "alerts" },
  );
  useEffect(() => {
    const store = useAlertsStore.getState();
    const owns = (row: WindowAlert) =>
      row.nodeId === nodeId &&
      row.target.kind === "question" &&
      !row.target.request &&
      row.target.environmentId === environmentId;
    // The owner names each waiting tmux tab and when its prompt appeared, so
    // a replaced prompt is a new alert. The registry names native requests.
    const tmux = environment.waitingTmuxTabs ?? [];
    const tmuxTabs = new Set(tmux.map((tab) => tab.tabId));
    const entries =
      registry?.entries.filter(
        (entry) => entry.environmentId === environmentId && !tmuxTabs.has(entry.tabId),
      ) ?? [];
    const sources = [
      ...tmux.map((tab) =>
        sourceFor(issue, "question", "Waiting for your input", {
          tabId: tab.tabId,
          interactionId: `tmux:${tab.since}`,
          since: Date.parse(tab.since),
        }),
      ),
      ...entries.map((entry) =>
        sourceFor(
          issue,
          "question",
          entry.pending?.kind === "question"
            ? "Question awaiting an answer"
            : "Waiting for your input",
          {
            tabId: entry.tabId,
            interactionId: entry.pending?.interactionId,
            since: entry.pending?.since,
          },
        ),
      ),
    ];
    if (!sources.length) {
      if (store.rows.some((row) => row.active && owns(row))) return;
      // Until the registry names the tab, the bell's tab is only a guess: the
      // registry's answer replaces it rather than adding a second alert.
      const tab = environment.alertTabs?.findLast((tab) => tab.reason !== "agent_failed");
      store.reconcile(owns, [
        sourceFor(issue, "question", "Waiting for your input", {
          tabId: tab?.tabId,
          provisional: true,
          since: Date.parse(tab?.activityAt ?? environment.activityUpdatedAt ?? ""),
        }),
      ]);
      return;
    }
    store.reconcile(owns, sources);
  }, [nodeId, environment, environmentId, issue, registry]);
  return null;
}

function EnvironmentObserver({
  nodeId,
  issues,
  complete,
}: {
  nodeId: BackendId | null;
  issues: Issue[];
  complete: boolean;
}) {
  const observed = useMemo(
    () =>
      issues.map((issue) => ({ ...issue, items: environmentAttentionItems(issue.environment) })),
    [issues],
  );
  const pending = observed.filter((issue) => issue.items.waiting);
  useEffect(() => {
    const active = new Set(
      observed
        .filter((issue) => issue.items.waiting)
        .map((issue) => issue.environment.ref.environmentId),
    );
    const known = new Set(observed.map((issue) => issue.environment.ref.environmentId));
    useAlertsStore
      .getState()
      .reconcile(
        (row) =>
          row.nodeId === nodeId &&
          inEnvironment(row.target) &&
          (complete || known.has(row.target.environmentId)) &&
          (row.target.kind !== "question" ||
            !!row.target.request ||
            !active.has(row.target.environmentId)),
        observed.flatMap(summarySources),
      );
  }, [nodeId, observed, complete]);
  return pending.map((issue) => <QuestionObserver key={issue.environment.key} issue={issue} />);
}

/**
 * What has and has not been read, for the pane: an empty list means "nothing
 * waits" only once every source answered.
 */
function useAttentionReads(
  accountReads: Readonly<Record<string, AccountRead>>,
  automationReads: Readonly<Record<string, AccountRead>>,
  deletionReads: Readonly<Record<string, AccountRead>>,
  coordinatorReads: Readonly<Record<string, AccountRead>>,
  nodes: ReturnType<typeof useRemoteMachineViews>,
): void {
  const scope = useNodeScope();
  const api = useScopeBackend();
  const configFailed = useConfigStore((state) => !state.hasLoaded && state.error !== null);
  // Before the settings are known, this machine may still have some to read.
  const automationsWanted = useConfigStore((state) =>
    state.hasLoaded ? state.config.global.experimentalScheduling === true : state.error === null,
  );
  const setConfig = useConfigStore((state) => state.setConfig);
  const projects = useProjectStore((state) => state.projects);
  const projectsLoaded = useProjectStore((state) => state.hasLoaded);
  const projectsFailed = useProjectStore((state) => !state.hasLoaded && state.error !== null);
  const authoritative = useEnvironmentStore((state) => state.authoritativeProjectIds);
  const failedIds = useEnvironmentStore((state) => state.failedInitialProjectIds);
  const portalLoaded = usePortalState((state) => state.loaded);
  // `loaded` is also set by a read that failed.
  const portalFailed = usePortalState(
    (state) => state.loaded && !state.rosterKnown && !state.unsupported,
  );
  const reads = useMemo(() => {
    const environments = {
      loading: !portalLoaded,
      failed: [] as string[],
      partial: [] as string[],
    };
    const accounts = { loading: !portalLoaded, failed: [] as string[] };
    const failedOn = (held: Readonly<Record<string, AccountRead>>) =>
      Object.entries(held).flatMap(([key, read]) =>
        read !== "failed"
          ? []
          : [key ? (nodes.find((node) => node.backendId === key)?.name ?? key) : "this machine"],
      );
    // A machine with automations turned off has none to read, and says nothing here.
    const automations = {
      loading: automationsWanted && !automationReads[""],
      failed: failedOn(automationReads),
    };
    const deletions = { loading: !deletionReads[""], failed: failedOn(deletionReads) };
    const coordinators = { loading: !coordinatorReads[""], failed: failedOn(coordinatorReads) };
    const unavailable: UnavailableMachine[] = [];
    if (projectsFailed) environments.failed.push("this machine");
    else if (!projectsLoaded) environments.loading = true;
    for (const project of projects) {
      if (failedIds.has(project.id)) environments.failed.push(project.name);
      else if (!authoritative.has(project.id)) environments.loading = true;
    }
    if (portalFailed) {
      environments.failed.push("other machines");
      accounts.failed.push("other machines");
    }
    const account = (nodeId: BackendId | null, name: string) => {
      // No account can be checked before the platforms in use are known.
      const read = configFailed ? "failed" : accountReads[nodeId ?? ""];
      if (!read) accounts.loading = true;
      else if (read === "failed") accounts.failed.push(name);
    };
    account(null, "this machine");
    for (const node of nodes) {
      const starting =
        node.transport === "connecting" ||
        node.transport === "authenticating" ||
        (node.transport === "connected" && node.freshness === "initializing");
      if (starting && node.loadedAt === null) {
        environments.loading = true;
        accounts.loading = true;
        deletions.loading = true;
        coordinators.loading = true;
      } else if (
        node.transport !== "connected" ||
        node.freshness === "stale" ||
        node.freshness === "degraded"
      )
        unavailable.push({
          nodeId: node.backendId,
          name: node.name,
          disabled: node.transport === "disabled",
        });
      if (node.truncated) environments.partial.push(node.name);
      if (node.transport === "connected") {
        account(node.backendId, node.name);
        if (!deletionReads[node.backendId]) deletions.loading = true;
        if (!coordinatorReads[node.backendId]) coordinators.loading = true;
      }
    }
    return { environments, accounts, automations, deletions, coordinators, unavailable };
  }, [
    accountReads,
    automationReads,
    automationsWanted,
    deletionReads,
    coordinatorReads,
    configFailed,
    nodes,
    projects,
    projectsLoaded,
    projectsFailed,
    authoritative,
    failedIds,
    portalLoaded,
    portalFailed,
  ]);
  useEffect(() => useAlertsStore.getState().setReads(reads), [reads]);

  // Accounts are read again by their own observers, on the same revision.
  const retry = useAlertsStore((state) => state.retryRevision);
  const handled = useRef(retry);
  const { loadEnvironments } = useEnvironmentActions({ listenForRenameEvents: false });
  useEffect(() => {
    if (handled.current === retry) return;
    handled.current = retry;
    if (configFailed) void api.getConfig().then(setConfig, () => undefined);
    // The sidebar loads a new project's environments, but only while it is mounted.
    if (projectsFailed)
      void loadProjectsFromBackend(scope).then(() => {
        const { authoritativeProjectIds } = scope.store(environmentStore).getState();
        for (const { id } of scope.store(projectStore).getState().projects)
          if (!authoritativeProjectIds.has(id))
            void loadEnvironments(id, { silent: true, reconcileStatus: false });
      });
    for (const project of projects)
      if (failedIds.has(project.id))
        void loadEnvironments(project.id, { silent: true, reconcileStatus: false });
    if (portalFailed) void portalStore.refresh().catch(() => undefined);
  }, [
    retry,
    api,
    scope,
    configFailed,
    setConfig,
    projects,
    projectsFailed,
    failedIds,
    loadEnvironments,
    portalFailed,
  ]);
}

function withRead(
  held: Readonly<Record<string, AccountRead>>,
  nodeId: BackendId | null,
  read: AccountRead | null,
): Readonly<Record<string, AccountRead>> {
  const key = nodeId ?? "";
  if ((held[key] ?? null) === read) return held;
  const { [key]: _replaced, ...others } = held;
  return read ? { ...others, [key]: read } : others;
}

/** One window subscription, independent of selection, filters, drawer and panel. */
export function AlertObserver() {
  const scope = useNodeScope();
  const projects = useProjectStore((state) => state.projects);
  const loaded = useProjectStore((state) => state.hasLoaded && !state.isLoading);
  const environments = useEnvironmentStore((state) => state.environments);
  const authoritative = useEnvironmentStore((state) => state.authoritativeProjectIds);
  const nodes = useRemoteMachineViews();
  const [accountReads, setAccountReads] = useState<Readonly<Record<string, AccountRead>>>({});
  const onRead = useCallback<OnAccountRead>(
    (nodeId, read) => setAccountReads((held) => withRead(held, nodeId, read)),
    [],
  );
  const [automationReads, setAutomationReads] = useState<Readonly<Record<string, AccountRead>>>({});
  const onAutomationRead = useCallback<OnAutomationRead>(
    (nodeId, read) => setAutomationReads((held) => withRead(held, nodeId, read)),
    [],
  );
  const [deletionReads, setDeletionReads] = useState<Readonly<Record<string, AccountRead>>>({});
  const onDeletionRead = useCallback<OnUnfinishedDeletionRead>(
    (nodeId, read) => setDeletionReads((held) => withRead(held, nodeId, read)),
    [],
  );
  const [coordinatorReads, setCoordinatorReads] = useState<Readonly<Record<string, AccountRead>>>(
    {},
  );
  const onCoordinatorRead = useCallback<OnStoppedCoordinatorRead>(
    (nodeId, read) => setCoordinatorReads((held) => withRead(held, nodeId, read)),
    [],
  );
  useAttentionReads(accountReads, automationReads, deletionReads, coordinatorReads, nodes);
  const complete = loaded && projects.every((project) => authoritative.has(project.id));
  useEffect(() => subscribeAlertsAcrossWindows(), []);
  // A machine removed from the roster has no observer left to resolve its
  // alerts. A disconnected one is still listed (unavailable) and keeps them.
  const roster = usePortalState((state) => (state.rosterKnown ? state.nodes : null));
  useEffect(() => {
    if (!roster) return;
    const listed = new Set<string>(roster.map((node) => node.nodeId));
    useAlertsStore
      .getState()
      .reconcile((row) => row.nodeId !== null && !listed.has(row.nodeId), []);
  }, [roster]);
  const local = useMemo(() => {
    const names = new Map(projects.map((project) => [project.id, project.name]));
    return environments.flatMap((record) => {
      const project = names.get(record.projectId);
      if (!project || !authoritative.has(record.projectId)) return [];
      const environment = toNodeEnvironmentSummary(
        scope.nodeId,
        record as unknown as Record<string, unknown>,
      );
      return environment ? [{ nodeId: null, project, environment }] : [];
    });
  }, [scope, projects, environments, authoritative]);
  return (
    <>
      <LinkRepairedNotice />
      <AccountObserver nodeId={null} onRead={onRead} />
      <AutomationObserver nodeId={null} onRead={onAutomationRead} />
      <UnfinishedDeletionObserver nodeId={null} onRead={onDeletionRead} />
      <StoppedCoordinatorObserver nodeId={null} onRead={onCoordinatorRead} />
      <EnvironmentObserver nodeId={null} issues={local} complete={complete} />
      {nodes
        .filter((node) => node.transport === "connected")
        .map((node) => (
          <RemoteObserver
            key={node.backendId}
            node={node}
            onRead={onRead}
            onAutomationRead={onAutomationRead}
            onDeletionRead={onDeletionRead}
            onCoordinatorRead={onCoordinatorRead}
          />
        ))}
    </>
  );
}

function RemoteObserver({
  node,
  onRead,
  onAutomationRead,
  onDeletionRead,
  onCoordinatorRead,
}: {
  node: ReturnType<typeof useRemoteMachineViews>[number];
  onRead: OnAccountRead;
  onAutomationRead: OnAutomationRead;
  onDeletionRead: OnUnfinishedDeletionRead;
  onCoordinatorRead: OnStoppedCoordinatorRead;
}) {
  const issues = useMemo(
    () =>
      node.projects.flatMap((project) =>
        (node.environmentsByProject.get(project.ref.projectId) ?? []).map((environment) => ({
          nodeId: node.backendId,
          machine: node.name,
          project: project.name,
          environment,
        })),
      ),
    [node],
  );
  return (
    <>
      <AccountObserver nodeId={node.backendId} machine={node.name} onRead={onRead} />
      <AutomationObserver nodeId={node.backendId} machine={node.name} onRead={onAutomationRead} />
      <UnfinishedDeletionObserver
        nodeId={node.backendId}
        machine={node.name}
        onRead={onDeletionRead}
      />
      <StoppedCoordinatorObserver
        nodeId={node.backendId}
        machine={node.name}
        onRead={onCoordinatorRead}
      />
      {node.freshness === "current" && (
        <EnvironmentObserver nodeId={node.backendId} issues={issues} complete={!node.truncated} />
      )}
    </>
  );
}
