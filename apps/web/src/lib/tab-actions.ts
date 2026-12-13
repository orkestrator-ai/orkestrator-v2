import {
  reviewDigest,
  type TabActionKind,
  type TabActionSnapshot,
} from "@orkestrator/protocol/contract/domains/native-sessions";
import { backendForScope } from "./backend/scope-backend";
import type { NodeScope } from "./node-scope/node-scope";
import { requestPaneTabActivation } from "./pane-layout-authoritative";
import { createUuid } from "./uuid";
import { beginTabLaunch } from "./tab-launch";

type Api = ReturnType<ReturnType<typeof backendForScope>["tabActions"]>;
type Target = { environmentId: string; tabId: string };
type Admission = Target & { requestId: string; installationId: string; namespace: string };

async function submit(
  scope: NodeScope,
  target: Target,
  kind: TabActionKind,
  requestId: string,
  send: (api: Api, input: Admission) => Promise<TabActionSnapshot>,
) {
  const api = () => backendForScope(scope).tabActions();
  const query = { ...target, kind, requestId };
  const preview = await api().get_tab_action(query);
  const { installationId, namespace } = preview;
  let result: TabActionSnapshot;
  try {
    const pending = send(api(), { ...target, installationId, namespace, requestId });
    window.dispatchEvent(new Event("orkestrator-tab-action"));
    result = await pending;
  } catch (error) {
    if (preview.operation) throw error;
    result = await api().get_tab_action(query);
    if (!result.operation) throw error;
  } finally {
    window.dispatchEvent(new Event("orkestrator-tab-action"));
  }
  if (result.installationId !== installationId || !result.operation)
    throw new Error(
      "The action receipt is unavailable. Check the original machine before retrying.",
    );
  if (result.operation.actions.includes("refresh"))
    throw new Error("Work is still in progress on the original machine.");
  if (result.operation.state !== "succeeded")
    throw new Error(
      result.operation.actions.includes("review")
        ? "Work was not submitted. Review the current session."
        : "Submission could not be confirmed. Inspect the original tab before retrying.",
    );
  return result.operation.tabId;
}

export async function forkTab(
  scope: NodeScope,
  input: Target & { agent: string; sessionId: string; messageId?: string },
) {
  const { environmentId, tabId, agent, sessionId, messageId } = input;
  const destination = await submit(
    scope,
    { environmentId, tabId },
    "fork",
    createUuid(),
    (api, identity) => api.start_session_fork({ ...identity, agent, sessionId, messageId }),
  );
  requestPaneTabActivation(environmentId, destination, scope);
  return destination;
}

export async function reviewedPrompt(
  scope: NodeScope,
  input: Target & {
    agent: string;
    sessionId: string;
    message: { id: string };
    kind: "terminal-address" | "address" | "tmux-address" | "implement";
    implementation?: string;
  },
) {
  const { environmentId, tabId, kind, agent, sessionId, message, implementation } = input;
  return submit(scope, { environmentId, tabId }, kind, createUuid(), (api, identity) =>
    api.start_reviewed_prompt({
      ...identity,
      agent,
      sessionId,
      kind,
      messageId: message.id,
      reviewHash: reviewDigest(message),
      implementation,
    }),
  );
}

export async function submitTabLaunch(
  scope: NodeScope,
  input: Omit<Parameters<Api["start_tab_launch"]>[0], "namespace" | "installationId" | "requestId">,
) {
  const { environmentId, tabId } = input;
  return submit(scope, { environmentId, tabId }, "launch", tabId, (api, identity) =>
    api.start_tab_launch({ ...input, ...identity }),
  );
}
export async function launchTab(scope: NodeScope, input: Parameters<typeof submitTabLaunch>[1]) {
  const { environmentId, tabId } = input;
  const launch = beginTabLaunch(
    environmentId,
    { tabId, title: input.title ?? input.tabType, surface: "terminal" },
    scope,
  );
  try {
    const landed = await submitTabLaunch(scope, input);
    launch.settled(landed);
  } catch (error) {
    launch.failed();
    throw error;
  }
}
