import type { EventSource } from "../types.js";
import { PullRequestsSource, type PullRequestsHost } from "./pull-requests.js";
import { TurnsSource, type TurnsHost } from "./turns.js";
import { WorkflowsSource, type WorkflowsHost } from "./workflows.js";

// Every event source. Its own entry point, imported only by the composition
// root: sources read other domains, which the engine must not depend on.

export interface EventSourcesHost {
  storage: TurnsHost["storage"] & PullRequestsHost["storage"] & WorkflowsHost["storage"];
  activity: TurnsHost["activity"];
  onActivity: TurnsHost["onActivity"];
  monitor: PullRequestsHost["monitor"];
  github: PullRequestsHost["github"];
}

/** Adding a source means adding it here, and nowhere else outside this folder. */
export function createEventSources(host: EventSourcesHost): EventSource[] {
  return [new TurnsSource(host), new PullRequestsSource(host), new WorkflowsSource(host)];
}
