/**
 * The small review dialogs for a coordinator's pending requests, as one
 * on-demand chunk: each is a few KB, too little for a request of its own.
 * `AgentsMdApprovalDialog` is larger than these together and loads by itself.
 */
export { DeletionRequestsDialog } from "./DeletionRequestsDialog";
export { MachineRestartApprovalDialog } from "./MachineRestartApprovalDialog";
export { ProjectHomeMessageApprovalDialog } from "./ProjectHomeMessageApprovalDialog";
export { RootChangesApprovalDialog } from "./RootChangesApprovalDialog";
export { WorkerQuestionApprovalDialog } from "./WorkerQuestionApprovalDialog";
