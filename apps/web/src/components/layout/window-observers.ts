/**
 * Window-level observers and notices the App mounts just after first paint.
 * They always load together, so they are one module and one request.
 * `NodeActionRequestsDialog` stays out: it brings the action request watcher,
 * and a failed load of that must not take the remote shell approval with it.
 */
export { AgentMailFullNotice } from "@/components/agent-mail/AgentMailFullNotice";
export { BackendVersionReminder } from "@/components/BackendVersionReminder";
export { LazyArtifactLiveHost } from "@/components/chat/rich/LazyArtifactLiveHost";
export { ContainerHostReachabilityNotice } from "@/components/docker/ContainerHostReachabilityNotice";
export { CoordinatorAccountSwitchNotices } from "@/components/federation/CoordinatorAccountSwitchNotices";
export { RemoteShellApprovalDialog } from "@/components/federation/RemoteShellApprovalDialog";
export { HostUpdateBanner } from "@/components/HostUpdateBanner";
export { NodeSshPromptDialog } from "@/components/settings/machines/NodeSshPromptDialog";
export { AlertObserver } from "./AlertObserver";
