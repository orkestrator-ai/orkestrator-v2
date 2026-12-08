/**
 * The authoritative resync of a node's projects and environments (plan item
 * 3004), registered on that node's store bindings (`store-resource-sync.ts`,
 * plan item 3014).
 *
 * Both stores are per node scope, so these registrations run on every scope:
 * each reads its own node and writes that node's stores. The live change
 * announcements also trigger reconciliation on leaf scopes, including scopes
 * warmed by a dialog with no mounted workspace.
 *
 * Kept out of `store-resource-sync.ts` so the store bindings stay a list of
 * registrations, and out of the store modules so a store does not import the
 * backend. It imports the framework's types only, so `store-resource-sync.ts`
 * can import it back without a cycle.
 */
import * as backend from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import { createProjectsEnvironmentsApi } from "@/lib/backend/projects-environments";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { noteAuthoritativeRead } from "@/lib/node-scope/snapshot-sync";
import {
  listPartRevisionFor,
  readListRows,
  recordListPart,
  listCacheClearEpoch,
  recordListRevision,
} from "@/lib/list-revisions";
import { listCacheOpening } from "@/lib/list-cache-opening";
import {
  UNKNOWN_LIST_REVISION,
  type ListRevisionKnowledge,
} from "@/lib/backend/projects-environments";
import type { Environment } from "@/types";
import type { StoreResourceHandlers, StoreResourceSyncContext } from "@/lib/store-resource-sync";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";

/** `scope`'s list reads; the command scope keeps the named exports suites mock. */
function listReads(scope: NodeScope) {
  return backendApiForScope<
    ReturnType<typeof createProjectsEnvironmentsApi>,
    | "getProjects"
    | "getProjectsConditional"
    | "getEnvironmentSnapshots"
    | "getEnvironmentSnapshotsConditional"
  >(scope, createProjectsEnvironmentsApi, backend);
}

function registerProjects(context: StoreResourceSyncContext): void {
  const projects = context.scope.store(projectStore);
  if (context.scope.role === "leaf") {
    context.onResourceChanged("project", () =>
      context.requestResync({ reason: "explicit", resources: new Set(["project", "environment"]) }),
    );
  }
  context.onResync("projects", async (pass) => {
    if (!pass.includes("project")) return;
    const projectsAtRequest = projects.getState().projects;
    const mutationVersion = projects.getState().getMutationVersion();
    const api = listReads(context.scope);
    // An injected reader (tests) reads in full; the node's own reads name the
    // revision of the rows held, so an unchanged list costs no body.
    const read = await readListRows(
      context.scope,
      "project",
      projectsAtRequest,
      context.options.getProjects
        ? { full: context.options.getProjects }
        : { full: () => api.getProjects(), conditional: api.getProjectsConditional },
      () => projects.getState().projects,
    );
    // A live refresh, local mutation, or newer manifest read may have
    // installed a newer collection while this request was in flight. Both
    // guards are needed: the mutation version covers optimistic writes,
    // while array identity orders concurrent authoritative reads.
    const accepted =
      read !== null &&
      !context.disposed() &&
      projects.getState().projects === projectsAtRequest &&
      projects.getState().applySnapshot(read.rows, mutationVersion);
    if (accepted) {
      recordListRevision(context.scope, "project", read.knowledge, projects.getState().projects);
    }
    if (!context.disposed() && !accepted) pass.requeue("project");
  });
}

function registerEnvironments(context: StoreResourceSyncContext): void {
  const environments = context.scope.store(environmentStore);
  const projects = context.scope.store(projectStore);
  if (context.scope.role === "leaf") {
    context.onResourceChanged("environment", () =>
      context.requestResync({ reason: "explicit", resources: new Set(["environment"]) }),
    );
  }
  context.onResync("environments", async (pass) => {
    if (!pass.includes("environment")) return;
    // A reload opening its sealed list cache fills the rows and revisions
    // this read names (bounded; at once when there is nothing to open).
    const opening = listCacheOpening(context.scope);
    if (opening) await opening;
    if (context.disposed()) return;
    const environmentsAtRequest = environments.getState().environments;
    // This phase runs after the project phase, so it sees projects added or
    // removed while the renderer was inactive. Install all project scopes
    // atomically: one failed read must not leave a half-new environment set.
    const projectIds = projects.getState().projects.map(({ id }) => id);
    const api = listReads(context.scope);
    // An injected reader (tests) reads in full. The node's own reads name the
    // revision each project's rows were read at while the store still holds
    // them, so a project whose environments did not change costs no body.
    const read = context.options.getEnvironmentSnapshots ?? api.getEnvironmentSnapshots;
    const conditional = context.options.getEnvironmentSnapshots
      ? undefined
      : api.getEnvironmentSnapshotsConditional;
    const readProject = async (
      projectId: string,
    ): Promise<{ rows: Environment[]; knowledge: ListRevisionKnowledge | null }> => {
      if (!conditional) return { rows: await read(projectId), knowledge: null };
      // Named only while the project's rows are the ones read at it: an
      // `unchanged` answer keeps that project's rows as they are.
      const held = environmentsAtRequest.filter(
        (environment) => environment.projectId === projectId,
      );
      const known = listPartRevisionFor(context.scope, "environment", projectId, held);
      const answer = await conditional(projectId, known ?? UNKNOWN_LIST_REVISION);
      if (answer.status === "changed") return { rows: answer.rows, knowledge: answer.knowledge };
      return {
        rows: held,
        knowledge: { generation: answer.generation, revision: answer.revision },
      };
    };
    const clearEpoch = listCacheClearEpoch(context.scope.nodeId);
    const results = await Promise.all(
      projectIds.map(async (projectId) => {
        try {
          return await readProject(projectId);
        } catch (error) {
          if (
            !context.disposed() &&
            projects.getState().projects.some(({ id }) => id === projectId)
          ) {
            environments.getState().markInitialProjectReadFailed(projectId);
          }
          throw error;
        }
      }),
    );
    const accepted =
      !context.disposed() && environments.getState().environments === environmentsAtRequest;
    if (accepted) {
      environments.getState().setEnvironments(
        results.flatMap(({ rows }) => rows),
        projectIds,
      );
      // Each project's rows as the store now holds them (an unchanged row
      // keeps its object), at the revision its read was answered at.
      const installed = environments.getState().environments;
      projectIds.forEach((projectId, index) => {
        recordListPart(
          context.scope,
          "environment",
          projectId,
          results[index]?.knowledge ?? null,
          installed.filter((environment) => environment.projectId === projectId),
          clearEpoch,
        );
      });
      // A scope painted from its local snapshot waits for this (plan item 4003).
      noteAuthoritativeRead(context.scope, "environment");
    } else if (!context.disposed()) {
      pass.requeue("environment");
    }
  });
}

/**
 * Plain frozen registrations, the shape `defineStoreResourceHandlers` makes:
 * calling it would import `store-resource-sync.ts`, which imports this module.
 */
export const projectResourceHandlers: StoreResourceHandlers = Object.freeze({
  name: "projects",
  runsOn: "every-scope",
  register: registerProjects,
});

export const environmentResourceHandlers: StoreResourceHandlers = Object.freeze({
  name: "environments",
  runsOn: "every-scope",
  register: registerEnvironments,
});
