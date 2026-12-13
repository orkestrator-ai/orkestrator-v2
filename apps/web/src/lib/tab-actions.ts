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

async function submit<R extends TabActionSnapshot = TabActionSnapshot>(
  scope: NodeScope,
  target: Target,
  kind: TabActionKind,
  requestId: string,
  send: (api: Api, input: Admission) => Promise<R>,
): Promise<{ tabId: string; result: R | TabActionSnapshot }> {
  const api = () => backendForScope(scope).tabActions();
  const query = { ...target, kind, requestId };
  const preview = await api().get_tab_action(query);
  const { installationId, namespace } = preview;
  let result: R | TabActionSnapshot;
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
  return { tabId: result.operation.tabId, result };
}

export async function forkTab(
  scope: NodeScope,
  input: Target & { agent: string; sessionId: string; messageId?: string },
) {
  const { environmentId, tabId, agent, sessionId, messageId } = input;
  const { tabId: destination, result } = await submit(
    scope,
    { environmentId, tabId },
    "fork",
    createUuid(),
    (api, identity) => api.start_session_fork({ ...identity, agent, sessionId, messageId }),
  );
  requestPaneTabActivation(environmentId, destination, scope);
  // Only the call that performed the fork receives the source prompt's text;
  // a replay or a receipt read after a lost answer carries none.
  const draft = "draft" in result && typeof result.draft === "string" ? result.draft : undefined;
  return { tabId: destination, draft };
}

export async function reviewedPrompt(
  scope: NodeScope,
  input: Target & {
    agent: string;
    sessionId: string;
    message: { id: string };
    kind: "address" | "tmux-address" | "implement";
    implementation?: string;
  },
) {
  const { environmentId, tabId, kind, agent, sessionId, message, implementation } = input;
  const { tabId: landed } = await submit(
    scope,
    { environmentId, tabId },
    kind,
    createUuid(),
    (api, identity) =>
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
  return landed;
}

export async function submitTabLaunch(
  scope: NodeScope,
  input: Omit<Parameters<Api["start_tab_launch"]>[0], "namespace" | "installationId" | "requestId">,
) {
  const { environmentId, tabId } = input;
  // Every launch is a new request. Reusing the tab id as the key would replay
  // the receipt of an earlier launch of a closed tab with the same id instead
  // of starting its process.
  const { tabId: landed } = await submit(
    scope,
    { environmentId, tabId },
    "launch",
    createUuid(),
    (api, identity) => api.start_tab_launch({ ...input, ...identity }),
  );
  return landed;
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
