import type { BackendId } from "@orkestrator/protocol/federation";
import { AlertsView } from "../../apps/web/src/components/files-panel/AlertsView";
import { FilesPanelHeader } from "../../apps/web/src/components/files-panel/FilesPanelHeader";
import { AlertsButton } from "../../apps/web/src/components/files-panel/LazyFilesPanel";
import {
  UNREAD_ATTENTION,
  useAlertsStore,
  type AlertSource,
  type AttentionReads,
} from "../../apps/web/src/stores/alertsStore";
import { useFilesPanelStore } from "../../apps/web/src/stores/filesPanelStore";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";

const leaf = "bk_mini" as BackendId;
const MINUTE = 60_000;
const ago = (minutes: number) => Date.now() - minutes * MINUTE;

function work(
  kind: "question" | "error" | "finished",
  title: string,
  project: string,
  environment: string,
  minutes: number,
  machine?: string,
  request?: string,
): AlertSource {
  return {
    nodeId: machine ? leaf : null,
    machine,
    title,
    subtitle: `${project} · ${environment}`,
    since: ago(minutes),
    target: {
      kind,
      projectId: project,
      environmentId: environment,
      tabId: "agent",
      // The owner's identity for the occurrence, as real alerts carry, so a
      // second visit in one browser profile finds the same alerts again.
      ...(request ? { request } : {}),
      ...(kind === "question" && !request ? { interactionId: `${environment}-request` } : {}),
      ...(kind === "error" ? { cause: "turn" as const, failureAt: `${environment}-failure` } : {}),
      ...(kind === "finished" ? { finishedAt: `${environment}-result` } : {}),
    },
  };
}

const SOURCES: AlertSource[] = [
  work("question", "Question awaiting an answer", "webapp", "sign-in-flow", 3),
  work("question", "Credential request", "webapp", "deps-upgrade", 8, undefined, "credential"),
  work("question", "Question awaiting an answer", "api", "rate-limits", 14, "Mac mini"),
  work("error", "Agent failed", "webapp", "flaky-ci", 21),
  work("error", "Agent failed", "api", "search-index", 32, "Mac mini"),
  {
    nodeId: leaf,
    machine: "Mac mini",
    title: "Sign in again",
    subtitle: "Codex · Work",
    since: ago(55),
    target: { kind: "account", platform: "codex", accountId: "work" },
  },
  {
    nodeId: null,
    title: "“Watch the release” was paused",
    subtitle: "Automation · webapp",
    since: ago(18),
    target: {
      kind: "automation",
      scheduleId: "sch_release",
      noticeId: "sch_release:1:0",
      notice: "paused",
      projectId: "webapp",
    },
  },
  {
    nodeId: null,
    title: "Not fully deleted: Permission denied",
    subtitle: "old-checkout · api · 1.4 GB left",
    since: ago(26),
    target: { kind: "deletion", environmentId: "old-checkout", failedAt: "old-checkout-failure" },
  },
  {
    nodeId: null,
    title: "Coordinator stopped: no new work",
    subtitle: "docs · woken 3 times",
    since: ago(12),
    target: { kind: "coordinator", projectId: "docs", stoppedAt: "docs-stop" },
  },
  work("finished", "Agent finished", "webapp", "billing-export", 5),
  work("finished", "Agent finished", "docs", "release-notes", 40, "Mac mini"),
];

const read = { loading: false, failed: [] };
const everyEnvironment = { ...read, partial: [] };
const READS: Record<string, AttentionReads> = {
  full: {
    environments: everyEnvironment,
    accounts: read,
    automations: read,
    deletions: read,
    coordinators: read,
    unavailable: [],
  },
  empty: {
    environments: everyEnvironment,
    accounts: read,
    automations: read,
    deletions: read,
    coordinators: read,
    unavailable: [],
  },
  loading: UNREAD_ATTENTION,
  failed: {
    environments: { loading: false, failed: ["webapp"], partial: [] },
    accounts: { loading: false, failed: ["this machine"] },
    automations: { loading: false, failed: ["this machine"] },
    deletions: { loading: false, failed: ["this machine"] },
    coordinators: { loading: false, failed: ["this machine"] },
    unavailable: [],
  },
  partial: {
    environments: { ...read, partial: ["Mac mini"] },
    accounts: read,
    automations: read,
    deletions: read,
    coordinators: read,
    unavailable: [],
  },
  unavailable: {
    environments: everyEnvironment,
    accounts: read,
    automations: read,
    deletions: read,
    coordinators: read,
    unavailable: [{ nodeId: leaf, name: "Mac mini", disabled: false }],
  },
};

const params = new URLSearchParams(window.location.search);
const state = params.get("state") ?? "full";

/**
 * Seeds the window's alerts for one reachable state. The rows go in through
 * the store's own `reconcile`, as `AlertObserver` puts them there, so counts,
 * sections and the title-bar button are the app's.
 */
export function installAlertsPaneFixture() {
  const alerts = useAlertsStore.getState();
  const listed = state === "full" || state === "unavailable" ? SOURCES : [];
  alerts.reconcile(() => true, listed);
  alerts.setReads(READS[state] ?? READS.full!);
  if (params.has("read"))
    for (const row of useAlertsStore.getState().rows)
      if (row.subtitle.startsWith("webapp")) alerts.markRead(row.id);
  appCommandStore(useFilesPanelStore.def).setState({ activeTab: "alerts" });
}

export function AlertsPaneFixture() {
  const width = Number(params.get("width") ?? 340);
  return (
    <div className="flex h-dvh flex-col bg-zinc-950 text-foreground">
      <div className="flex justify-end border-b border-border px-2 py-1">
        <AlertsButton />
      </div>
      <div
        data-testid="alerts-panel"
        className="ml-auto flex min-h-0 max-w-full flex-1 flex-col border-l border-border bg-zinc-900"
        style={{ width }}
      >
        <FilesPanelHeader onRefresh={() => {}} />
        <AlertsView />
      </div>
    </div>
  );
}
