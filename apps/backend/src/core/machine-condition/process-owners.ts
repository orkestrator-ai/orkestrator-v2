import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ProcessOwner } from "@orkestrator/protocol/contract/domains/nodes";
import { MACHINE_CONDITION_BOUNDS } from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";
import { normalizeRuntimeProfileId } from "@orkestrator/protocol/node/runtime-profile-status";
import {
  environmentRootPids,
  mapWithConcurrency,
  type ProcessUsageEnvironment,
} from "../environments/process-usage.js";

/** What is known about one process. Used here only; never part of an answer. */
export interface ProcessFacts {
  cwd?: string | null;
  executable?: string | null;
  args?: readonly string[];
  /** The container it runs in, from its control group. */
  containerId?: string | null;
  /** `ORKESTRATOR_ENVIRONMENT_ID`, which every process of a local environment inherits. */
  environmentId?: string | null;
}

export interface OwnerSources {
  environments: readonly ProcessUsageEnvironment[];
  /** Folders that hold worktrees, those of another Orkestrator on this machine included. */
  worktreeRoots: readonly string[];
  /** The folder of development and test profiles; each has its own subfolder. */
  profilesFolder: string | null;
  /** The environment a container was made for, when it is one of Orkestrator's. */
  containerEnvironment?: (
    containerId: string,
  ) => Promise<{ environmentId: string; ours: boolean } | null>;
}

/** A default worktree folder ends in its date, time and the start of its environment's id. */
const WORKTREE_NAME = /-\d{8}-\d{6}-([0-9a-f]{12})$/;
const MAX_PROFILES = 200;
const MAX_ROOTS = 8;
const MAX_WORKTREES = 1_000;

/**
 * An environment's id, whole or as a worktree folder's name ends. A variable or
 * a container's label can hold any text, and only this form of it is repeated.
 */
const ENVIRONMENT_ID = /^[0-9a-f]{8}(?:[0-9a-f]{4}|(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

/** Whether a profile can have this name: a path may hold anything in its place. */
function isProfileId(name: string): boolean {
  try {
    return normalizeRuntimeProfileId(name) === name;
  } catch {
    return false;
  }
}

const shortId = (id: string) => id.replaceAll("-", "").slice(0, 12).toLowerCase();

/** The folders on the way to `target` that are named like a worktree, with their short ids. */
function worktreesOn(target: string): Array<{ id: string; folder: string }> {
  const parts = target.split("/");
  return parts.flatMap((part, index) => {
    const id = WORKTREE_NAME.exec(part)?.[1];
    return id ? [{ id, folder: parts.slice(0, index + 1).join("/") }] : [];
  });
}

/** A live worktree has its `.git` file; what a deleted one left behind does not. */
const isWorktree = (folder: string) => isThere(path.join(folder, ".git"));

/** The short ids of the worktrees that are there, whoever made them. */
async function liveWorktrees(roots: readonly string[]): Promise<ReadonlySet<string>> {
  const found = await Promise.all(
    roots.slice(0, MAX_ROOTS).map(async (root) => {
      const names = (await readdir(root).catch(() => [])).filter((name) =>
        WORKTREE_NAME.test(name),
      );
      return mapWithConcurrency(names.slice(0, MAX_WORKTREES), 16, async (name) =>
        (await isWorktree(path.join(root, name))) ? [WORKTREE_NAME.exec(name)![1]!] : [],
      );
    }),
  );
  return new Set(found.flat(2));
}

/** The first name below `root` on the way to `target`. */
function childOf(root: string, target: string): string | null {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return target.startsWith(prefix) ? target.slice(prefix.length).split("/")[0] || null : null;
}

const isInside = (folder: string, target: string) =>
  target === folder || target.startsWith(`${folder.replace(/\/+$/, "")}/`);

const isThere = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

interface Profile {
  id: string;
  folders: string[];
}

async function readProfiles(folder: string | null): Promise<Profile[]> {
  if (!folder) return [];
  const ids = (await readdir(folder, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && isProfileId(entry.name))
    .map(({ name }) => name)
    .slice(0, MAX_PROFILES);
  return Promise.all(
    ids.map(async (id) => {
      const own = path.join(folder, id);
      const worktrees = await readFile(path.join(own, "profile.json"), "utf8")
        .then(
          (text) => (JSON.parse(text) as { worktreeDir?: unknown } | null)?.worktreeDir,
          () => null,
        )
        .catch(() => null);
      return {
        id,
        folders: [
          own,
          ...(typeof worktrees === "string" && path.isAbsolute(worktrees)
            ? [path.resolve(worktrees)]
            : []),
        ],
      };
    }),
  );
}

/** Where a process runs and what it is; the mark of a deleted folder is removed. */
const placesOf = ({ cwd, executable }: ProcessFacts) => absolute([cwd, executable]);

/** Paths it was given, `--name=/path` included. */
const argumentPathsOf = ({ args = [] }: ProcessFacts) =>
  absolute(args.slice(0, 200).flatMap((arg) => [arg, arg.slice(arg.indexOf("=") + 1)]));

function absolute(values: ReadonlyArray<string | null | undefined>): string[] {
  return values
    .filter((value): value is string => Boolean(value?.startsWith("/")))
    .map((value) => path.normalize(value.replace(/ \(deleted\)$/, "")));
}

/** Whom a process belongs to, from what Orkestrator has recorded and what is on the disk. */
export class ProcessOwners {
  /** One lookup a container: most of a container's processes share their ancestors. */
  private readonly containers = new Map<string, Promise<ProcessOwner | null>>();

  private constructor(
    private readonly sources: OwnerSources,
    private readonly profiles: readonly Profile[],
    private readonly live: ReadonlySet<string>,
  ) {}

  static async from(sources: OwnerSources): Promise<ProcessOwners> {
    const [profiles, live] = await Promise.all([
      readProfiles(sources.profilesFolder),
      liveWorktrees(sources.worktreeRoots),
    ]);
    return new ProcessOwners(sources, profiles, live);
  }

  /** `line`: the process, then its ancestors, nearest first. */
  async of(
    line: ReadonlyArray<ProcessFacts & { pid: number }>,
    selfPid: number,
  ): Promise<ProcessOwner[]> {
    const owners = new Map<string, ProcessOwner>();
    const add = (owner: ProcessOwner) => {
      const key = `${owner.kind}:${owner.kind === "environment" ? shortId(owner.id ?? "") : owner.id}`;
      if (!owners.has(key)) owners.set(key, owner);
    };
    const self = line.findIndex(({ pid }) => pid === selfPid);
    // What started this Orkestrator says nothing about what it started.
    const below = self < 0 ? line : line.slice(0, self + 1);
    for (const owner of this.fromPaths(below.flatMap(placesOf), true)) add(await owner);
    for (const facts of below) {
      const recorded = this.sources.environments.find((environment) =>
        environmentRootPids(environment, [
          { pid: facts.pid, command: (facts.args ?? []).join(" ") },
        ]).includes(facts.pid),
      );
      if (recorded) add(this.known(recorded));
      if (facts.containerId) {
        const owner = await this.ofContainer(facts.containerId);
        if (owner) add(owner);
      }
    }
    // The backend's own variable names an environment it was started in, not one it has.
    const named = below.flatMap(({ pid, environmentId }) =>
      environmentId && pid !== selfPid ? [environmentId] : [],
    );
    for (const id of named) {
      const known = this.byId(id);
      if (known) add(this.known(known));
    }
    // Weaker: any program can be told to look at a folder of somebody else's.
    if (!owners.size)
      for (const owner of this.fromPaths(below.flatMap(argumentPathsOf), false)) add(await owner);
    // A test profile's environments are its own affair, not ones missing here.
    if (![...owners.values()].some(({ kind }) => kind === "test-profile")) {
      for (const id of named) {
        if (!this.byId(id) && ENVIRONMENT_ID.test(id))
          add(this.unknown(id, this.live.has(shortId(id))));
      }
    }
    if (!owners.size && self >= 0)
      return [{ kind: "orkestrator", id: null, name: null, state: "exists" }];
    return [...owners.values()].slice(0, MACHINE_CONDITION_BOUNDS.owners);
  }

  private known({ id, name }: ProcessUsageEnvironment): ProcessOwner {
    return { kind: "environment", id, name, state: "exists" };
  }

  /** Only its id: what is left of its folder's name could say what it was about. */
  private unknown(id: string, there: boolean): ProcessOwner {
    return { kind: "environment", id, name: null, state: there ? "not-recorded" : "gone" };
  }

  private byId(id: string) {
    return this.sources.environments.find((environment) => shortId(environment.id) === shortId(id));
  }

  /**
   * `places`: the process is there, so a profile that is not any more was
   * removed. In an argument the same path may name anything, and is not repeated.
   */
  private fromPaths(
    paths: readonly string[],
    places: boolean,
  ): Array<Promise<ProcessOwner> | ProcessOwner> {
    const found: Array<Promise<ProcessOwner> | ProcessOwner> = [];
    const seen = new Set<string>();
    for (const target of new Set(paths)) {
      const environment = this.sources.environments.find(
        ({ worktreePath }) => worktreePath && isInside(worktreePath, target),
      );
      if (environment) found.push(this.known(environment));
      const profile = this.profiles.find(({ folders }) =>
        folders.some((folder) => isInside(folder, target)),
      );
      const inProfiles =
        this.sources.profilesFolder && childOf(this.sources.profilesFolder, target);
      const goneProfile = !profile && places && inProfiles && isProfileId(inProfiles);
      if (profile || goneProfile) {
        found.push({
          kind: "test-profile",
          id: profile?.id ?? inProfiles,
          name: null,
          state: profile ? "exists" : "gone",
        });
      }
      if (environment || profile || inProfiles) continue;
      for (const { id, folder } of worktreesOn(target)) {
        if (seen.has(id)) continue;
        seen.add(id);
        const known = this.byId(id);
        found.push(
          known
            ? this.known(known)
            : isWorktree(folder).then((there) => this.unknown(id, there || this.live.has(id))),
        );
      }
    }
    return found;
  }

  private ofContainer(containerId: string): Promise<ProcessOwner | null> {
    let owner = this.containers.get(containerId);
    if (!owner) {
      owner = this.fromContainer(containerId);
      this.containers.set(containerId, owner);
    }
    return owner;
  }

  private async fromContainer(containerId: string): Promise<ProcessOwner | null> {
    const recorded = this.sources.environments.find(
      (environment) => environment.containerId && containerId.startsWith(environment.containerId),
    );
    if (recorded) return this.known(recorded);
    const made = await this.sources.containerEnvironment?.(containerId).catch(() => null);
    if (!made) return null;
    const known = this.byId(made.environmentId);
    if (known) return this.known(known);
    return ENVIRONMENT_ID.test(made.environmentId)
      ? this.unknown(made.environmentId, !made.ours)
      : null;
  }
}
