import { useCallback, useEffect, useMemo, useState } from "react";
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
  toNodeEnvironmentSummary,
  type NodeEnvironmentSummary,
} from "@orkestrator/protocol/node-summaries";
import { LOCAL_AGENT_SUMMARY_SOURCE } from "@/components/environments/EnvironmentAgentSummary";
import { useAgentRegistryRead } from "@/components/environments/useAgentRegistryRead";
import { useRemoteMachineViews } from "@/components/federation/useMachineViews";
import { usePortalState } from "@/components/federation/FederationProvider";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { nodeAgentSummarySource } from "@/lib/federation/node-environment-reads";
import { subscribeCommandNodeEvents, subscribeNodeEvents } from "@/lib/federation/node-events";
import { useNodeScope } from "@/lib/node-scope/providers";
import { useAlertsStore, type AlertSource, type WindowAlert } from "@/stores/alertsStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useProjectStore } from "@/stores/projectStore";
import { useConfigStore } from "@/stores/configStore";

interface Owner {
  nodeId: BackendId | null;
  machine?: string;
}

function AccountObserver({ nodeId, machine, onReady }: Owner & { onReady?: () => void }) {
  const api = useScopeBackend();
  const enabled = useConfigStore((state) => state.config.global.enabledAgentPlatforms);
  const loaded = useConfigStore((state) => state.hasLoaded);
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
          const host = rows.find((account) => account.isDefault && account.isActive);
          if (host && host.signedIn === false && !selected)
            return update(platform, missing, host.id);
          if (host && host.signedIn === false && selected?.includes(platform)) {
            // Settings also knows about logins supplied via the environment.
            const status = await api.getAgentSignInStatus(platform, target).catch(() => undefined);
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
        if (status.state === "signed-in") update(platform, []);
        if (["signed-out", "needs-auth", "expired"].includes(status.state)) {
          update(platform, [{ id: "host", label: status.account?.label ?? "Host account" }]);
        }
      };
      // A failed status read is not evidence of sign-in or sign-out, and
      // should not prevent a different provider's update reaching the list.
      await Promise.allSettled(AGENT_PLATFORMS.map(readPlatform));
      if (valid()) onReady?.();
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
    window.addEventListener("focus", refresh);
    return () => {
      stopped = true;
      stop();
      window.removeEventListener("focus", refresh);
    };
  }, [api, enabled, loaded, nodeId, machine, onReady]);
  return null;
}

interface Issue extends Owner {
  environment: NodeEnvironmentSummary;
  project: string;
}

function sourceFor(
  { environment, project, nodeId, machine }: Issue,
  kind: "error" | "question",
  title: string,
  details: { tabId?: string; interactionId?: string; failureAt?: string; since?: number } = {},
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
    },
  };
}

function errors(issue: Issue): AlertSource[] {
  const env = issue.environment;
  const result: AlertSource[] = [];
  if (env.status === "error" || env.lifecycleFailed || env.deleteFailure)
    result.push(
      sourceFor(
        issue,
        "error",
        env.deleteFailure ? "Environment deletion failed" : "Environment error",
      ),
    );
  const failed = env.alertTabs?.filter((tab) => tab.reason === "agent_failed");
  if (failed?.length || env.unreadReason === "agent_failed") {
    // A session's unread marker can outlast a restart. Keep its occurrence
    // matched until the marker clears or another turn replaces it.
    for (const tab of failed?.length ? failed : [undefined]) {
      if (!tab && result.length) continue;
      result.push({
        ...sourceFor(issue, "error", "Agent turn failed", {
          tabId: tab?.tabId,
          failureAt: tab?.activityAt,
          since: Date.parse(tab?.activityAt ?? ""),
        }),
        settled: env.status !== "running",
      });
    }
  }
  return result;
}

function waiting(env: NodeEnvironmentSummary) {
  return (
    env.status === "running" && (env.activity === "waiting" || env.hasWaitingNativeTab === true)
  );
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
      row.target.environmentId === environmentId;
    const entries = registry?.entries.filter((entry) => entry.environmentId === environmentId);
    if (!entries?.length) {
      if (store.rows.some((row) => row.active && owns(row))) return;
      const tab = environment.alertTabs?.findLast((tab) => tab.reason !== "agent_failed");
      store.reconcile(owns, [
        sourceFor(issue, "question", "Waiting for your input", {
          tabId: tab?.tabId,
          since: Date.parse(tab?.activityAt ?? environment.activityUpdatedAt ?? ""),
        }),
      ]);
      return;
    }
    const sources = entries.map((entry) =>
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
    );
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
  const pending = issues.filter((issue) => waiting(issue.environment));
  useEffect(() => {
    const active = new Set(
      issues
        .filter((issue) => waiting(issue.environment))
        .map((issue) => issue.environment.ref.environmentId),
    );
    const known = new Set(issues.map((issue) => issue.environment.ref.environmentId));
    useAlertsStore
      .getState()
      .reconcile(
        (row) =>
          row.nodeId === nodeId &&
          row.target.kind !== "account" &&
          (complete || known.has(row.target.environmentId)) &&
          (row.target.kind === "error" || !active.has(row.target.environmentId)),
        issues.flatMap(errors),
      );
  }, [nodeId, issues, complete]);
  return pending.map((issue) => <QuestionObserver key={issue.environment.key} issue={issue} />);
}

/** One window subscription, independent of selection, filters, drawer and panel. */
export function AlertObserver() {
  const scope = useNodeScope();
  const projects = useProjectStore((state) => state.projects);
  const loaded = useProjectStore((state) => state.hasLoaded && !state.isLoading);
  const environments = useEnvironmentStore((state) => state.environments);
  const authoritative = useEnvironmentStore((state) => state.authoritativeProjectIds);
  const nodes = useRemoteMachineViews();
  const portalLoaded = usePortalState((state) => state.loaded);
  const [accountsReady, setAccountsReady] = useState(false);
  const onReady = useCallback(() => setAccountsReady(true), []);
  const complete = loaded && projects.every((project) => authoritative.has(project.id));
  useEffect(() => {
    if (complete && accountsReady && portalLoaded) useAlertsStore.getState().setReady();
  }, [complete, accountsReady, portalLoaded]);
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
      <AccountObserver nodeId={null} onReady={onReady} />
      <EnvironmentObserver nodeId={null} issues={local} complete={complete} />
      {nodes
        .filter((node) => node.transport === "connected")
        .map((node) => (
          <RemoteObserver key={node.backendId} node={node} />
        ))}
    </>
  );
}

function RemoteObserver({ node }: { node: ReturnType<typeof useRemoteMachineViews>[number] }) {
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
      <AccountObserver nodeId={node.backendId} machine={node.name} />
      {node.freshness === "current" && (
        <EnvironmentObserver nodeId={node.backendId} issues={issues} complete={!node.truncated} />
      )}
    </>
  );
}
