/**
 * Scoped deliveries over real files: a project setup written into a real Git
 * worktree (kept out of `git status`, never replacing a tracked file), the
 * manifest staged into a container's inputs revision (digest, label, stale
 * detection and launch verification), and added accounts whose directories
 * are linked to the host's or private.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { AGENT_PLATFORMS } from "@orkestrator/protocol/agent-platforms";
import { graphBranchWorktreePath } from "@orkestrator/protocol/graphs/run";
import { capabilityLocation } from "@orkestrator/protocol/capability-resources-support";
import { MY_SETUP_ID } from "@orkestrator/protocol/capability-resources";

import { readInputsManifest, stagePortableInputs } from "../portable-inputs.js";
import { runCommand } from "../shell.js";
import { StorageService } from "../storage/service.js";
import { CapabilityExecutor, type NodePlanTarget } from "./executor.js";
import { validatePackageFiles } from "./security.js";
import { stageContainerCapabilities } from "./container-staging.js";
import { installedDigest, testCapabilityHomes } from "./native-ownership.js";
import { worktreeCollisions } from "./worktree-writer.js";
import type {
  ContainerDeliveryEvidence,
  ScopedAccount,
  ScopedEnvironment,
} from "./scoped-delivery.js";
import { CapabilityService } from "./service.js";

const NODE = "bk_self";

interface Fixture {
  dir: string;
  home: string;
  storage: StorageService;
  service: CapabilityService;
  environments: ScopedEnvironment[];
  failEnvironmentList?: boolean;
  accounts: ScopedAccount[];
  busyScopes?: ReadonlySet<string>;
  container: { evidence: ContainerDeliveryEvidence | null };
}

const fixtures: Fixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    fixture.service.dispose();
    fixture.storage.close?.();
    await fs.rm(fixture.dir, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await runCommand("git", args, { cwd })).stdout;
}

async function makeFixture(): Promise<Fixture> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "capabilities-scoped-"));
  const home = path.join(dir, "home");
  await fs.mkdir(home, { recursive: true });
  const storage = new StorageService(path.join(dir, "data"));
  await storage.init();
  const fixture = {
    dir,
    home,
    storage,
    environments: [],
    accounts: [],
    container: { evidence: null },
  } as unknown as Fixture;
  fixture.service = new CapabilityService({
    storage: { capabilities: storage.capabilities },
    dataDir: path.join(dir, "data"),
    selfId: async () => NODE,
    selfName: async () => "This machine",
    machines: async () => [],
    link: () => null,
    isAuthority: () => true,
    emit: () => undefined,
    homes: () => testCapabilityHomes(home),
    inventory: {
      providers: async () => AGENT_PLATFORMS.map((provider) => ({ provider, available: true })),
    },
    scoped: {
      writeHeld: async ({ environmentId, account }) =>
        fixture.busyScopes?.has(environmentId ?? account?.accountId ?? "") ?? false,
      environments: async () => {
        if (fixture.failEnvironmentList) throw new Error("environment list unavailable");
        return fixture.environments;
      },
      accounts: async () => fixture.accounts,
      containerDelivery: async () => fixture.container.evidence,
    },
  });
  await fixture.service.init();
  fixtures.push(fixture);
  return fixture;
}

/** A repository with tracked agent files and a linked worktree of it. */
async function repository(fixture: Fixture): Promise<{ main: string; worktree: string }> {
  const main = path.join(fixture.dir, "repo");
  await fs.mkdir(path.join(main, ".claude", "skills", "tracked-skill"), { recursive: true });
  await fs.writeFile(path.join(main, ".claude", "skills", "tracked-skill", "SKILL.md"), "Ours.\n");
  await fs.writeFile(path.join(main, "README.md"), "Repo.\n");
  await git(main, "init", "-q", "-b", "main");
  await git(main, "-c", "user.email=t@example.com", "-c", "user.name=T", "add", ".");
  await git(main, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "init");
  const worktree = path.join(fixture.dir, "worktree");
  await git(main, "worktree", "add", "-q", "-b", "feature", worktree);
  return { main, worktree };
}

async function addToSetup(
  fixture: Fixture,
  input: { kind: "skill" | "command"; name: string; content: string; managedId?: string },
  setupId: string,
  required = false,
): Promise<string> {
  const inspection = await fixture.service.authorPackage({
    kind: input.kind,
    name: input.name,
    description: `${input.name} ${input.kind}`,
    content: input.content,
    ...(input.managedId ? { managedId: input.managedId } : {}),
  });
  const preview = await fixture.service.previewChange({
    change: {
      kind: "add-to-setup",
      inspectionId: inspection.inspectionId,
      setupId,
      ...(required ? { required: true } : {}),
    },
  });
  await fixture.service.applyChange({
    operationId: preview.operation.id,
    approvedDigest: preview.operation.planDigest,
  });
  await fixture.service.reconciler.idle();
  return inspection.packageId;
}

async function settle(fixture: Fixture): Promise<void> {
  await fixture.service.reconciler.reconcileAll("test");
  await fixture.service.reconciler.idle();
}

const exists = (file: string) =>
  fs.lstat(file).then(
    () => true,
    () => false,
  );

describe("project setups in a local worktree", () => {
  test("Git inspection failure reports the candidate as a collision", async () => {
    const fixture = await makeFixture();
    const { worktree } = await repository(fixture);
    const entry = {
      key: "one",
      componentName: "review",
      pathOrKey: "skills/review",
      locationId: "claude-project-skills",
    };
    const collisions = await worktreeCollisions(
      async () => {
        throw new Error("Git timed out");
      },
      worktree,
      [entry],
    );
    expect(collisions.get(entry.key)).toContain("Git could not verify");
    expect(await exists(path.join(worktree, ".claude", "skills", "review"))).toBe(false);
  });

  test("a busy worktree keeps its copy until the turn settles", async () => {
    const fixture = await makeFixture();
    const { worktree } = await repository(fixture);
    fixture.environments = [
      { id: "env-a", projectId: "proj-1", environmentType: "local", worktreePath: worktree },
    ];
    const toolkit = await fixture.service.setSetup({ setup: { name: "Project review" } });
    await addToSetup(
      fixture,
      { kind: "skill", name: "review", content: "Original.", managedId: "test-held-review" },
      toolkit.id,
    );
    await fixture.service.assignSetup({
      scope: "project",
      scopeId: "proj-1",
      setupIds: [toolkit.id],
    });
    await settle(fixture);
    const skill = path.join(worktree, ".claude/skills/review/SKILL.md");
    expect(await fs.readFile(skill, "utf8")).toContain("Original.");
    fixture.busyScopes = new Set(["env-a"]);
    await addToSetup(
      fixture,
      { kind: "skill", name: "review", content: "New revision.", managedId: "test-held-review" },
      toolkit.id,
    );
    expect(await fs.readFile(skill, "utf8")).toContain("Original.");
    fixture.busyScopes = new Set();
    await settle(fixture);
    expect(await fs.readFile(skill, "utf8")).toContain("New revision.");
  });

  test("an unavailable environment list preserves existing worktree receipts", async () => {
    const fixture = await makeFixture();
    const { worktree } = await repository(fixture);
    fixture.environments = [
      { id: "env-a", projectId: "proj-1", environmentType: "local", worktreePath: worktree },
    ];
    const setup = await fixture.service.setSetup({ setup: { name: "Project review" } });
    await addToSetup(fixture, { kind: "skill", name: "review", content: "Review." }, setup.id);
    await fixture.service.assignSetup({
      scope: "project",
      scopeId: "proj-1",
      setupIds: [setup.id],
    });
    await settle(fixture);
    const before = Object.values(
      (await fixture.storage.capabilities.loadCapabilityState()).receipts,
    ).filter((receipt) => receipt.environmentId === "env-a");
    expect(before.length).toBeGreaterThan(0);
    fixture.failEnvironmentList = true;
    await settle(fixture);
    const after = Object.values(
      (await fixture.storage.capabilities.loadCapabilityState()).receipts,
    ).filter((receipt) => receipt.environmentId === "env-a");
    expect(after).toEqual(before);
  });

  test("the first required project skill introduced during launch still checks for personal shadowing", async () => {
    const fixture = await makeFixture();
    const { worktree } = await repository(fixture);
    fixture.environments = [
      { id: "env-a", projectId: "proj-1", environmentType: "local", worktreePath: worktree },
    ];
    const toolkit = await fixture.service.setSetup({ setup: { name: "Project review" } });
    const personal = path.join(fixture.home, ".claude", "skills", "review");
    await fs.mkdir(personal, { recursive: true });
    await fs.writeFile(path.join(personal, "SKILL.md"), "A different personal skill.");
    const beforeDelivery = fixture.service.scoped.launchEvidence.bind(fixture.service.scoped);
    const launchEvidence = spyOn(fixture.service.scoped, "launchEvidence");
    launchEvidence.mockImplementationOnce(async (...args) => {
      expect(
        Object.keys((await fixture.storage.capabilities.loadCapabilityState()).packages),
      ).toEqual([]);
      await addToSetup(
        fixture,
        { kind: "skill", name: "review", content: "Project skill." },
        toolkit.id,
        true,
      );
      await fixture.service.assignSetup({
        scope: "project",
        scopeId: "proj-1",
        setupIds: [toolkit.id],
      });
      return beforeDelivery(...args);
    });
    try {
      await expect(
        fixture.service.preflightSession({
          environmentId: "env-a",
          projectId: "proj-1",
          provider: "claude",
          sessionKey: "first-required",
        }),
      ).rejects.toThrow("shadows the required project revision");
      expect(await exists(path.join(worktree, ".claude", "skills", "review", "SKILL.md"))).toBe(
        true,
      );
    } finally {
      launchEvidence.mockRestore();
    }
  });

  test("a required project skill blocks launch when the personal skill inventory cannot be read", async () => {
    const fixture = await makeFixture();
    const { worktree } = await repository(fixture);
    fixture.environments = [
      { id: "env-a", projectId: "proj-1", environmentType: "local", worktreePath: worktree },
    ];
    const toolkit = await fixture.service.setSetup({ setup: { name: "Project review" } });
    await addToSetup(
      fixture,
      { kind: "skill", name: "review", content: "Review code." },
      toolkit.id,
      true,
    );
    await fixture.service.assignSetup({
      scope: "project",
      scopeId: "proj-1",
      setupIds: [toolkit.id],
    });
    await fixture.service.reconciler.idle();
    const request = {
      environmentId: "env-a",
      projectId: "proj-1",
      provider: "claude" as const,
      sessionKey: "unreadable-personal-skills",
    };
    await expect(fixture.service.preflightSession(request)).resolves.toMatchObject({
      launchBlockers: [],
    });
    const observe = spyOn(fixture.service, "observeSelf").mockRejectedValue(
      new Error("Inventory unavailable"),
    );
    try {
      await expect(fixture.service.preflightSession(request)).rejects.toThrow(
        "The personal skill location could not be checked",
      );
    } finally {
      observe.mockRestore();
    }
  });

  test("an isolated graph launch stages required project and graph-only skills in its own branch", async () => {
    const fixture = await makeFixture();
    const { main, worktree } = await repository(fixture);
    const relativeWorktree = graphBranchWorktreePath("run-example", {
      nodeId: "node",
      iteration: 1,
      branchKey: "branch",
    });
    const branch = path.join(worktree, relativeWorktree);
    await git(main, "worktree", "add", "--detach", branch, "HEAD");
    fixture.environments = [
      { id: "env-graph", projectId: "proj-1", environmentType: "local", worktreePath: worktree },
    ];
    for (const [scope, scopeId, name] of [
      ["project", "proj-1", "project-review"],
      ["graph-node", "template/node", "graph-review"],
    ] as const) {
      const setup = await fixture.service.setSetup({ setup: { name } });
      await addToSetup(fixture, { kind: "skill", name, content: name }, setup.id, true);
      await fixture.service.assignSetup({ scope, scopeId, setupIds: [setup.id] });
    }
    await fixture.service.reconciler.idle();
    const effective = await fixture.service.preflightSession({
      environmentId: "env-graph",
      projectId: "proj-1",
      graphNode: "template/node",
      relativeWorktree,
      provider: "claude",
      sessionKey: "graph-session",
    });
    expect(effective?.launchBlockers).toEqual([]);
    for (const name of ["project-review", "graph-review"]) {
      expect(
        await fs.readFile(path.join(branch, ".claude", "skills", name, "SKILL.md"), "utf8"),
      ).toContain(name);
    }
    expect(await exists(path.join(worktree, ".claude", "skills", "graph-review"))).toBe(false);
    expect(await git(branch, "status", "--porcelain", "--untracked-files=all")).toBe("");
    const personal = path.join(fixture.home, ".claude", "skills", "graph-review");
    await fs.mkdir(personal, { recursive: true });
    await fs.writeFile(path.join(personal, "SKILL.md"), "A different personal skill.");
    await expect(
      fixture.service.preflightSession({
        environmentId: "env-graph",
        projectId: "proj-1",
        graphNode: "template/node",
        relativeWorktree,
        provider: "claude",
        sessionKey: "graph-session",
      }),
    ).rejects.toThrow("shadows the required project revision");
  });

  test("are written into the worktree, kept out of Git and never replace a tracked file", async () => {
    const fixture = await makeFixture();
    const { main, worktree } = await repository(fixture);
    fixture.environments = [
      {
        id: "env-local",
        name: "feature",
        projectId: "proj-1",
        environmentType: "local",
        worktreePath: worktree,
      },
    ];
    const toolkit = await fixture.service.setSetup({ setup: { name: "Project tools" } });
    const review = await addToSetup(
      fixture,
      { kind: "skill", name: "review", content: "Review carefully." },
      toolkit.id,
    );
    await addToSetup(
      fixture,
      { kind: "skill", name: "tracked-skill", content: "Theirs." },
      toolkit.id,
    );
    await addToSetup(fixture, { kind: "command", name: "deploy", content: "Deploy." }, toolkit.id);
    await fixture.service.assignSetup({
      scope: "project",
      scopeId: "proj-1",
      setupIds: [toolkit.id],
    });
    await settle(fixture);

    // Delivered into the checkout's own directories, not the shared homes.
    expect(
      await fs.readFile(path.join(worktree, ".claude", "skills", "review", "SKILL.md"), "utf8"),
    ).toContain("Review carefully.");
    expect(await exists(path.join(worktree, ".agents", "skills", "review", "SKILL.md"))).toBe(true);
    expect(
      await fs.readFile(path.join(worktree, ".claude", "commands", "deploy.md"), "utf8"),
    ).toContain("Deploy.");
    expect(await exists(path.join(fixture.home, ".claude", "skills", "review"))).toBe(false);

    // The tracked file is untouched and reported.
    expect(
      await fs.readFile(
        path.join(worktree, ".claude", "skills", "tracked-skill", "SKILL.md"),
        "utf8",
      ),
    ).toBe("Ours.\n");
    const state = await fixture.storage.capabilities.loadCapabilityState();
    const tracked = Object.values(state.receipts).find(
      (receipt) => receipt.environmentId === "env-local" && receipt.status === "failed",
    );
    expect(tracked?.locationId).toBe("project-claude-skills");
    expect(tracked?.status).toBe("failed");
    expect(tracked?.reason).toContain("tracked in this repository");

    // Git sees nothing: the managed paths are in the common info/exclude.
    expect(await git(worktree, "status", "--porcelain", "--untracked-files=all")).toBe("");
    const exclude = await fs.readFile(path.join(main, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain("# >>> orkestrator capabilities env-env-local >>>");
    expect(exclude).toContain("/.claude/skills/review/");
    expect(exclude).toContain("/.claude/commands/deploy.md");
    expect(await fs.readFile(path.join(worktree, ".gitignore"), "utf8").catch(() => null)).toBe(
      null,
    );

    // Receipts are per environment, honest about who else reads the directory.
    const claudeCopy = Object.values(state.receipts).find(
      (receipt) =>
        receipt.environmentId === "env-local" &&
        receipt.packageId === review &&
        receipt.locationId === "project-claude-skills",
    );
    expect(claudeCopy?.status).toBe("installed-next-session");
    expect(claudeCopy?.id).toContain("|env:env-local|");
    expect(claudeCopy?.alsoVisibleTo).toEqual(expect.arrayContaining(["opencode", "pi"]));
    const sharedCopy = Object.values(state.receipts).find(
      (receipt) =>
        receipt.environmentId === "env-local" &&
        receipt.packageId === review &&
        receipt.locationId === "project-agents-skills",
    );
    expect(sharedCopy?.alsoVisibleTo).toBeDefined();
    expect(sharedCopy?.alsoVisibleTo).not.toContain("antigravity");
    const detail = await fixture.service.getPackage({ packageId: review });
    const cell = detail.availability.find(
      (entry) => entry.target.environmentId === "env-local" && entry.target.provider === "claude",
    );
    expect(cell?.status).toBe("installed-next-session");
    expect(cell?.nodeName).toContain("feature");
    const view = await fixture.service.getEnvironmentDelivery({ environmentId: "env-local" });
    expect(view.kind).toBe("worktree");
    expect(view.items.some((item) => item.locationLabel === ".claude/skills")).toBe(true);
    const sharedItem = view.items.find(
      (item) => item.name === "review" && item.locationLabel === ".agents/skills",
    );
    expect(sharedItem).toBeDefined();
    expect(sharedItem?.alsoVisibleTo ?? []).not.toContain("antigravity");

    // A second pass writes nothing new and Git stays clean.
    const before = await fs.stat(path.join(worktree, ".claude", "skills", "review", "SKILL.md"));
    await settle(fixture);
    const after = await fs.stat(path.join(worktree, ".claude", "skills", "review", "SKILL.md"));
    expect(after.mtimeMs).toBe(before.mtimeMs);

    // Removed when no reference remains; the exclude block goes with it.
    await fixture.service.assignSetup({ scope: "project", scopeId: "proj-1", setupIds: [] });
    await settle(fixture);
    expect(await exists(path.join(worktree, ".claude", "skills", "review"))).toBe(false);
    expect(await exists(path.join(worktree, ".claude", "commands", "deploy.md"))).toBe(false);
    expect(
      await fs.readFile(
        path.join(worktree, ".claude", "skills", "tracked-skill", "SKILL.md"),
        "utf8",
      ),
    ).toBe("Ours.\n");
    expect(await fs.readFile(path.join(main, ".git", "info", "exclude"), "utf8")).not.toContain(
      "orkestrator capabilities",
    );
    expect(await git(worktree, "status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  test("a local edit is kept as local changes, and a required project skill gates launch", async () => {
    const fixture = await makeFixture();
    const { worktree } = await repository(fixture);
    fixture.environments = [
      { id: "env-a", projectId: "proj-1", environmentType: "local", worktreePath: worktree },
    ];
    const toolkit = await fixture.service.setSetup({ setup: { name: "Project tools" } });
    await addToSetup(
      fixture,
      { kind: "skill", name: "docs", content: "Write docs." },
      toolkit.id,
      true,
    );
    await fixture.service.assignSetup({
      scope: "project",
      scopeId: "proj-1",
      setupIds: [toolkit.id],
    });
    await settle(fixture);
    const launch = {
      environmentId: "env-a",
      projectId: "proj-1",
      provider: "claude" as const,
      sessionKey: "s1",
    };
    const allowed = await fixture.service.preflightSession(launch);
    expect(allowed?.launchBlockers).toEqual([]);
    // Another project's environment does not get it.
    const other = await fixture.service.preflightSession({
      ...launch,
      environmentId: "env-b",
      projectId: "proj-2",
      sessionKey: "s2",
    });
    expect(other?.resolvedPackages).toEqual([]);

    const skill = path.join(worktree, ".claude", "skills", "docs", "SKILL.md");
    await fs.writeFile(skill, "Local changes.");
    await settle(fixture);
    expect(await fs.readFile(skill, "utf8")).toBe("Local changes.");
    const drift = await fixture.service.listDrift({});
    expect(drift.drift.some((entry) => entry.locationId === "project-claude-skills")).toBe(true);
    await expect(fixture.service.preflightSession({ ...launch, sessionKey: "s3" })).rejects.toThrow(
      "not verified",
    );
  });
});

describe("container staging", () => {
  test("stages the manifest into the inputs revision, records its digest and detects staleness", async () => {
    const fixture = await makeFixture();
    const toolkit = await fixture.service.setSetup({ setup: { name: "Container tools" } });
    await addToSetup(
      fixture,
      { kind: "skill", name: "lint", content: "Lint it." },
      toolkit.id,
      true,
    );
    await fixture.service.assignSetup({
      scope: "environment",
      scopeId: "env-c",
      setupIds: [toolkit.id],
    });
    fixture.environments = [
      { id: "env-c", projectId: "proj-1", environmentType: "docker", containerId: "ctr-1" },
    ];
    const staging = await fixture.service.prepareContainerStaging({
      environmentId: "env-c",
      projectId: "proj-1",
      providers: ["claude", "codex"],
      stages: ["claude", "codex", "agents-skills"],
    });
    expect(staging.plan.items.map((item) => item.locationId).sort()).toEqual([
      "agents-shared-skills",
      "claude-user-skills",
    ]);

    // Staged through the portable-inputs hook into a revision whose host has no ~/.claude.
    const inputsHome = path.join(fixture.dir, "inputs-home");
    await fs.mkdir(path.join(inputsHome, ".agents", "skills", "lint"), { recursive: true });
    await fs.writeFile(path.join(inputsHome, ".agents", "skills", "lint", "SKILL.md"), "Host's.");
    const staged = await stagePortableInputs(
      path.join(fixture.dir, "data"),
      "env-c",
      new Set(["claude", "shared-skills"] as const),
      { home: inputsHome, agentTest: false },
      undefined,
      undefined,
      { beforeCommit: async (partial) => ({ capabilities: await staging.stage(partial) }) },
    );
    expect(staged.mounts.some((mount) => mount.target === "/claude-config")).toBe(true);
    expect(
      await fs.readFile(
        path.join(staged.directory, "claude-config", "skills", "lint", "SKILL.md"),
        "utf8",
      ),
    ).toContain("Lint it.");
    // The host's own item at that name was staged and kept.
    expect(
      await fs.readFile(path.join(staged.directory, "agents-skills", "lint", "SKILL.md"), "utf8"),
    ).toBe("Host's.");
    const manifest = await readInputsManifest(
      path.join(fixture.dir, "data"),
      "env-c",
      staged.revision,
    );
    const record = manifest?.extensions?.capabilities as {
      digest: string;
      items: Array<{ locationId: string; status: string }>;
    };
    expect(record.digest).toBe(staging.plan.digest);
    expect(record.items.find((item) => item.locationId === "agents-shared-skills")?.status).toBe(
      "collision",
    );

    // The container's label and record verify a required component at launch.
    fixture.container.evidence = {
      containerId: "ctr-1",
      inputsRevision: staged.revision,
      labelDigest: staging.plan.digest,
      record: record as never,
    };
    const launch = {
      environmentId: "env-c",
      projectId: "proj-1",
      environmentIncarnation: "ctr-1",
      provider: "claude" as const,
      sessionKey: "c1",
    };
    expect((await fixture.service.preflightSession(launch))?.launchBlockers).toEqual([]);
    // Codex reads only the shared root here, where the host's own item was kept.
    await expect(
      fixture.service.preflightSession({ ...launch, provider: "codex", sessionKey: "c2" }),
    ).rejects.toThrow("not staged");
    // A label that does not match its record proves nothing.
    fixture.container.evidence = { ...fixture.container.evidence, labelDigest: "sha256:other" };
    await expect(fixture.service.preflightSession({ ...launch, sessionKey: "c3" })).rejects.toThrow(
      "does not belong to this container",
    );
    fixture.container.evidence = {
      ...fixture.container.evidence,
      labelDigest: staging.plan.digest,
    };

    let view = await fixture.service.getEnvironmentDelivery({ environmentId: "env-c" });
    expect(view.kind).toBe("container");
    expect(view.stale).toBe(true);
    expect(view.installedDigest).toBe(staging.plan.digest);
    const sharedItem = view.items.find(
      (item) => item.name === "lint" && item.providers.includes("codex"),
    );
    expect(sharedItem).toBeDefined();
    expect(sharedItem?.alsoVisibleTo ?? []).not.toContain("antigravity");

    // A new revision makes the container stale until a rebuild re-stages it.
    await addToSetup(fixture, { kind: "skill", name: "format", content: "Format it." }, toolkit.id);
    view = await fixture.service.getEnvironmentDelivery({ environmentId: "env-c" });
    expect(view.stale).toBe(true);
    expect(view.currentDigest).not.toBe(view.installedDigest);
    expect(view.items.find((item) => item.name === "format")?.status).toBe("restart-required");
  });

  test("a managed host skill excluded from the container is omitted from portable inputs", async () => {
    const fixture = await makeFixture();
    const added = await addToSetup(
      fixture,
      { kind: "skill", name: "private", content: "Private." },
      MY_SETUP_ID,
    );
    const setup = await fixture.service.setSetup({
      setup: { name: "Container exclusions", exclusions: [added] },
    });
    await fixture.service.assignSetup({
      scope: "environment",
      scopeId: "env-c",
      setupIds: [setup.id],
    });
    const staging = await fixture.service.prepareContainerStaging({
      environmentId: "env-c",
      projectId: "proj-1",
      providers: ["claude"],
      stages: ["claude", "agents-skills"],
    });
    expect(staging.plan.items).toHaveLength(0);
    const inputsHome = path.join(fixture.dir, "inputs-excluded-home");
    const hostSkill = path.join(inputsHome, ".claude", "skills", "private");
    await fs.mkdir(hostSkill, { recursive: true });
    await fs.writeFile(path.join(hostSkill, "SKILL.md"), "Private.");
    await fs.writeFile(path.join(hostSkill, ".orkestrator-capability.json"), "{}");
    const staged = await stagePortableInputs(
      path.join(fixture.dir, "data"),
      "env-c",
      new Set(["claude"]),
      { home: inputsHome, agentTest: false },
      undefined,
      undefined,
      { beforeCommit: async (partial) => ({ capabilities: await staging.stage(partial) }) },
    );
    expect(await exists(path.join(staged.directory, "claude-config", "skills", "private"))).toBe(
      false,
    );
  });

  test("a container without a staged manifest refuses a required component", async () => {
    const fixture = await makeFixture();
    await addToSetup(
      fixture,
      { kind: "skill", name: "lint", content: "Lint it." },
      MY_SETUP_ID,
      true,
    );
    await expect(
      fixture.service.preflightSession({
        environmentId: "env-old",
        environmentIncarnation: "ctr-old",
        provider: "claude",
        sessionKey: "o1",
      }),
    ).rejects.toThrow("rebuild the container");
  });

  test("staging never follows a link the host staged and stays within its budget", async () => {
    const fixture = await makeFixture();
    const toolkit = await fixture.service.setSetup({ setup: { name: "Tools" } });
    await addToSetup(fixture, { kind: "skill", name: "lint", content: "Lint." }, toolkit.id);
    await fixture.service.assignSetup({
      scope: "environment",
      scopeId: "env-l",
      setupIds: [toolkit.id],
    });
    const staging = await fixture.service.prepareContainerStaging({
      environmentId: "env-l",
      providers: ["claude"],
      stages: ["claude"],
    });
    const revision = path.join(fixture.dir, "revision");
    await fs.mkdir(path.join(revision, "claude-config", "skills"), { recursive: true });
    await fs.symlink(fixture.home, path.join(revision, "claude-config", "skills", "lint"));
    const record = await stageContainerCapabilities(
      staging.plan,
      fixture.service.artifacts,
      revision,
    );
    expect(record.items[0]?.status).toBe("collision");
    expect(await exists(path.join(fixture.home, "SKILL.md"))).toBe(false);

    // The host's managed copy of the same package is replaced by the planned revision.
    const managed = path.join(fixture.dir, "revision-managed");
    const copy = path.join(managed, "claude-config", "skills", "lint");
    await fs.mkdir(copy, { recursive: true });
    await fs.writeFile(path.join(copy, "SKILL.md"), "Drifted on the host.");
    await fs.writeFile(
      path.join(copy, ".orkestrator-capability.json"),
      JSON.stringify({
        packageId: staging.plan.items[0]!.packageId,
        componentId: staging.plan.items[0]!.componentId,
        digest: "y",
      }),
    );
    const replaced = await stageContainerCapabilities(
      staging.plan,
      fixture.service.artifacts,
      managed,
    );
    expect(replaced.items[0]?.status).toBe("staged");
    expect(await fs.readFile(path.join(copy, "SKILL.md"), "utf8")).toContain("Lint.");
  });
});

describe("added accounts", () => {
  test("a linked account uses the host copy; a private one gets its own, and no credential moves", async () => {
    const fixture = await makeFixture();
    await addToSetup(
      fixture,
      { kind: "skill", name: "review", content: "Review.", managedId: "test-account-review" },
      MY_SETUP_ID,
      true,
    );
    const hostSkills = path.join(fixture.home, ".claude", "skills");
    expect(await exists(path.join(hostSkills, "review", "SKILL.md"))).toBe(true);
    const accountHome = path.join(fixture.dir, "accounts", "claude", "acct-1");
    await fs.mkdir(accountHome, { recursive: true });
    await fs.writeFile(path.join(accountHome, ".credentials.json"), '{"token":"account-only"}');
    await fs.symlink(hostSkills, path.join(accountHome, "skills"));
    fixture.accounts = [{ provider: "claude", accountId: "acct-1", home: accountHome }];
    const launch = {
      environmentId: "env-1",
      accountHomeId: "acct-1",
      provider: "claude" as const,
      sessionKey: "a1",
    };

    // Linked: the host's receipt is what the account reads.
    await settle(fixture);
    expect((await fixture.service.preflightSession(launch))?.launchBlockers).toEqual([]);
    let state = await fixture.storage.capabilities.loadCapabilityState();
    expect(Object.values(state.receipts).some((receipt) => receipt.accountHomeId)).toBe(false);

    // Private: the CLI replaced the link with its own directory.
    await fs.unlink(path.join(accountHome, "skills"));
    await fs.mkdir(path.join(accountHome, "skills"));
    await expect(fixture.service.preflightSession({ ...launch, sessionKey: "a2" })).rejects.toThrow(
      "keeps its own copy",
    );
    await settle(fixture);
    expect(
      await fs.readFile(path.join(accountHome, "skills", "review", "SKILL.md"), "utf8"),
    ).toContain("Review.");
    state = await fixture.storage.capabilities.loadCapabilityState();
    const own = Object.values(state.receipts).find((receipt) => receipt.accountHomeId === "acct-1");
    expect(own?.id).toContain("|account:claude:acct-1|claude-user-skills|");
    expect(
      (await fixture.service.preflightSession({ ...launch, sessionKey: "a3" }))?.launchBlockers,
    ).toEqual([]);
    const componentId = own!.componentId;
    const checked = await fixture.service.verify({
      target: { nodeId: NODE, provider: "claude", environmentId: "env-1", sessionId: "a3" },
      componentIds: [componentId],
      consent: true,
    });
    expect(checked.checks).toEqual([expect.objectContaining({ componentId, level: "present" })]);

    fixture.busyScopes = new Set(["acct-1"]);
    await addToSetup(
      fixture,
      { kind: "skill", name: "review", content: "Updated.", managedId: "test-account-review" },
      MY_SETUP_ID,
    );
    await settle(fixture);
    const accountSkill = path.join(accountHome, "skills/review/SKILL.md");
    expect(await fs.readFile(accountSkill, "utf8")).toContain("Review.");
    fixture.busyScopes = new Set();
    await settle(fixture);
    expect(await fs.readFile(accountSkill, "utf8")).toContain("Updated.");
    // Nothing of the account's login was read into or out of a provider home.
    expect(await fs.readFile(path.join(accountHome, ".credentials.json"), "utf8")).toBe(
      '{"token":"account-only"}',
    );
    expect(await exists(path.join(fixture.home, ".claude", ".credentials.json"))).toBe(false);

    // Linked again: the account's receipts are forgotten, the host copy is left alone.
    await fs.rm(path.join(accountHome, "skills"), { recursive: true });
    await fs.symlink(hostSkills, path.join(accountHome, "skills"));
    await settle(fixture);
    state = await fixture.storage.capabilities.loadCapabilityState();
    expect(Object.values(state.receipts).some((receipt) => receipt.accountHomeId)).toBe(false);
    expect(await exists(path.join(hostSkills, "review", "SKILL.md"))).toBe(true);
  });
});

describe("launch deliveries for targets with their own copies", () => {
  test("a container reads its staged record, so a drifted host copy does not block it", async () => {
    const fixture = await makeFixture();
    const packageId = await addToSetup(
      fixture,
      { kind: "skill", name: "lint", content: "Lint it." },
      MY_SETUP_ID,
      true,
    );
    const hostSkill = path.join(fixture.home, ".claude", "skills", "lint", "SKILL.md");
    expect(await exists(hostSkill)).toBe(true);
    const staging = await fixture.service.prepareContainerStaging({
      environmentId: "env-c",
      projectId: "proj-1",
      providers: ["claude"],
      stages: ["claude"],
    });
    const record = await stageContainerCapabilities(
      staging.plan,
      fixture.service.artifacts,
      path.join(fixture.dir, "revision"),
    );
    expect(record.items.map((item) => item.status)).toEqual(["staged"]);
    fixture.container.evidence = {
      containerId: "ctr-1",
      inputsRevision: "rev-1",
      labelDigest: record.digest,
      record,
    };
    await fs.writeFile(hostSkill, "Edited on the host.");
    const launch = {
      environmentId: "env-c",
      projectId: "proj-1",
      environmentIncarnation: "ctr-1",
      provider: "claude" as const,
      sessionKey: "c1",
    };

    expect((await fixture.service.preflightSession(launch))?.launchBlockers).toEqual([]);
    const recorded = Object.values(
      (await fixture.storage.capabilities.loadCapabilityState()).launches,
    ).find((row) => row.sessionKey === "c1");
    expect(recorded?.deliveries).toEqual([
      {
        packageId,
        componentId: record.items[0]!.componentId,
        locationId: "container:claude-user-skills",
        digest: record.items[0]!.digest!,
      },
    ]);
    const target = { nodeId: NODE, provider: "claude", environmentId: "env-c" };
    const checked = await fixture.service.verify({
      target: { ...target, sessionId: "c1" },
      componentIds: [record.items[0]!.componentId],
      consent: true,
    });
    expect(checked.checks).toEqual([expect.objectContaining({ level: "present" })]);
    const installed = await fixture.service.getSessionView({ target, sessionKey: "c1" });
    expect(installed.effective?.target.environmentIncarnation).toBe("ctr-1");
    expect(installed.effective?.manifestDigest).toBe(record.digest);
    fixture.environments = [
      { id: "env-c", projectId: "proj-1", environmentType: "containerized", containerId: "ctr-2" },
    ];
    fixture.container.evidence = { ...fixture.container.evidence, containerId: "ctr-2" };
    const stale = await fixture.service.verify({
      target: { ...target, sessionId: "c1" },
      componentIds: [record.items[0]!.componentId],
      consent: true,
    });
    expect(stale.checks).toEqual([expect.objectContaining({ level: "requested" })]);
    // The host itself does read the edited copy.
    await expect(
      fixture.service.preflightSession({
        environmentId: "env-h",
        provider: "claude",
        sessionKey: "h1",
      }),
    ).rejects.toThrow("not verified on this machine");
  });

  test("a container staged with an older revision is blocked with the rebuild remedy", async () => {
    const fixture = await makeFixture();
    await addToSetup(
      fixture,
      { kind: "skill", name: "lint", content: "Lint it." },
      MY_SETUP_ID,
      true,
    );
    const staging = await fixture.service.prepareContainerStaging({
      environmentId: "env-c",
      providers: ["claude"],
      stages: ["claude"],
    });
    const record = await stageContainerCapabilities(
      staging.plan,
      fixture.service.artifacts,
      path.join(fixture.dir, "revision"),
    );
    // The host copy is intact; only the container's record is behind.
    fixture.container.evidence = {
      containerId: "ctr-1",
      inputsRevision: "rev-1",
      labelDigest: record.digest,
      record: {
        ...record,
        items: record.items.map((item) => ({ ...item, packageDigest: `sha256:${"0".repeat(64)}` })),
      },
    };
    await expect(
      fixture.service.preflightSession({
        environmentId: "env-c",
        environmentIncarnation: "ctr-1",
        provider: "claude",
        sessionKey: "c1",
      }),
    ).rejects.toThrow("staged with an older revision of lint; rebuild it");
  });

  test("a worktree's matching project copy satisfies a required component and is recorded", async () => {
    const fixture = await makeFixture();
    const { worktree } = await repository(fixture);
    fixture.environments = [
      { id: "env-w", projectId: "proj-1", environmentType: "local", worktreePath: worktree },
    ];
    const toolkit = await fixture.service.setSetup({ setup: { name: "Project tools" } });
    const packageId = await addToSetup(
      fixture,
      { kind: "skill", name: "docs", content: "Write docs." },
      toolkit.id,
      true,
    );
    await fixture.service.assignSetup({
      scope: "project",
      scopeId: "proj-1",
      setupIds: [toolkit.id],
    });
    await settle(fixture);
    // Nothing machine-wide: the worktree's own copy is the delivery.
    expect(await exists(path.join(fixture.home, ".claude", "skills", "docs"))).toBe(false);
    const launch = {
      environmentId: "env-w",
      projectId: "proj-1",
      provider: "claude" as const,
      sessionKey: "w1",
    };
    expect((await fixture.service.preflightSession(launch))?.launchBlockers).toEqual([]);
    const state = await fixture.storage.capabilities.loadCapabilityState();
    const receipt = Object.values(state.receipts).find(
      (entry) => entry.environmentId === "env-w" && entry.locationId === "project-claude-skills",
    );
    expect(
      Object.values(state.launches).find((row) => row.sessionKey === "w1")?.deliveries,
    ).toEqual([
      {
        packageId,
        componentId: receipt!.componentId,
        locationId: "project-claude-skills",
        digest: receipt!.digest,
        claudeSkillNameDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      },
    ]);
  });
});

test.each(["tracked", "linked"])("unassignment keeps a %s skill and its receipt", async (kind) => {
  const fixture = await makeFixture();
  const { main, worktree } = await repository(fixture);
  fixture.environments = [
    { id: "env-a", projectId: "proj-1", environmentType: "local", worktreePath: worktree },
  ];
  const setup = await fixture.service.setSetup({ setup: { name: "Scoped tools" } });
  const packageId = await addToSetup(
    fixture,
    { kind: "skill", name: "proof", content: "Keep me." },
    setup.id,
  );
  await fixture.service.assignSetup({ scope: "project", scopeId: "proj-1", setupIds: [setup.id] });
  await settle(fixture);
  const relative = ".claude/skills/proof/SKILL.md";
  const file = path.join(worktree, relative);
  const before = await fs.readFile(file, "utf8");
  if (kind === "tracked") {
    await git(worktree, "add", "-f", "--", relative);
  } else {
    await fs.cp(
      path.join(worktree, ".claude/skills/proof"),
      path.join(main, ".claude/skills/proof"),
      { recursive: true },
    );
    await fs.rename(path.join(worktree, ".claude"), path.join(fixture.dir, "saved-claude"));
    await fs.symlink(path.join(main, ".claude"), path.join(worktree, ".claude"));
  }
  const beforeIndex = await git(worktree, "ls-files", "--stage");
  await fixture.service.assignSetup({ scope: "project", scopeId: "proj-1", setupIds: [] });
  await settle(fixture);
  expect(await fs.readFile(file, "utf8")).toBe(before);
  expect(await git(worktree, "ls-files", "--stage")).toBe(beforeIndex);
  expect(
    Object.values((await fixture.storage.capabilities.loadCapabilityState()).receipts).some(
      (receipt) => receipt.packageId === packageId && receipt.environmentId === "env-a",
    ),
  ).toBe(true);
});

test.each([
  ["skill", ".claude/skills/proof/.orkestrator-capability.json"],
  ["command", ".claude/commands/.orkestrator-capabilities.json"],
] as const)(
  "required scoped %s needs current ownership even when its contents are identical",
  async (kind, marker) => {
    const fixture = await makeFixture();
    const { worktree } = await repository(fixture);
    fixture.environments = [
      { id: "env-a", projectId: "proj-1", environmentType: "local", worktreePath: worktree },
    ];
    const setup = await fixture.service.setSetup({ setup: { name: "Scoped proof" } });
    await addToSetup(fixture, { kind, name: "proof", content: "Proof." }, setup.id, true);
    await fixture.service.assignSetup({
      scope: "project",
      scopeId: "proj-1",
      setupIds: [setup.id],
    });
    await settle(fixture);
    const launch = {
      environmentId: "env-a",
      projectId: "proj-1",
      provider: "claude" as const,
      sessionKey: "proof",
    };
    await expect(fixture.service.preflightSession(launch)).resolves.toBeTruthy();
    await fs.unlink(path.join(worktree, marker));
    await expect(fixture.service.preflightSession(launch)).rejects.toThrow("not verified");
  },
);

test("executable Markdown has a stable installed digest and replay requires ownership", async () => {
  const fixture = await makeFixture();
  const files = validatePackageFiles([
    { path: "commands/proof.md", content: Buffer.from("Proof."), executable: true },
  ]);
  const artifactDigest = await fixture.service.artifacts.put(files);
  const executor = new CapabilityExecutor({
    storage: fixture.storage,
    artifacts: fixture.service.artifacts,
    homes: () => testCapabilityHomes(fixture.home),
  });
  const target: NodePlanTarget = {
    key: "proof",
    action: "install",
    kind: "command",
    locationId: "claude-user-commands",
    componentId: "managed:proof#command:proof",
    packageId: "managed:proof",
    componentName: "proof",
    pathOrKey: "commands/proof.md",
    artifactDigest,
  };
  const [wrote] = await executor.apply([target]);
  expect(wrote?.status).toBe("installed-next-session");
  const dir = path.join(fixture.home, ".claude/commands");
  const location = capabilityLocation(target.locationId!)!;
  expect(await installedDigest(location, dir, "proof.md")).toBe(wrote!.digest!);
  expect((await executor.apply([target]))[0]?.replayed).toBe(true);
  await fs.unlink(path.join(dir, ".orkestrator-capabilities.json"));
  expect((await executor.apply([target]))[0]?.status).toBe("drifted");
  expect((await executor.apply([{ ...target, force: true }]))[0]?.replayed).toBeUndefined();
  expect((await executor.apply([target]))[0]).toMatchObject({
    replayed: true,
    digest: wrote?.digest,
  });

  const revision = path.join(fixture.dir, "container-proof");
  const record = await stageContainerCapabilities(
    {
      digest: "proof-plan",
      undeliverable: [],
      stages: ["claude"],
      providers: ["claude"],
      items: [
        {
          key: target.key,
          packageId: target.packageId,
          componentId: target.componentId,
          packageDigest: artifactDigest,
          componentName: "proof",
          pathOrKey: target.pathOrKey,
          kind: "command",
          layout: "file",
          locationId: target.locationId!,
          relative: "claude-config/commands",
          providers: ["claude"],
        },
      ],
    },
    fixture.service.artifacts,
    revision,
  );
  expect(record.items[0]).toMatchObject({ status: "staged", digest: wrote?.digest });
  expect(
    await installedDigest(location, path.join(revision, "claude-config/commands"), "proof.md"),
  ).toBe(wrote!.digest!);
});

test("container staging preserves the first same-named component from a package", async () => {
  const fixture = await makeFixture();
  const files = validatePackageFiles([
    { path: "a/skills/review/SKILL.md", content: Buffer.from("first"), executable: false },
    { path: "b/skills/review/SKILL.md", content: Buffer.from("second"), executable: false },
  ]);
  const packageDigest = await fixture.service.artifacts.put(files);
  const revision = path.join(fixture.dir, "collision-revision");
  const record = await stageContainerCapabilities(
    {
      digest: "plan",
      undeliverable: [],
      stages: ["claude"],
      providers: ["claude"],
      items: ["a", "b"].map((id) => ({
        key: id,
        packageId: "managed:proof",
        componentId: `managed:proof#skill:${id}`,
        packageDigest,
        componentName: "review",
        pathOrKey: `${id}/skills/review`,
        kind: "skill",
        layout: "directory",
        locationId: "claude-user-skills",
        relative: "claude-config/skills",
        providers: ["claude"],
      })),
    },
    fixture.service.artifacts,
    revision,
  );
  expect(record.items.map((item) => item.status)).toEqual(["staged", "collision"]);
  expect(
    await fs.readFile(path.join(revision, "claude-config/skills/review/SKILL.md"), "utf8"),
  ).toBe("first");
});
