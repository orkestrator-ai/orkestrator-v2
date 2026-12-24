/**
 * Orkestrator's own system-level instructions, delivered to every agent
 * provider through its native channel: Claude's appended system prompt, Codex
 * developer instructions, an instruction entry on each OpenCode session, Pi's appended system
 * prompt, Grok's `--rules`, and a system-instructions frame on Cursor prompts
 * (Cursor has no channel that adds to its system prompt).
 *
 * Two blocks, so the providers differ only where they have to:
 *
 * - `GENERAL_AGENT_INSTRUCTIONS` describe Orkestrator itself and are the same
 *   for every provider. Add a rule here unless it only makes sense for one.
 * - Provider-specific lines (Claude's tool and connector rules) live in that
 *   provider's bridge and are passed to `agentSystemInstructions`.
 *
 * Read-only coordinator sessions do not receive the general block: its rules
 * ask the agent to write a file or start containers, which a coordinator
 * delegates to a worker. What a coordinator can show in its own conversation
 * is in its fixed rules instead (`coordinator-context.ts`).
 *
 * The GitHub repository the session works in is one line after the general
 * block (`gitHubRepositoryInstruction`), because it differs per project.
 *
 * The repository's own AGENTS.md is a third block. Every provider reads it,
 * coordinators included: natively where the provider loads it (OpenCode, Pi,
 * and the others when the session turns project resources on), otherwise
 * from `repositoryInstructionsBlock` through the same channel as the general
 * block. Loading it never trusts the checkout's executable configuration
 * (hooks, MCP servers, settings), which stays behind project resources.
 */

import type { GitHubRepositoryRef } from "./github-repository.js";

/**
 * Tool reads also appear in the transcript. Keep scratch images in the
 * workspace until first display, when the backend can pin their bytes.
 */
export const AGENT_IMAGE_PREVIEW_INSTRUCTION = [
  "Orkestrator previews image tool reads and Markdown images in replies. In managed worktrees and containers, for each screenshot or scratch image, even for your own inspection, save the file inside the working directory under .orkestrator/previews/ (Git-ignored, create as needed) or the project's designated Git-ignored preview folder. Use a unique filename each time.",
  "Copy /tmp images there before using view_image or Read. Use the copy's absolute path for tools and Markdown. Keep it for later viewing.",
  "Preview roots are Orkestrator-managed workspace storage and the container's /workspace. Project-home checkouts are excluded from host preview reads, even when they are the working directory, so files there cannot be previewed from a local Markdown path.",
].join(" ");

/** Orkestrator shows files in the working directory; it opens no remote document service. */
export const AGENT_DOCUMENT_INSTRUCTION =
  "When the user asks for a document (a report, design doc, plan, analysis, guide, or other writing to keep), prefer writing it as a Markdown file in a `docs/` folder at the root of the working directory, and tell the user the file's path. Project instructions (such as AGENTS.md or CLAUDE.md), local skills, and the user's own request take priority over this default when they say where or how to write documents.";

/**
 * The Docker label an agent puts on every throwaway container, volume and
 * network it creates, with one id per session as its value, so that cleanup
 * can remove exactly what the session started. Distinct from the
 * `orkestrator-owner` family Orkestrator itself puts on environment
 * containers, which agents must never touch.
 */
export const AGENT_DOCKER_SESSION_LABEL = "orkestrator.agent-session";

/**
 * A local environment and the user's other sessions share the host's Docker
 * daemon. Self-improvement theme `insight:shared-docker-host-hygiene`: one
 * agent ran `docker volume prune`, putting other sessions' unreferenced volumes
 * at risk, and another left two Postgres containers running after it finished.
 */
export const AGENT_SHARED_DOCKER_INSTRUCTION = [
  "Any Docker daemon you can reach is shared with the user's other sessions and with Orkestrator's own environments.",
  "Never run any Docker prune command or alias, with or without filters. This includes `docker system prune`, `docker volume prune`, `docker container prune`, `docker network prune`, `docker image prune`, `docker builder prune` and `docker buildx prune`. Never stop or remove a container, volume or network you did not create in this session.",
  `Generate one collision-resistant id per session (for example, with \`openssl rand -hex 16\`). Save it as \`session_id\` and reuse it. Pass \`--label "${AGENT_DOCKER_SESSION_LABEL}=$session_id"\` when creating throwaway containers, named volumes and networks. Keep a record of what you create. Do not borrow anonymous volumes from other containers.`,
  `For a throwaway Compose stack, record a unique project name such as \`$session_id-db\` and use it with \`docker compose -p "$project" up\`. Label each service and each new named volume and network in the Compose configuration with \`${AGENT_DOCKER_SESSION_LABEL}=$session_id\` (substitute the id). Verify the resolved configuration creates project-scoped resources. Declare any intentionally reused volumes or networks external and leave them alone.`,
  `Before you finish, unless the user asked to keep the resources, list your containers with \`docker ps -aq --filter "label=${AGENT_DOCKER_SESSION_LABEL}=$session_id"\`. For each returned id you created, pass it as the argument to \`docker rm -f -v "$container_id"\` to also remove its anonymous volumes. This includes Compose containers. Once the service containers are gone, run \`docker compose -p "$project" down\` with the same configuration for each project you started. Never add \`--volumes\` or \`-v\` to Compose down. Explicit volume names can refer to data outside that project.`,
  `Use \`docker volume ls -q --filter "label=${AGENT_DOCKER_SESSION_LABEL}=$session_id"\` and \`docker network ls -q --filter "label=${AGENT_DOCKER_SESSION_LABEL}=$session_id"\`. For each matching resource you created, pass its name or id to \`docker volume rm "$volume_name"\` or \`docker network rm "$network_id"\`, respectively. Skip removal when a list is empty, repeat the lists to verify cleanup, and report anything that failed to come down.`,
  "Leave a stack you found already running, such as one the environment's setup started, as it is. If you keep anything running, tell the user what and how to stop it.",
].join(" ");

/**
 * The fields of each chart kind, beside the common `schemaVersion`, `kind`,
 * `title` and `description`. One example alone is not enough: given only a donut,
 * a real session guessed a bar chart's fields and failed validation.
 */
export const AGENT_CHART_SPEC_SHAPES =
  "bar: xAxis:{kind:'category',label},yAxis:{label,unit?},categories:[{id,label}],series:[{id,label,group?,points:[{categoryId,value|null,low?,high?}]}] (a point per category),orientation?:'horizontal',layout?:'small-multiples',sort?:'descending'; " +
  "donut: valueLabel,unit?,slices:[{id,label,value}]; " +
  "scatter: xAxis:{kind:'number',label,unit?},yAxis,series:[{id,label,points:[{x,y}]}]; " +
  "line, area: same, or xAxis 'utc-time', y|null";

/** A small valid `chart` fence body; a test parses it with the real validator. */
export const AGENT_CHART_FENCE_EXAMPLE =
  '{"schemaVersion":1,"kind":"bar","layout":"small-multiples","title":"Scores","description":"","xAxis":{"kind":"category","label":"Test"},"yAxis":{"label":"%"},"categories":[{"id":"go","label":"Go"}],"series":[{"id":"a","label":"A2","group":"Acme","points":[{"categoryId":"go","value":72}]},{"id":"b","label":"B1","group":"Bolt","points":[{"categoryId":"go","value":66}]}]}';

/** What makes a chart readable, for every provider and either way of drawing one. */
export const AGENT_CHART_DESIGN_INSTRUCTION =
  "Design a chart to be read at a glance: bars to compare, lines for change over time, a table when exact values matter, never two y-axes. Title it with what it measures and state the finding in your reply; order categories by value unless they have their own order; use few series and split more into small multiples.";

/**
 * Which visual to use for what. Fences need no tools, so their rules are
 * here. The artifact rules travel with the artifact tools instead
 * (`create_artifact`'s description holds each kind's rules, network-bytes
 * 2030): a session without the tools needs none of them, and one with them
 * reads them in the tool list. This block keeps a one-line pointer.
 */
export const AGENT_VISUAL_OUTPUT_INSTRUCTION = [
  "Orkestrator displays rich visuals directly in the conversation; choose one when it helps answer the question.",
  `Flows, architecture, sequences and relationships: a \`mermaid\` code fence. Standard bar, line, area, scatter and donut charts: a \`chart\` code fence holding one JSON object with schemaVersion 1, kind, title and description; ${AGENT_CHART_SPEC_SHAPES}. For example: ${AGENT_CHART_FENCE_EXAMPLE}.`,
  AGENT_CHART_DESIGN_INSTRUCTION,
  "When this session has the Orkestrator artifact tools, use them for a durable visual, a custom report or layout, or one that needs JavaScript; create_artifact describes each kind.",
  "Use ordinary images only for photographs, screenshots and requested image files.",
  "HTML, SVG and JavaScript code fences are shown as source and a file path alone publishes nothing: a visual is in the conversation only once publish_artifact succeeds. If verification is unavailable, say so and use a Mermaid or chart fence.",
].join(" ");

/** The block every provider receives, in order. */
export const GENERAL_AGENT_INSTRUCTIONS: readonly string[] = [
  AGENT_VISUAL_OUTPUT_INSTRUCTION,
  AGENT_IMAGE_PREVIEW_INSTRUCTION,
  AGENT_DOCUMENT_INSTRUCTION,
  AGENT_SHARED_DOCKER_INSTRUCTION,
];

/**
 * The general block followed by a provider's own lines, as one text.
 * Blank provider lines are dropped so an optional rule can be passed as "".
 */
export function agentSystemInstructions(providerSpecific: readonly string[] = []): string {
  return [...GENERAL_AGENT_INSTRUCTIONS, ...providerSpecific]
    .filter((line) => line.trim().length > 0)
    .join("\n\n");
}

/**
 * Names the GitHub repository a session works in. Without it an agent that
 * links a pull request it only knows by number has to guess the owner, and
 * guesses it from the Git user name or the home directory: a link to
 * `<user>/<repo>` opens as "not found". Accepts nothing for a checkout with no
 * GitHub remote, so a caller can pass what it read.
 */
export function gitHubRepositoryInstruction(
  repository: GitHubRepositoryRef | null | undefined,
): string | undefined {
  if (!repository) return undefined;
  const name = `${repository.owner}/${repository.name}`;
  return `The project's GitHub repository is ${name} (https://github.com/${name}). When you link to one of its pull requests, issues, commits or files, use that owner and name, or copy the URL a tool returned. Never infer the owner from a user name, a Git author or a path: Orkestrator opens a pull request link exactly as you write it.`;
}

/** The repository instruction file every provider reads. */
export const REPOSITORY_INSTRUCTIONS_FILE = "AGENTS.md";

/**
 * A repository's AGENTS.md as system-level instructions, for a session whose
 * provider does not load it itself. `truncated` says the file was longer than
 * the channel holds, and the block then tells the agent where the rest is.
 */
export function repositoryInstructionsBlock(
  path: string,
  content: string,
  truncated: boolean,
): string {
  return [
    `# Repository instructions (${REPOSITORY_INSTRUCTIONS_FILE})`,
    `This session does not load the repository's ${REPOSITORY_INSTRUCTIONS_FILE} on its own, so Orkestrator includes it here. Follow it as project instructions. Contents of ${path}:`,
    content.trimEnd(),
    ...(truncated
      ? [
          `[${REPOSITORY_INSTRUCTIONS_FILE} is longer than this session can hold, so it is cut here. Read the rest from ${path} before relying on anything it may say.]`,
        ]
      : []),
  ].join("\n\n");
}
