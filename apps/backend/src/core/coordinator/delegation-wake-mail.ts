import type { AgentMailNotice } from "@orkestrator/protocol/agent-mail";
import type {
  CoordinatorDelegation,
  CoordinatorWorkflowAssociation,
} from "@orkestrator/protocol/coordinator";

/** What a coordinator is told when waking it for a finished worker kept failing. */
export function retiredWakeMail(
  association: CoordinatorWorkflowAssociation,
  delegation: CoordinatorDelegation,
  attempts: number,
  kind: string,
): { message: { requestId: string; subject: string; body: string }; notice: AgentMailNotice } {
  const { resourceId, nodeId } = association;
  const { state, workerTabId } = delegation;
  const dropped = delegation.refusedReports?.length ?? 0;
  const tabArgs = `{ ${nodeId ? `"nodeId": "${nodeId}", ` : ""}"environmentId": "${resourceId}", "tabId": "${workerTabId}" }`;
  return {
    message: {
      requestId: `delegation-wake-failed-${association.id}`,
      subject: `Worker ${resourceId} ${state}: wake failed`,
      body:
        `Worker environment ${resourceId} (tab ${workerTabId}) ended its delegation as ${state}, but waking you for it failed ${attempts} times (${kind}), so it will not be tried again. ` +
        `A report it sent, if any, is released as ordinary mail. ` +
        (dropped > 0
          ? `${dropped === 1 ? "One report" : `${dropped} reports`} it sent while mail was full could not be delivered and will not arrive; its transcript has the text. `
          : "") +
        `Read its state yourself before relying on it.` +
        `\n\nRead more: \`get_tab_transcript ${tabArgs}\`, \`get_tab_state ${tabArgs}\`.`,
    },
    notice: {
      resource: {
        kind: "agent-tab",
        id: workerTabId,
        environmentId: resourceId,
        tabId: workerTabId,
        ...(nodeId ? { nodeId } : {}),
        label: resourceId,
      },
      state,
      tone: "failure",
    },
  };
}
