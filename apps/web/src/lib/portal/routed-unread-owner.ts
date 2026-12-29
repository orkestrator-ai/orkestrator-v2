import type { BackendId } from "@orkestrator/protocol/federation";
import { createBuildPipelinesApi } from "@/lib/backend/build-pipelines";
import { createProjectsEnvironmentsApi } from "@/lib/backend/projects-environments";
import type { UnreadOwner } from "@/lib/unread-clearing";
import type { PortalStore } from "./portal-store";
import { routedBackendClient } from "./routed-backend-client";

/** The unread work of `backendId`'s environments, read and cleared through the command node. */
export function routedUnreadOwner(
  portal: Pick<PortalStore, "invokeOnNode">,
  backendId: BackendId,
): UnreadOwner {
  const client = routedBackendClient(portal, backendId);
  return {
    getEnvironment: createProjectsEnvironmentsApi(client).getEnvironment,
    setEnvironmentUnread: createBuildPipelinesApi(client).setEnvironmentUnread,
  };
}
