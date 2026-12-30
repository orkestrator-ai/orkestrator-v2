import type { AgentMailMessage } from "@orkestrator/protocol/agent-mail";
import { agentMailboxId } from "@orkestrator/protocol/agent-mail";
import { coordinatorRuntimeId, type CoordinatorSnapshot } from "@orkestrator/protocol/coordinator";
import { AgentMailBanner } from "../../apps/web/src/components/agent-mail/AgentMailBanner";
import { CoordinatorWorkerPrompts } from "../../apps/web/src/components/projects/CoordinatorWorkerPrompts";
import {
  FloatingNoticeAnchor,
  FloatingNoticeLayer,
  TRANSCRIPT_COLUMN_REM,
} from "../../apps/web/src/components/ui/floating-notice";
import { useAgentMailStore } from "../../apps/web/src/stores/agentMailStore";
import { useEnvironmentStore } from "../../apps/web/src/stores/environmentStore";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";
import type { Environment } from "../../apps/web/src/types";
import { TabBar, Transcript } from "./FloatingNoticesFixture";

/** A worker's message for the user, held for the coordinator while the worker's turn runs. */

const SEEN_KEY = "fixture-user-message-seen";
const conversation = {
  id: "main",
  title: "Coordinator",
  tabId: "coordinator-tab",
  role: "main",
};
const environmentId = coordinatorRuntimeId("workspace", conversation.id);
const mailboxId = agentMailboxId(environmentId, conversation.tabId);
const snapshot = {
  workspace: { id: "workspace", projectId: "project-1", conversations: [conversation] },
  workflows: [],
} as unknown as CoordinatorSnapshot;

const sent = (overrides: Partial<AgentMailMessage>): AgentMailMessage => ({
  version: 1,
  id: "approve",
  threadId: "approve",
  requestId: "approve",
  createdAt: "2026-12-29T23:52:52.000Z",
  from: {
    kind: "tab",
    projectId: "project-1",
    environmentId: "env-release",
    tabId: "tab-1",
    incarnationId: "incarnation",
    agent: "claude",
    title: "Claude 1",
  },
  toEnvironmentId: environmentId,
  toTabId: conversation.tabId,
  toIncarnationId: "incarnation",
  subject: "Approve the package publish",
  body: "The publish waits for your approval. The link expires in 3 minutes:\n\nhttps://registry.example.invalid/approve/7f3c2a",
  bodyBytes: 120,
  trust: "same-project",
  injectDepth: 0,
  threadDepth: 0,
  placement: "inject-held",
  placementReason: "delegation-running",
  needsUser: true,
  revision: 1,
  ...overrides,
});

const remote = sent({
  id: "sign-in",
  createdAt: "2026-12-29T23:51:10.000Z",
  subject: "Sign in to the registry",
  from: {
    kind: "node",
    role: "agent",
    projectId: "project-1",
    nodeId: "bk_leaf",
    nodeName: "Build box",
    environmentId: "env-leaf",
    environmentName: "docs-site",
    tabId: "tab-1",
    title: "Codex 1",
  },
  body: "I cannot sign in for you. Open [the sign-in page](https://registry.example.invalid/login).",
});

/** The backend's mailbox; what was dismissed survives a reload, as it does there. */
function mailbox() {
  const seen = JSON.parse(window.sessionStorage.getItem(SEEN_KEY) ?? "[]") as string[];
  const several = new URLSearchParams(window.location.search).has("several");
  const messages = (several ? [sent({}), remote] : [sent({})]).map((message) =>
    seen.includes(message.id) ? { ...message, userSeenAt: "2026-12-29T23:53:00.000Z" } : message,
  );
  return {
    messages,
    snapshot: {
      descriptor: {
        mailboxId,
        environmentId,
        tabId: conversation.tabId,
        injectPolicy: "idle",
        mutedInbound: false,
        capabilities: { canPull: true, canSend: true, canInject: true },
      },
      messages: messages.map(({ body: _body, ...summary }) => summary),
      total: messages.length,
      offset: 0,
      limit: 100,
      revision: 1,
    },
  };
}

function installFixture() {
  // Bodies stay unreadable until the spec says the backend answers again.
  const offline = () =>
    new URLSearchParams(window.location.search).has("fail") && !document.body.dataset.answers;
  window.orkestrator = {
    listen: () => () => undefined,
    invoke: async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      switch (command) {
        case "get_agent_mail_mailboxes":
          return { mailboxes: [mailbox().snapshot] } as T;
        case "get_agent_mail_mailbox":
          return mailbox().snapshot as T;
        case "get_agent_mail_message":
          if (offline()) throw new Error("The backend did not answer");
          return mailbox().messages.find(({ id }) => id === args?.messageId) as T;
        case "mark_agent_mail_seen": {
          const seen = JSON.parse(window.sessionStorage.getItem(SEEN_KEY) ?? "[]") as string[];
          window.sessionStorage.setItem(SEEN_KEY, JSON.stringify([...seen, args?.messageId]));
          return mailbox().messages.find(({ id }) => id === args?.messageId) as T;
        }
        case "open_in_browser":
          document.body.dataset.opened = String(args?.url);
          return undefined as T;
        default:
          return undefined as T;
      }
    },
  } as unknown as Window["orkestrator"];
  appCommandStore(useEnvironmentStore.def).setState({
    environments: [
      { id: "env-release", projectId: "project-1", name: "release-tools", order: 0 },
    ] as unknown as Environment[],
  });
  appCommandStore(useAgentMailStore.def).setState({
    summary: new Map([
      [
        mailboxId,
        {
          mailboxId,
          projectId: "project-1",
          environmentId,
          tabId: conversation.tabId,
          unreadCount: 1,
          userUnseenCount: 1,
          agentUnackedCount: 1,
          pendingInjectCount: 0,
          failedInjectCount: 0,
          attentionCount: mailbox().messages.filter(({ userSeenAt }) => !userSeenAt).length,
          revision: 1,
        },
      ],
    ]),
    refreshSummary: async () => undefined,
  });
}

installFixture();

export function CoordinatorUserMessageFixture() {
  return (
    <main className="flex h-dvh flex-col bg-background text-foreground">
      <FloatingNoticeLayer anchor={false}>
        <CoordinatorWorkerPrompts snapshot={snapshot} />
        <div className="relative flex min-h-0 flex-1 flex-col">
          <FloatingNoticeAnchor className="top-12 right-3" />
          <TabBar title="Coordinator" />
          <div className="relative flex min-h-0 flex-1 flex-col">
            <FloatingNoticeLayer independent hostsOuterNotices columnRem={TRANSCRIPT_COLUMN_REM}>
              <AgentMailBanner environmentId={environmentId} tabId={conversation.tabId} />
              <Transcript />
            </FloatingNoticeLayer>
          </div>
        </div>
      </FloatingNoticeLayer>
    </main>
  );
}
