import {
  capabilityTreeDigest,
  readSessionPluginTree,
} from "@orkestrator/protocol/node/capability-session-plugin";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_SESSION_PLUGINS_DIR_ENV } from "@orkestrator/protocol/capability-resources";
import {
  capabilityEvidenceBody,
  capabilitySessionResourcePaths,
  capabilitySkillsNeedRebuild,
  effectiveCapabilityPromptPaths,
  effectiveCapabilitySkillPaths,
  noteCapabilityLoad,
  parseCapabilityPlugins,
  preferCapabilityPrompts,
} from "./capability-skills.js";
import { MAX_CAPABILITY_EVIDENCE_BYTES } from "@orkestrator/protocol/capability-evidence";
import { newSessionState } from "./agent-session.js";

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-capability-skills-")));
  roots.push(base);
  const root = join(base, "capability-session-plugins");
  const plugin = join(root, "0123456789abcdef0123");
  await mkdir(join(plugin, "skills", "ork-one"), { recursive: true });
  return { base, root, plugin, env: { [CAPABILITY_SESSION_PLUGINS_DIR_ENV]: root } };
}

describe("parseCapabilityPlugins", () => {
  test("keeps bounded strings, at most four", () => {
    expect(parseCapabilityPlugins(undefined)).toEqual([]);
    expect(parseCapabilityPlugins("x")).toEqual([]);
    expect(parseCapabilityPlugins(["/a", 2, "", "/b", "/c", "/d", "/e"])).toEqual([
      "/a",
      "/b",
      "/c",
      "/d",
    ]);
  });
});

describe("capabilitySessionResourcePaths", () => {
  test("accepts a content-addressed child of the root and gives Pi its skills and templates", async () => {
    const { plugin, env } = await fixture();
    expect(await capabilitySessionResourcePaths([plugin, plugin], env)).toEqual({
      skills: [join(plugin, "skills")],
      prompts: [],
    });
    await mkdir(join(plugin, "commands"), { recursive: true });
    expect(await capabilitySessionResourcePaths([plugin], env)).toEqual({
      skills: [join(plugin, "skills")],
      prompts: [join(plugin, "commands")],
    });
  });

  test("refuses without a root, outside it, a non-digest name and a linked plugin", async () => {
    const { base, root, plugin, env } = await fixture();
    const none = { skills: [], prompts: [] };
    expect(await capabilitySessionResourcePaths([plugin], {})).toEqual(none);
    const outside = join(base, "elsewhere", "0123456789abcdef9999");
    await mkdir(join(outside, "skills"), { recursive: true });
    await mkdir(join(outside, "commands"), { recursive: true });
    const named = join(root, "not-a-digest");
    await mkdir(join(named, "commands"), { recursive: true });
    const linked = join(root, "fedcba9876543210fedc");
    await symlink(outside, linked);
    expect(await capabilitySessionResourcePaths([outside, named, linked, "relative"], env)).toEqual(
      none,
    );
  });

  test("a linked skills or commands folder refuses the whole plugin", async () => {
    const { base, root, env } = await fixture();
    const elsewhere = join(base, "elsewhere-commands");
    await mkdir(elsewhere, { recursive: true });
    const plugin = join(root, "abcdefabcdefabcdef11");
    await mkdir(join(plugin, "skills"), { recursive: true });
    await symlink(elsewhere, join(plugin, "commands"));
    expect(await capabilitySessionResourcePaths([plugin], env)).toEqual({
      skills: [],
      prompts: [],
    });
  });

  test("a plugin with templates only gives Pi no skills", async () => {
    const { root, env } = await fixture();
    const commandsOnly = join(root, "abcdefabcdefabcdef00");
    await mkdir(join(commandsOnly, "commands"), { recursive: true });
    expect(await capabilitySessionResourcePaths([commandsOnly], env)).toEqual({
      skills: [],
      prompts: [join(commandsOnly, "commands")],
    });
  });
});

async function readApprovedPrompts(plugin: string, root: string, env: NodeJS.ProcessEnv) {
  const { files } = await readSessionPluginTree(plugin, root);
  const resources = await capabilitySessionResourcePaths([], env, [
    { directory: plugin, treeDigest: capabilityTreeDigest(files) },
  ]);
  return preferCapabilityPrompts(resources.templates!, resources.prompts);
}

describe("preferCapabilityPrompts", () => {
  test("the staged template wins over a shared namesake, read the way Pi reads it", async () => {
    const { plugin, root, env } = await fixture();
    const commands = join(plugin, "commands");
    await mkdir(join(commands, "nested.md"), { recursive: true });
    await writeFile(
      join(commands, "ork-review.md"),
      "---\ndescription: Staged review\nargument-hint: <file>\n---\nReview $1 carefully.\n",
    );
    await writeFile(join(commands, "ork-plain.md"), "\nSummarise $ARGUMENTS in one line.\n");
    await writeFile(join(commands, "notes.txt"), "not a template");
    const shared = {
      name: "ork-review",
      description: "Shared review",
      content: "Shared body",
      sourceInfo: {
        path: "/shared/ork-review.md",
        source: "local",
        scope: "user",
        origin: "top-level",
      },
      filePath: "/shared/ork-review.md",
    } as const;
    const other = { ...shared, name: "other", filePath: "/shared/other.md" };
    const diagnostics = [{ type: "warning" as const, message: "kept", path: "/x" }];
    const result = (await readApprovedPrompts(plugin, root, env))({
      prompts: [shared, other],
      diagnostics,
    });
    expect(result.prompts.map((prompt) => [prompt.name, prompt.filePath])).toEqual([
      ["ork-plain", join(commands, "ork-plain.md")],
      ["ork-review", join(commands, "ork-review.md")],
      ["other", "/shared/other.md"],
    ]);
    expect(result.prompts[0]).toMatchObject({
      description: "Summarise $ARGUMENTS in one line.",
      content: "\nSummarise $ARGUMENTS in one line.\n",
    });
    expect(result.prompts[1]).toMatchObject({
      description: "Staged review",
      argumentHint: "<file>",
      // Pi's frontmatter parser trims the body after the frontmatter.
      content: "Review $1 carefully.",
    });
    expect(result.diagnostics).toBe(diagnostics);
  });

  test("SDK fallback rows from the staged directory are discarded", async () => {
    const { plugin, root, env } = await fixture();
    const commands = join(plugin, "commands");
    await mkdir(commands, { recursive: true });
    const filePath = join(commands, "ork-kept.md");
    await writeFile(filePath, "Body\n");
    const kept = {
      name: "ork-kept",
      description: "From Pi",
      content: "Stale body",
      sourceInfo: { path: filePath, source: "local", scope: "temporary", origin: "top-level" },
      filePath,
    } as const;
    const result = (await readApprovedPrompts(plugin, root, env))({
      prompts: [kept],
      diagnostics: [],
    });
    expect(result.prompts).toHaveLength(1);
    expect(result.prompts[0]?.content).toBe("Body\n");
  });
});

describe("effective set, rebuild and evidence", () => {
  test("a read-only turn or a coordinator holds no private skills or templates", () => {
    const state = newSessionState();
    state.capabilitySkillPaths = ["/root/digest/skills"];
    state.capabilityPromptPaths = ["/root/digest/commands"];
    expect(effectiveCapabilitySkillPaths(state)).toEqual(["/root/digest/skills"]);
    expect(effectiveCapabilityPromptPaths(state)).toEqual(["/root/digest/commands"]);
    expect(effectiveCapabilitySkillPaths({ ...state, readOnly: true })).toEqual([]);
    expect(effectiveCapabilityPromptPaths({ ...state, readOnly: true })).toEqual([]);
    const coordinator = {
      ...state,
      policy: {
        id: "coordinator-read-only",
        sandbox: "provider",
        approvals: "deny",
        projectResources: false,
        networkAccess: "restricted",
      } as const,
    };
    expect(effectiveCapabilitySkillPaths(coordinator)).toEqual([]);
    expect(effectiveCapabilityPromptPaths(coordinator)).toEqual([]);
  });

  test("rebuild is needed only when the set differs from the build's", () => {
    const state = newSessionState();
    expect(capabilitySkillsNeedRebuild(state)).toBe(false);
    state.capabilitySkillPaths = ["/root/a/skills"];
    expect(capabilitySkillsNeedRebuild(state)).toBe(true);
    noteCapabilityLoad(state, { skills: ["/root/a/skills"], prompts: [] }, { skills: [] });
    expect(capabilitySkillsNeedRebuild(state)).toBe(false);
    state.capabilityPromptPaths = ["/root/a/commands"];
    expect(capabilitySkillsNeedRebuild(state)).toBe(true);
    noteCapabilityLoad(
      state,
      { skills: ["/root/a/skills"], prompts: ["/root/a/commands"] },
      { skills: [] },
    );
    expect(capabilitySkillsNeedRebuild(state)).toBe(false);
    state.capabilitySkillPaths = [];
    expect(capabilitySkillsNeedRebuild(state)).toBe(true);
  });

  test("reserves room for staged evidence and marks byte and row truncation", () => {
    const state = newSessionState();
    const root = "/staged/digest/skills";
    const staged = { name: "private", filePath: `${root}/private/SKILL.md` };
    for (const namePart of ["a", "漢".repeat(4000)]) {
      const shared = Array.from({ length: 300 }, (_, i) => ({
        name: `skill-${i}`,
        filePath: `/shared/${namePart}/${i}/SKILL.md`,
      }));
      noteCapabilityLoad(state, { skills: [root], prompts: [] }, { skills: [...shared, staged] });
      const evidence = capabilityEvidenceBody(state);
      if (evidence.state !== "evidence") throw new Error("Expected evidence");
      expect(evidence.loadedSkillsIncomplete).toBe(true);
      expect(evidence.loadedSkills?.[0]).toEqual({ name: staged.name, path: staged.filePath });
      if (namePart === "a") expect(evidence.loadedSkills).toHaveLength(256);
      else {
        expect(evidence.loadedSkills!.length).toBeGreaterThan(1);
        expect(evidence.loadedSkills!.length).toBeLessThan(25);
      }
      expect(Buffer.byteLength(JSON.stringify(evidence))).toBeLessThanOrEqual(
        MAX_CAPABILITY_EVIDENCE_BYTES,
      );
    }
  });

  test("the evidence body names loaded skills and their files only, per generation", () => {
    expect(capabilityEvidenceBody(undefined)).toEqual({ state: "missing" });
    const state = newSessionState();
    expect(capabilityEvidenceBody(state)).toEqual({ state: "none" });
    noteCapabilityLoad(
      state,
      { skills: [], prompts: [] },
      {
        skills: [
          { name: "ork-one", filePath: "/root/a/skills/ork-one/SKILL.md" },
          { name: 3, filePath: "/ignored" },
        ],
      },
      () => "2026-11-26T00:00:00.000Z",
    );
    noteCapabilityLoad(
      state,
      { skills: [], prompts: ["/root/b/commands"] },
      {
        skills: [{ name: "ork-two", filePath: "/x/ork-two/SKILL.md" }],
        prompts: [
          { name: "shared", filePath: "/home/.pi/agent/prompts/shared.md" },
          { name: "ork-prompt", filePath: "/root/b/commands/ork-prompt.md" },
        ],
      },
      () => "2026-11-26T00:00:01.000Z",
    );
    expect(capabilityEvidenceBody(state)).toEqual({
      state: "evidence",
      generation: 2,
      loadedAt: "2026-11-26T00:00:01.000Z",
      plugins: [],
      skills: ["ork-two"],
      loadedSkills: [{ name: "ork-two", path: "/x/ork-two/SKILL.md" }],
      // The session's own templates are reported first.
      loadedPrompts: [
        { name: "ork-prompt", path: "/root/b/commands/ork-prompt.md" },
        { name: "shared", path: "/home/.pi/agent/prompts/shared.md" },
      ],
      usedSkills: [],
    });
    expect(state.capabilityPromptPathsLoaded).toEqual(["/root/b/commands"]);
  });
});
