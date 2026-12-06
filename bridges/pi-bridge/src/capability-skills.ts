/**
 * Agent Capabilities session-private skills and prompt templates for Pi
 * (docs/architecture/agent-capabilities-management.md, "Session-private
 * delivery"; 8314 task 2).
 *
 * The backend stages the skills and prompt templates a session's setups
 * select for that session alone into a content-addressed directory it owns
 * (the same Orkestrator session plugin a Claude session receives) and names
 * it on each of that session's prompts as `capabilityPlugins`. This bridge
 * passes the directory's `skills/` folder to Pi's resource loader as the
 * session's own `additionalSkillPaths`. The bridge snapshots its `commands/`
 * templates at admission and supplies them through `promptsOverride`. The SDK keeps both per
 * session. Nothing is written into the shared Pi home, so no other Pi
 * session, provider or account sees them.
 *
 * A prompt names paths, so they are accepted only from inside the root the
 * backend named at launch (`ORKESTRATOR_CAPABILITY_SESSION_PLUGINS_DIR`),
 * only as that root's own content-addressed children (no link, no nesting),
 * and only for the `skills/` and `commands/` directories each holds. A
 * read-only turn or a coordinator loads none: their boundary admits only the
 * skills they already read.
 *
 * Runtime proof comes from what the SDK itself loaded: each attach and
 * resource reload records the skills and templates the session's resource
 * loader resolved (names and files), served on the no-touch
 * `GET /session/:id/capability-evidence` route. The backend matches a path
 * inside the content-addressed directory it staged, which binds the loaded
 * bytes rather than a name.
 */
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type {
  LoadSkillsResult,
  PromptTemplate,
  ResourceDiagnostic,
} from "@earendil-works/pi-coding-agent";
import {
  CAPABILITY_SESSION_PLUGINS_DIR_ENV,
  MAX_CAPABILITY_SESSION_PLUGINS,
  type CapabilitySessionPlugin,
} from "@orkestrator/protocol/capability-resources";
import {
  MAX_CAPABILITY_EVIDENCE_BYTES,
  MAX_CAPABILITY_EVIDENCE_ENTRIES,
  MAX_CAPABILITY_EVIDENCE_NAME,
  MAX_CAPABILITY_EVIDENCE_PATH,
  type CapabilitySessionEvidence,
} from "@orkestrator/protocol/capability-evidence";
import {
  canonicalSessionPluginDirectory,
  readVerifiedSessionPlugin,
} from "@orkestrator/protocol/node/capability-session-plugin";
import { createLogger } from "@orkestrator/protocol/logger";
import { loadSkills, parseFrontmatter } from "./pi-sdk.js";
import type { SessionState } from "./state.js";

const log = createLogger("bridge.pi");

/** The prompt body's `capabilityPlugins`, bounded; anything else is dropped. */
export function parseCapabilityPlugins(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (entry): entry is string =>
        typeof entry === "string" && entry.length > 0 && entry.length <= 4096,
    )
    .slice(0, MAX_CAPABILITY_SESSION_PLUGINS);
}

/** The directories a session's private plugins give Pi, in the order they were named. */
export interface CapabilityResourcePaths {
  /** Each accepted plugin's `skills/`. */
  skills: string[];
  /** Each accepted plugin's `commands/`, where the plugin keeps prompt templates. */
  prompts: string[];
  templates?: CapabilityPromptSnapshot;
}

export interface CapabilityPromptSnapshot {
  readonly revision: string;
  readonly prompts: readonly PromptTemplate[];
  readonly proof: ReadonlyMap<string, { content: string; treeDigest: string }>;
}

/**
 * The skill and prompt template directories a session's private plugins give
 * Pi. A path outside the backend's root, a link, or a plugin without either
 * folder is refused and logged (content-free), never followed.
 */
export async function capabilitySessionResourcePaths(
  plugins: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  bindings: readonly CapabilitySessionPlugin[] = [],
): Promise<CapabilityResourcePaths> {
  const accepted: CapabilityResourcePaths = { skills: [], prompts: [] };
  if (plugins.length === 0 && bindings.length === 0) return accepted;
  const root = env[CAPABILITY_SESSION_PLUGINS_DIR_ENV];
  if (!root || !isAbsolute(root)) {
    if (bindings.length) throw new Error("No session capability root");
    log.warn("capability-skills.refused", { reason: "no-root", count: plugins.length });
    return accepted;
  }
  const realRoot = await realpath(root).catch(() => undefined);
  if (!realRoot) {
    if (bindings.length) throw new Error("Missing session capability root");
    log.warn("capability-skills.refused", { reason: "root-missing", count: plugins.length });
    return accepted;
  }
  const verified = await Promise.all(
    bindings.map((binding) => readVerifiedSessionPlugin(binding, realRoot)),
  );
  const privatePaths = bindings.length ? verified.map((plugin) => plugin.directory) : plugins;
  for (const plugin of privatePaths) {
    const resources = await acceptableResources(plugin, realRoot);
    if (resources === "refused") {
      if (bindings.length) throw new Error("Session capability directory changed");
      log.warn("capability-skills.refused", { reason: "outside-root", count: 1 });
      continue;
    }
    if (resources.skills && !accepted.skills.includes(resources.skills))
      accepted.skills.push(resources.skills);
    if (resources.prompts && !accepted.prompts.includes(resources.prompts))
      accepted.prompts.push(resources.prompts);
  }
  if (accepted.prompts.length > 0 && verified.length > 0)
    accepted.templates = verifiedPromptSnapshot(accepted.prompts, verified);

  return accepted;
}

/**
 * The plugin's `skills/` and `commands/` directories, each only when present
 * and not a link; `refused` when the plugin itself is not acceptable.
 */
async function acceptableResources(
  path: string,
  realRoot: string,
): Promise<{ skills?: string; prompts?: string } | "refused"> {
  const plugin = await canonicalSessionPluginDirectory(path, realRoot).catch(() => undefined);
  if (!plugin) return "refused";
  const directory = async (name: string): Promise<string | undefined | "refused"> => {
    const target = join(plugin, name);
    try {
      const entry = await lstat(target);
      if (entry.isSymbolicLink()) return "refused";
      return entry.isDirectory() ? target : undefined;
    } catch {
      // A plugin carrying only skills, or only templates, has nothing else for Pi.
      return undefined;
    }
  };
  const skills = await directory("skills");
  const prompts = await directory("commands");
  if (skills === "refused" || prompts === "refused") return "refused";
  return { ...(skills ? { skills } : {}), ...(prompts ? { prompts } : {}) };
}

type PrivateSetState = Pick<
  SessionState,
  "capabilitySkillPaths" | "capabilityPromptPaths" | "capabilityTemplates" | "readOnly" | "policy"
>;

/** A read-only turn or a coordinator holds none: its boundary admits only what it already reads. */
function holdsPrivateResources(state: Pick<SessionState, "readOnly" | "policy">): boolean {
  return state.readOnly !== true && state.policy?.id !== "coordinator-read-only";
}

/** The private skill directories this session's resource loader takes now. */
export function effectiveCapabilitySkillPaths(
  state: Pick<SessionState, "capabilitySkillPaths" | "readOnly" | "policy">,
): string[] {
  return holdsPrivateResources(state) ? (state.capabilitySkillPaths ?? []) : [];
}

/** The private prompt template directories this session's resource loader takes now. */
export function effectiveCapabilityPromptPaths(
  state: Pick<SessionState, "capabilityPromptPaths" | "readOnly" | "policy">,
): string[] {
  return holdsPrivateResources(state) ? (state.capabilityPromptPaths ?? []) : [];
}

/** Both private sets this session's resource loader takes now. */
export function effectiveCapabilityResources(state: PrivateSetState): CapabilityResourcePaths {
  return {
    skills: effectiveCapabilitySkillPaths(state),
    prompts: effectiveCapabilityPromptPaths(state),
    ...(holdsPrivateResources(state) && state.capabilityTemplates
      ? { templates: state.capabilityTemplates }
      : {}),
  };
}

function samePaths(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((path, index) => b[index] === path);
}

/** True when the live session was built with another private set than it should hold. */
export function capabilitySkillsNeedRebuild(
  state: PrivateSetState &
    Pick<
      SessionState,
      "capabilitySkillPathsLoaded" | "capabilityPromptPathsLoaded" | "capabilityTemplatesLoaded"
    >,
  wanted = effectiveCapabilityResources(state),
): boolean {
  return (
    !samePaths(wanted.skills, state.capabilitySkillPathsLoaded ?? []) ||
    !samePaths(wanted.prompts, state.capabilityPromptPathsLoaded ?? []) ||
    wanted.templates?.revision !== state.capabilityTemplatesLoaded?.revision
  );
}

/**
 * Pi keeps the first skill by name. Reuse its discovery rules for private
 * paths alone so the selected copy wins when merging the resolved lists.
 */
export function preferCapabilitySkills(
  skillPaths: string[],
  cwd: string,
  agentDir: string,
): (base: LoadSkillsResult) => LoadSkillsResult {
  return (base) => {
    const selected = loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false });
    const names = new Set(selected.skills.map((skill) => skill.name));
    return {
      skills: [...selected.skills, ...base.skills.filter((skill) => !names.has(skill.name))],
      diagnostics: base.diagnostics,
    };
  };
}

/**
 * One prompt template file as Pi 1.8's loader reads it (`loadTemplateFromFile`
 * in `core/prompt-templates.js`, which the SDK does not export): the file name
 * without `.md`, the frontmatter `description` or else the body's first
 * non-empty line cut to 60 characters, the frontmatter `argument-hint`, and
 * the body. Undefined for a file Pi would skip.
 */
function readPromptTemplate(
  filePath: string,
  baseDir: string,
  text: string,
): PromptTemplate | undefined {
  let frontmatter: Record<string, unknown>;
  let body: string;
  try {
    ({ frontmatter, body } = parseFrontmatter(text));
  } catch {
    return undefined;
  }
  let description = typeof frontmatter.description === "string" ? frontmatter.description : "";
  if (!description) {
    const firstLine = body.split("\n").find((line) => line.trim());
    if (firstLine) description = firstLine.length > 60 ? `${firstLine.slice(0, 60)}...` : firstLine;
  }
  const argumentHint =
    typeof frontmatter["argument-hint"] === "string" ? frontmatter["argument-hint"] : undefined;
  return {
    name: basename(filePath).replace(/\.md$/, ""),
    description,
    ...(argumentHint ? { argumentHint } : {}),
    content: body,
    sourceInfo: {
      path: filePath,
      source: "local",
      scope: "temporary",
      origin: "top-level",
      baseDir,
    },
    filePath,
  };
}

/**
 * Capture private templates at admission. The SDK's shared-resource reload
 * only uses this snapshot, even if the staged files are replaced meanwhile.
 */
function verifiedPromptSnapshot(
  promptPaths: readonly string[],
  plugins: readonly Awaited<ReturnType<typeof readVerifiedSessionPlugin>>[],
): CapabilityPromptSnapshot {
  const prompts: PromptTemplate[] = [];
  const names = new Set<string>();
  const proof = new Map<string, { content: string; treeDigest: string }>();
  const hash = createHash("sha256");
  for (const plugin of plugins) {
    const commands = join(plugin.directory, "commands");
    if (!promptPaths.includes(commands)) continue;
    for (const file of plugin.files.sort((a, b) => a.path.localeCompare(b.path))) {
      if (!/^commands\/[^/]+\.md$/.test(file.path)) continue;
      const filePath = join(plugin.directory, file.path);
      const template = readPromptTemplate(filePath, commands, file.content.toString("utf8"));
      if (!template || names.has(template.name)) continue;
      names.add(template.name);
      const binding = plugin.treeDigest;
      proof.set(filePath, { content: template.content, treeDigest: binding });
      hash.update(JSON.stringify([filePath, binding]));
      prompts.push(template);
    }
  }
  return { prompts, proof, revision: hash.digest("hex") };
}

/** Private copies win by name. The SDK is never given their directories to scan. */
export function preferCapabilityPrompts(
  snapshot: CapabilityPromptSnapshot,
  directories: readonly string[],
) {
  const names = new Set(snapshot.prompts.map((prompt) => prompt.name));
  const roots = new Set(directories);
  return (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => ({
    prompts: [
      ...snapshot.prompts.map((prompt) => ({ ...prompt, sourceInfo: { ...prompt.sourceInfo } })),
      ...base.prompts.filter(
        (prompt) => !names.has(prompt.name) && !roots.has(dirname(prompt.filePath)),
      ),
    ],
    diagnostics: base.diagnostics,
  });
}

function text(value: unknown, limit: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= limit ? value : undefined;
}

/** A resolved skill or template as the SDK reports it; only the name and file are read. */
type LoadedFile = { name?: unknown; filePath?: unknown; content?: unknown };

/**
 * Records the private sets the resource loader used and the skills and
 * prompt templates it actually resolved. Names and files only. The session's
 * own rows are reported first, so a bounded report never drops them for
 * shared ones.
 */
export function noteCapabilityLoad(
  state: SessionState,
  loadedWith: CapabilityResourcePaths,
  loaded: { skills: readonly LoadedFile[]; prompts?: readonly LoadedFile[] },
  now: () => string = () => new Date().toISOString(),
): void {
  state.capabilitySkillPathsLoaded = [...loadedWith.skills];
  state.capabilityPromptPathsLoaded = [...loadedWith.prompts];
  state.capabilityTemplatesLoaded = loadedWith.templates;
  const snapshot: NonNullable<SessionState["capabilityEvidence"]> = {
    generation: (state.capabilityEvidence?.generation ?? 0) + 1,
    loadedAt: now(),
    loadedSkills: [],
    loadedPrompts: [],
  };
  // Reserve space for response metadata, delimiters and the truncation flags.
  // A skill row is encoded both as an object and as a name in the skills array.
  let remaining = MAX_CAPABILITY_EVIDENCE_BYTES - 1024;
  const add = (kind: "skill" | "prompt", file: LoadedFile) => {
    const rows = kind === "skill" ? snapshot.loadedSkills : snapshot.loadedPrompts;
    const name = text(file.name, MAX_CAPABILITY_EVIDENCE_NAME);
    const path = text(file.filePath, MAX_CAPABILITY_EVIDENCE_PATH);
    if (name && path && rows.length < MAX_CAPABILITY_EVIDENCE_ENTRIES) {
      const approved = kind === "prompt" ? loadedWith.templates?.proof.get(path) : undefined;
      const row = {
        name,
        path,
        ...(approved && approved.content === file.content
          ? { treeDigest: approved.treeDigest }
          : {}),
      };
      const bytes =
        Buffer.byteLength(JSON.stringify(row)) +
        (kind === "skill" ? Buffer.byteLength(JSON.stringify(name)) + 2 : 1);
      if (bytes <= remaining) {
        rows.push(row);
        remaining -= bytes;
        return;
      }
    }
    if (kind === "skill") snapshot.loadedSkillsIncomplete = true;
    else snapshot.loadedPromptsIncomplete = true;
  };
  const skillRoots = new Set(loadedWith.skills);
  const promptRoots = new Set(loadedWith.prompts);
  // A skill is `<root>/<name>/SKILL.md`; a template is `<root>/<name>.md`.
  const privateSkill = (file: LoadedFile) =>
    typeof file.filePath === "string" && skillRoots.has(dirname(dirname(file.filePath)));
  const privatePrompt = (file: LoadedFile) =>
    typeof file.filePath === "string" && promptRoots.has(dirname(file.filePath));
  const prompts = loaded.prompts ?? [];
  for (const skill of loaded.skills) if (privateSkill(skill)) add("skill", skill);
  for (const prompt of prompts) if (privatePrompt(prompt)) add("prompt", prompt);
  for (const skill of loaded.skills) if (!privateSkill(skill)) add("skill", skill);
  for (const prompt of prompts) if (!privatePrompt(prompt)) add("prompt", prompt);
  state.capabilityEvidence = snapshot;
}

/** The route's body: `missing` for an unknown session, `none` before the first load. */
export function capabilityEvidenceBody(
  state: Pick<SessionState, "capabilityEvidence"> | undefined,
): CapabilitySessionEvidence | { state: "missing" } | { state: "none" } {
  if (!state) return { state: "missing" };
  const evidence = state.capabilityEvidence;
  if (!evidence) return { state: "none" };
  return {
    state: "evidence",
    generation: evidence.generation,
    loadedAt: evidence.loadedAt,
    // Pi loads no plugins; the session's skills carry their own paths.
    plugins: [],
    skills: evidence.loadedSkills.map((skill) => skill.name),
    loadedSkills: evidence.loadedSkills.map((skill) => ({ ...skill })),
    ...(evidence.loadedSkillsIncomplete ? { loadedSkillsIncomplete: true } : {}),
    loadedPrompts: evidence.loadedPrompts.map((prompt) => ({ ...prompt })),
    ...(evidence.loadedPromptsIncomplete ? { loadedPromptsIncomplete: true } : {}),
    // Pi has no skill tool to observe; a skill is read like any file.
    usedSkills: [],
  };
}
