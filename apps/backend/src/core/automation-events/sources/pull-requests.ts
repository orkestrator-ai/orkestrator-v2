import type { AutomationEvent, AutomationEventType } from "@orkestrator/protocol/automation-events";
import {
  gitHubPullRequestKey,
  gitHubPullRequestUrl,
  parseGitHubPullRequestLink,
  type GitHubPullRequestDetail,
  type GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import type { PrMonitorEnvironmentState } from "@orkestrator/protocol/pr-monitor";
import { isPrMonitorPolled } from "@orkestrator/protocol/pr-merge-readiness";
import { failedCheckLines } from "../../check-fix/index.js";
import {
  prChecks,
  prCondition,
  prReadingFrom,
  type CoordinatorPrHealth,
} from "../../coordinator/index.js";
import { lastActiveAgentTab, type FailedCheckReport } from "../../git/index.js";
import type { Environment, PersistedNativeAgentSession } from "../../models.js";
import type { BuildPipelineStanding } from "../../storage/index.js";
import type {
  EventDetails,
  EventReading,
  EventSource,
  ReadContext,
  ReadingEvent,
  SubjectMemory,
} from "../types.js";
import {
  environmentField,
  environmentsOf,
  offered,
  onChange,
  places,
  projectField,
  shortName,
  type ChangesHost,
  type PlacesHost,
} from "./shared.js";

/**
 * Pull requests linked to an environment, as the pull request monitor last
 * read them. This never asks GitHub for a pull request's state itself, so an
 * automation is no faster than the monitor's own polling.
 *
 * The state is judged by `prCondition`, which coordinators use for the same
 * pull requests. While a build pipeline or a Resolve tab is working on one,
 * its problems are held back: whoever is working on it already knows.
 */

export interface PullRequestsHost {
  storage: PlacesHost &
    ChangesHost & {
      listNativeAgentSessions(): Promise<PersistedNativeAgentSession[]>;
      listBuildPipelineStates(): Promise<BuildPipelineStanding[]>;
    };
  monitor: {
    announcedStates(): ReadonlyMap<string, PrMonitorEnvironmentState>;
    relayedHealth(
      environment: Environment,
      announced: ReadonlyMap<string, PrMonitorEnvironmentState>,
    ): CoordinatorPrHealth;
    onEvent(listener: () => void): () => void;
  };
  /** GitHub reads, made only to deliver the failed part of the logs. */
  github: {
    token(): Promise<string>;
    pullRequest(token: string, ref: GitHubPullRequestRef): Promise<GitHubPullRequestDetail>;
    failedChecks(
      token: string,
      ref: GitHubPullRequestRef,
      detail: GitHubPullRequestDetail,
    ): Promise<FailedCheckReport[]>;
  };
}

const pullRequestField = {
  name: "pullRequest",
  label: "Pull request",
  description: "One pull request, by its GitHub address",
  lookup: true,
  identifies: true,
} as const;

const shared = {
  area: "pull-requests",
  areaLabel: "Pull requests",
  about: "pull request",
  fields: [pullRequestField, projectField, environmentField],
  targets: [
    {
      role: "opener",
      label: "The tab that opened it",
      description: "The agent tab that was working when the pull request appeared",
    },
  ],
  timing:
    "GitHub is still asked every so often, so this can come minutes later. An automation does not make it faster. Only pull requests of environments on this machine are followed.",
};

const NAMES = {
  opened: "pr.opened",
  "checks-failed": "pr.checks-failed",
  conflicts: "pr.conflicts",
  ready: "pr.ready",
  merged: "pr.merged",
  closed: "pr.closed",
} as const;

const TYPES: AutomationEventType[] = [
  {
    ...shared,
    name: "pr.opened",
    label: "Pull request opened",
    description: "A pull request was opened for an environment, or opened again",
    signal: "neutral",
    check: "It is open",
  },
  {
    ...shared,
    name: "pr.checks-failed",
    label: "Checks failed",
    description:
      "A required check failed on its newest commit. When GitHub does not say which checks are required, any failed check counts",
    signal: "problem",
    check: "A required check is failing now",
    outsideText: "Names and summaries of the failed checks, and the failed part of their logs",
  },
  {
    ...shared,
    name: "pr.conflicts",
    label: "Merge conflicts",
    description: "It conflicts with its base branch",
    signal: "problem",
    check: "It conflicts now",
  },
  {
    ...shared,
    name: "pr.ready",
    label: "Ready to merge",
    description: "Its checks passed and nothing on GitHub blocks merging it",
    signal: "progress",
    check: "It is ready to merge now",
  },
  {
    ...shared,
    name: "pr.merged",
    label: "Pull request merged",
    description: "It was merged",
    signal: "progress",
    check: "It is merged",
  },
  {
    ...shared,
    name: "pr.closed",
    label: "Closed without merging",
    description: "It was closed without being merged",
    signal: "neutral",
    check: "It is closed and not merged",
  },
];

/** States that a new commit makes new again, and how each is told. */
const HEAD_STATES = {
  "checks-failed": "has failing required checks",
  conflicts: "conflicts with its base branch",
  ready: "is ready to merge",
} as const;
type HeadState = keyof typeof HEAD_STATES;

/** One failed read is ordinary; the monitor tries again by itself. */
const UNREADABLE_AFTER_ERRORS = 2;

interface Linked {
  ref: GitHubPullRequestRef;
  environments: Environment[];
}

function refOf(environment: Environment): GitHubPullRequestRef | null {
  const parsed = environment.prUrl ? parseGitHubPullRequestLink(environment.prUrl) : null;
  return parsed && { owner: parsed.owner, repo: parsed.repo, number: parsed.number };
}

const shortRef = (ref: GitHubPullRequestRef) => `${ref.owner}/${ref.repo}#${ref.number}`;

export class PullRequestsSource implements EventSource {
  readonly id = "pull-requests";
  readonly types = TYPES;

  constructor(private readonly host: PullRequestsHost) {}

  watch(changed: () => void): () => void {
    const stops = [
      this.host.monitor.onEvent(changed),
      onChange(this.host.storage, ["environment", "build-pipeline"], changed),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }

  async read(context: ReadContext) {
    const [linked, sessions, builds] = await Promise.all([
      this.linked(),
      this.host.storage.listNativeAgentSessions(),
      this.host.storage.listBuildPipelineStates(),
    ]);
    const announced = this.host.monitor.announcedStates();
    const working = new Set(
      builds.filter((item) => item.working).map((item) => item.environmentId),
    );
    return {
      readings: [...linked].map(([subject, item]) =>
        this.readOne(subject, item, context.previous(subject), { sessions, announced, working }),
      ),
    };
  }

  private readOne(
    subject: string,
    { ref, environments }: Linked,
    previous: SubjectMemory | null,
    now: {
      sessions: readonly PersistedNativeAgentSession[];
      announced: ReadonlyMap<string, PrMonitorEnvironmentState>;
      working: ReadonlySet<string>;
    },
  ): EventReading {
    const environment = this.home(environments, previous);
    const state = now.announced.get(environment.id);
    const pr = prReadingFrom(
      environment as unknown as Record<string, unknown>,
      this.host.monitor.relayedHealth(environment, now.announced),
    );
    const condition = prCondition(pr);
    // Kept across a restart, when the monitor has not answered yet.
    const head = state?.headSha ?? state?.detectedHeadSha ?? previous?.memory.head ?? "";
    const opener =
      environment.prOpenedByTab ??
      (previous?.memory.home === environment.id ? previous.memory.opener : undefined) ??
      lastActiveAgentTab(now.sessions, environment.id) ??
      "";
    const url = gitHubPullRequestUrl(ref);
    const checks = prChecks(pr.checkSummary);
    const base = {
      subject,
      projectId: environment.projectId,
      environmentId: environment.id,
      facts: { pullRequest: url, project: environment.projectId, environment: environment.id },
      state: [condition, head, checks?.passed, checks?.failed, checks?.pending].join(":"),
      memory: { home: environment.id, opener, head },
    };
    if (condition === "merged" || condition === "closed") {
      const summary = `${shortRef(ref)} was ${condition === "merged" ? "merged" : "closed without merging"}`;
      return { ...base, events: [{ type: NAMES[condition], key: condition, summary }] };
    }
    if (pr.prState !== "open") return { ...base, events: [], deferred: true };
    if (!isPrMonitorPolled(environment.environmentType, environment.status)) {
      return {
        ...base,
        events: [],
        unreadable: "Its environment is stopped, so the pull request is not being checked",
      };
    }
    if ((state?.consecutiveErrors ?? 0) >= UNREADABLE_AFTER_ERRORS) {
      return { ...base, events: [], unreadable: "GitHub could not be read for this pull request" };
    }
    const handled = environments.some(
      (item) => now.working.has(item.id) || Boolean(item.prRecheckAfterAgentCompletionArmedAt),
    );
    const events: ReadingEvent[] = [
      { type: NAMES.opened, key: "open", summary: `${shortRef(ref)} is open` },
    ];
    for (const known of Object.keys(HEAD_STATES) as HeadState[]) {
      const told = previous?.keys[NAMES[known]];
      const summary = `${shortRef(ref)} ${HEAD_STATES[known]}`;
      if (condition === known) {
        const key = `${known}:${head}`;
        if (known === "ready" || !handled || told === key) {
          events.push({ type: NAMES[known], key, summary });
        }
      } else if (told && condition === "unknown") {
        // GitHub has not said yet: neither over nor new.
        events.push({ type: NAMES[known], key: told, summary });
      }
    }
    return { ...base, events };
  }

  /** The environment a pull request belongs to when several are linked to it. */
  private home(environments: Environment[], previous: SubjectMemory | null): Environment {
    return (
      environments.find((item) => item.id === previous?.memory.home) ??
      environments.find((item) => item.prOpenedByTab) ??
      environments[0]!
    );
  }

  /** Every linked pull request, with its environments oldest first. */
  private async linked(filter: { projectId?: string } = {}): Promise<Map<string, Linked>> {
    const found = new Map<string, Linked>();
    for (const environment of (await environmentsOf(this.host.storage, filter)).reverse()) {
      const ref = refOf(environment);
      if (!ref) continue;
      const key = gitHubPullRequestKey(ref);
      const entry = found.get(key) ?? { ref, environments: [] };
      entry.environments.push(environment);
      found.set(key, entry);
    }
    return found;
  }

  async choices(field: string, filter: { projectId?: string }) {
    if (field !== pullRequestField.name) {
      return (await places.choices(this.host.storage, field, filter)) ?? [];
    }
    const open = [...(await this.linked(filter)).values()].reverse();
    return offered(
      open
        .filter((item) => item.environments.some((environment) => environment.prState === "open"))
        .map(({ ref, environments }) => ({
          value: gitHubPullRequestUrl(ref),
          label: `${shortRef(ref)} · ${shortName(environments[0]!.name)}`,
        })),
    );
  }

  async label(field: string, value: string): Promise<string | null> {
    if (field !== pullRequestField.name) return places.label(this.host.storage, field, value);
    const ref = parseGitHubPullRequestLink(value);
    return ref ? shortRef(ref) : null;
  }

  async exists(field: string, value: string): Promise<boolean | null> {
    if (field !== pullRequestField.name) return places.exists(this.host.storage, field, value);
    return [...(await this.linked()).values()].some(
      ({ ref }) => gitHubPullRequestUrl(ref) === value,
    );
  }

  async resolveTarget(
    _event: AutomationEvent,
    _role: string,
    memory: Readonly<Record<string, string>>,
  ) {
    return memory.home && memory.opener
      ? { environmentId: memory.home, tabId: memory.opener }
      : null;
  }

  /** The failed checks of the newest commit, read as they are delivered. */
  async details(event: AutomationEvent, maxChars: number): Promise<EventDetails | null> {
    if (event.type !== NAMES["checks-failed"]) return null;
    const ref = parseGitHubPullRequestLink(event.facts.pullRequest ?? "");
    if (!ref) return null;
    const token = await this.host.github.token();
    const detail = await this.host.github.pullRequest(token, ref);
    const reports = await this.host.github.failedChecks(token, ref, detail);
    if (reports.length === 0) return null;
    return {
      title: `Failed checks (${reports.length})`,
      text: failedCheckLines(reports, {
        logChars: Math.floor(maxChars * 0.7),
        detailChars: Math.floor(maxChars * 0.25),
      })
        .join("\n")
        .trim()
        .slice(0, maxChars),
    };
  }
}
