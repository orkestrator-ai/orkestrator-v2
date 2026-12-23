import { AUTOMATION_LIMITS, type AutomationChoice } from "@orkestrator/protocol/automation-events";
import type { ResourceChange, ResourceKind } from "@orkestrator/protocol/resource-events";
import type { Environment, Project } from "../../models.js";
import type { ResourceChangeListener } from "../../storage/index.js";

/** What every source needs to say where something happened. */

export interface PlacesHost {
  loadEnvironments(): Promise<Environment[]>;
  loadProjects(): Promise<Project[]>;
}

export interface ChangesHost {
  addResourceChangeListener(listener: ResourceChangeListener): () => void;
}

/** Values offered for one field; a longer list is not a choice any more. */
const MAX_CHOICES = 200;

export const environmentField = {
  name: "environment",
  label: "Environment",
  description: "The environment it happened in",
  lookup: true,
  identifies: true,
} as const;

export const projectField = {
  name: "project",
  label: "Project",
  description: "The project it belongs to",
  lookup: true,
  scope: "project",
} as const;

/** A name someone in Orkestrator chose, on one short line. */
export function shortName(name: string, max = 60): string {
  const line = name.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function offered(choices: AutomationChoice[]): AutomationChoice[] {
  return choices.slice(0, MAX_CHOICES).map((choice) => ({
    value: choice.value,
    label: shortName(choice.label, AUTOMATION_LIMITS.labelMaxChars),
    ...(choice.detail ? { detail: shortName(choice.detail, AUTOMATION_LIMITS.labelMaxChars) } : {}),
  }));
}

export async function projectNames(host: PlacesHost): Promise<Map<string, string>> {
  return new Map((await host.loadProjects()).map((project) => [project.id, project.name]));
}

/** Whether something of `projectId` may be named to whoever `filter` stands for. */
export const isWithin = (filter: { projectId?: string }, projectId: string) =>
  !filter.projectId || filter.projectId === projectId;

/** The latest of some recorded times; what is not a time is left out. */
export function latestTime(values: readonly unknown[]): string | undefined {
  const times = values.flatMap((value) =>
    typeof value === "string" && Number.isFinite(Date.parse(value)) ? [Date.parse(value)] : [],
  );
  return times.length > 0 ? new Date(Math.max(...times)).toISOString() : undefined;
}

/** Newest first, optionally one project's. */
export async function environmentsOf(
  host: PlacesHost,
  filter: { projectId?: string },
): Promise<Environment[]> {
  return (await host.loadEnvironments())
    .filter((item) => isWithin(filter, item.projectId))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

/** The answers every source gives about {@link environmentField} and {@link projectField}. */
export const places = {
  async choices(
    host: PlacesHost,
    field: string,
    filter: { projectId?: string },
  ): Promise<AutomationChoice[] | null> {
    const projects = await projectNames(host);
    if (field === projectField.name) {
      return offered(
        [...projects]
          .filter(([id]) => !filter.projectId || id === filter.projectId)
          .map(([value, label]) => ({ value, label })),
      );
    }
    if (field !== environmentField.name) return null;
    return offered(
      (await environmentsOf(host, filter)).map((item) => ({
        value: item.id,
        label: item.name,
        detail: projects.get(item.projectId) ?? "",
      })),
    );
  },

  async label(
    host: PlacesHost,
    field: string,
    value: string,
    filter: { projectId?: string },
  ): Promise<string | null> {
    if (field === projectField.name) {
      return isWithin(filter, value) ? ((await projectNames(host)).get(value) ?? null) : null;
    }
    if (field !== environmentField.name) return null;
    const found = (await environmentsOf(host, filter)).find((item) => item.id === value);
    return found ? shortName(found.name) : null;
  },

  async exists(
    host: PlacesHost,
    field: string,
    value: string,
    filter: { projectId?: string },
  ): Promise<boolean | null> {
    if (field === projectField.name) {
      return isWithin(filter, value) && (await projectNames(host)).has(value);
    }
    if (field !== environmentField.name) return null;
    return (await environmentsOf(host, filter)).some((item) => item.id === value);
  },
};

/** Calls `changed` when one of `kinds` changes. */
export function onChange(
  host: ChangesHost,
  kinds: readonly ResourceKind[],
  changed: () => void,
): () => void {
  const wanted = new Set<ResourceChange["resource"]>(kinds);
  return host.addResourceChangeListener((change) => {
    if (wanted.has(change.resource)) changed();
  });
}
