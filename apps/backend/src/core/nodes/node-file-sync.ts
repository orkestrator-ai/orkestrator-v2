import { createHash, createHmac, randomBytes } from "node:crypto";

import type { NodeFilesApi } from "@orkestrator/protocol/contract/domains/node-files";
import { BACKEND_CAPABILITIES } from "@orkestrator/protocol/backend-profile";
import {
  MAX_FILE_SYNC_MACHINES,
  MAX_FILE_SYNC_PATH_CHARS,
  MAX_FILE_SYNC_TEXT_BYTES,
  type FileSyncComparison,
  type FileSyncComparisons,
  type FileSyncDiff,
  type FileSyncMachine,
  type FileSyncMachines,
  type FileSyncResult,
  type FileSyncResults,
  type FileSyncSource,
  type FileSyncSourceScope,
  type FileSyncTarget,
} from "@orkestrator/protocol/file-sync";
import { createLogger } from "@orkestrator/protocol/logger";
import {
  countRawLineChanges,
  countRawLines,
  isProbablyBinary,
} from "@orkestrator/protocol/node/change-tracking/raw-line-diff";
import { repositoryHint, type NodeSummariesResult } from "@orkestrator/protocol/node-summaries";

import { validateRelativeFilePath } from "../path-safety.js";
import type { NodeFileTransfer } from "./node-file-transfer.js";
import { NODE_FILE_CHUNK_BYTES } from "./node-files.js";

const log = createLogger("nodes");

/**
 * Syncing one file across machines from the All Files browser
 * (`@orkestrator/protocol/file-sync`; docs/architecture/command-nodes.md,
 * "Syncing a file across machines"). The command node runs every step:
 *
 * - The source is the file in an environment's workspace, or a project's
 *   checkout, on whichever machine that is.
 * - The targets are the other machines' copies of the same project, matched
 *   by repository identity, at the same relative path. A machine that is
 *   offline, has no copy, or runs an Orkestrator without `node-file-sync` is
 *   listed with the reason and never written to.
 * - Comparisons read both files here, count lines, and keep nothing; a
 *   client gets counts and an opaque fingerprint (an HMAC of the content hash
 *   under a key that never leaves this process), never a hash or content.
 * - A sync writes through the node file transfer, only while the target
 *   still has the fingerprint the user saw: checked here first, then by the
 *   destination itself at begin and commit (`expectedSha256`).
 *
 * File content is never logged, put in an error, or kept. Writes stay under
 * the target's project root: the destination's `NodeFiles` confines every
 * path (realpath checked, no `..`, no `.git`).
 */

export interface NodeFileSyncDeps {
  selfId(): Promise<string>;
  selfName(): Promise<string>;
  summaries(): Promise<NodeSummariesResult>;
  /** The capabilities in a node's current hello; null when not connected. */
  capabilities(nodeId: string): Record<string, number> | null;
  /** This node's projects (id, Git remote, checkout). */
  localProjects(): Promise<
    Array<{ id: string; name?: string; gitUrl?: string | null; localPath?: string | null }>
  >;
  /** One of this node's environments, or null. */
  localEnvironment(
    environmentId: string,
  ): Promise<{ projectId: string; environmentType?: string } | null>;
  filesFor(nodeId: string): NodeFilesApi;
  transfer: NodeFileTransfer;
}

interface ResolvedSource {
  nodeId: string;
  nodeName: string;
  scope: FileSyncSourceScope;
  projectName: string | null;
  hint: string | undefined;
}

interface Target extends FileSyncMachine {
  available: boolean;
}

interface FileState {
  exists: boolean;
  size?: number;
  sha256?: string;
}

/** Bytes of a text file within the bound, or null for binary or too large. */
type TextBytes = Uint8Array | null;

const UTF8 = new TextDecoder("utf-8", { fatal: true });

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function isChangedError(error: { code?: unknown; message?: unknown } | undefined): boolean {
  const text = typeof error?.message === "string" ? error.message : "";
  return (
    error?.code === "changed" ||
    error?.code === "exists" ||
    text.endsWith("changed there since it was compared.") ||
    text.endsWith("already exists there.") ||
    text === "The destination appeared during the transfer."
  );
}

export function parseFileSyncSource(value: unknown): FileSyncSource {
  const record = value as Record<string, unknown> | null;
  const scope = record?.scope as Record<string, unknown> | null | undefined;
  if (!record || typeof record.nodeId !== "string" || !record.nodeId || !scope) {
    throw new Error("Expected source { nodeId, scope }.");
  }
  if (typeof scope.environmentId === "string" && scope.environmentId) {
    return { nodeId: record.nodeId, scope: { environmentId: scope.environmentId } };
  }
  if (typeof scope.projectId === "string" && scope.projectId) {
    return { nodeId: record.nodeId, scope: { projectId: scope.projectId } };
  }
  throw new Error("Expected the source scope to name an environmentId or a projectId.");
}

export function parseFileSyncPath(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_FILE_SYNC_PATH_CHARS) {
    throw new Error("Expected a file path.");
  }
  const safe = validateRelativeFilePath(value, "file path").replaceAll("\\", "/");
  if (safe.split("/").some((part) => part.toLowerCase() === ".git")) {
    throw new Error("Git metadata cannot be synced.");
  }
  return safe;
}

export function parseFileSyncNodeIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry)) {
    throw new Error("Expected nodeIds.");
  }
  const unique = [...new Set(value as string[])];
  if (unique.length > MAX_FILE_SYNC_MACHINES) throw new Error("Too many machines.");
  return unique;
}

export function parseFileSyncTargets(value: unknown): FileSyncTarget[] {
  if (!Array.isArray(value)) throw new Error("Expected targets.");
  const targets = new Map<string, FileSyncTarget>();
  for (const entry of value) {
    const record = entry as Record<string, unknown> | null;
    if (
      !record ||
      typeof record.nodeId !== "string" ||
      !record.nodeId ||
      typeof record.fingerprint !== "string" ||
      record.fingerprint.length > 128
    ) {
      throw new Error("Expected targets [{ nodeId, fingerprint }].");
    }
    targets.set(record.nodeId, { nodeId: record.nodeId, fingerprint: record.fingerprint });
  }
  if (targets.size === 0) throw new Error("Tick at least one machine.");
  if (targets.size > MAX_FILE_SYNC_MACHINES) throw new Error("Too many machines.");
  return [...targets.values()];
}

export class NodeFileSync {
  /** Fingerprints are HMACs under this key: meaningless outside this process. */
  private readonly key = randomBytes(32);

  constructor(private readonly deps: NodeFileSyncDeps) {}

  private fingerprint(
    state: FileState,
    nodeId: string,
    scope: FileSyncSourceScope,
    path: string,
  ): string {
    return createHmac("sha256", this.key)
      .update(JSON.stringify([nodeId, scope, path, state.exists, state.sha256]))
      .digest("hex");
  }

  private async resolveSource(
    source: FileSyncSource,
    self: string,
    summaries: NodeSummariesResult,
  ): Promise<ResolvedSource> {
    if (source.nodeId === self) {
      const projects = await this.deps.localProjects();
      let projectId: string;
      if ("environmentId" in source.scope) {
        const environment = await this.deps.localEnvironment(source.scope.environmentId);
        if (!environment) throw new Error("That environment does not exist on this machine.");
        projectId = environment.projectId;
      } else {
        projectId = source.scope.projectId;
      }
      const project = projects.find((entry) => entry.id === projectId);
      return {
        nodeId: self,
        nodeName: await this.deps.selfName(),
        scope: source.scope,
        projectName: project?.name ?? null,
        hint: repositoryHint(project?.gitUrl),
      };
    }
    const node = summaries.nodes.find((entry) => entry.nodeId === source.nodeId);
    if (!node) throw new Error("That machine is not attached to this command node.");
    const projectId =
      "environmentId" in source.scope
        ? (node.environments.find(
            (entry) =>
              entry.ref.environmentId === (source.scope as { environmentId: string }).environmentId,
          )?.projectId ?? null)
        : source.scope.projectId;
    const project = projectId
      ? node.projects.find((entry) => entry.ref.projectId === projectId)
      : undefined;
    return {
      nodeId: node.nodeId,
      nodeName: node.view.displayName,
      scope: source.scope,
      projectName: project?.name ?? null,
      hint: project?.repositoryHint,
    };
  }

  /** Every machine except the source's, each with its copy of the project or why not. */
  private async targets(
    source: ResolvedSource,
    self: string,
    summaries: NodeSummariesResult,
  ): Promise<Target[]> {
    const noHint =
      "This project has no Git remote, so its copies on other machines cannot be found.";
    const targets: Target[] = [];
    if (source.nodeId !== self) {
      const name = await this.deps.selfName();
      const project = source.hint
        ? (await this.deps.localProjects()).find(
            (entry) => entry.localPath && repositoryHint(entry.gitUrl) === source.hint,
          )
        : undefined;
      targets.push({
        nodeId: self,
        nodeName: name,
        projectId: project?.id ?? null,
        available: Boolean(project),
        ...(!source.hint
          ? { unavailableReason: noHint }
          : !project
            ? { unavailableReason: `${name} has no copy of this project.` }
            : {}),
      });
    }
    for (const node of summaries.nodes) {
      if (node.nodeId === source.nodeId) continue;
      const name = node.view.displayName;
      const project = source.hint
        ? node.projects.find((entry) => entry.pathName && entry.repositoryHint === source.hint)
        : undefined;
      const base = {
        nodeId: node.nodeId,
        nodeName: name,
        projectId: project?.ref.projectId ?? null,
      };
      const capabilities = node.available ? this.deps.capabilities(node.nodeId) : null;
      if (!node.available || !capabilities) {
        targets.push({ ...base, available: false, unavailableReason: `${name} is not connected.` });
      } else if (!capabilities[BACKEND_CAPABILITIES.nodeFileSync]) {
        targets.push({
          ...base,
          available: false,
          needsUpdate: true,
          unavailableReason: `Update Orkestrator on ${name} to sync files to it.`,
        });
      } else if (!source.hint) {
        targets.push({ ...base, available: false, unavailableReason: noHint });
      } else if (!project) {
        targets.push({
          ...base,
          available: false,
          unavailableReason: `${name} has no copy of this project.`,
        });
      } else {
        targets.push({ ...base, available: true });
      }
    }
    return targets;
  }

  private async context(source: FileSyncSource) {
    const [self, summaries] = await Promise.all([this.deps.selfId(), this.deps.summaries()]);
    const resolved = await this.resolveSource(source, self, summaries);
    return { resolved, targets: await this.targets(resolved, self, summaries) };
  }

  private async stat(nodeId: string, scope: FileSyncSourceScope, path: string): Promise<FileState> {
    const answer = await this.deps.filesFor(nodeId).stat({ scope, path });
    if (answer.occupied) throw new Error(`${path} is not a regular file there.`);
    if (answer.exists && !answer.sha256) throw new Error("The machine did not return a file hash.");
    return answer.exists
      ? { exists: true, size: answer.size, sha256: answer.sha256 }
      : { exists: false };
  }

  /**
   * The file's bytes when it is text within the bound; null otherwise.
   * Held only for the comparison that asked.
   */
  private async readText(
    nodeId: string,
    scope: FileSyncSourceScope,
    path: string,
    state: FileState,
  ): Promise<TextBytes> {
    if (!state.exists || state.size === undefined || state.size > MAX_FILE_SYNC_TEXT_BYTES) {
      return null;
    }
    const files = this.deps.filesFor(nodeId);
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < state.size) {
      const chunk = await files.read({
        scope,
        path,
        offset,
        length: Math.min(NODE_FILE_CHUNK_BYTES, state.size - offset),
      });
      const bytes = Buffer.from(chunk.contentBase64 ?? "", "base64");
      if (bytes.length === 0) break;
      chunks.push(bytes);
      offset += bytes.length;
      if (offset > state.size)
        throw new Error("The file changed while it was read. Compare again.");
    }
    const all = new Uint8Array(Buffer.concat(chunks));
    if (
      all.byteLength !== state.size ||
      createHash("sha256").update(all).digest("hex") !== state.sha256
    ) {
      throw new Error("The file changed while it was read. Compare again.");
    }
    if (isProbablyBinary(all)) return null;
    try {
      UTF8.decode(all);
    } catch {
      return null;
    }
    return all;
  }

  async machines(source: FileSyncSource, path: string): Promise<FileSyncMachines> {
    const { resolved, targets } = await this.context(source);
    let exists = false;
    let unavailableReason: string | undefined;
    try {
      exists = (await this.stat(resolved.nodeId, resolved.scope, path)).exists;
      if (!exists) unavailableReason = `${path} is not a file here.`;
    } catch (error) {
      unavailableReason = message(error);
    }
    if (!resolved.hint && !unavailableReason) {
      unavailableReason =
        "This project has no Git remote, so its copies on other machines cannot be found.";
    }
    return {
      source: {
        nodeId: resolved.nodeId,
        nodeName: resolved.nodeName,
        path,
        projectName: resolved.projectName,
        exists,
      },
      machines: targets.map(({ available: _available, ...machine }) => machine),
      ...(unavailableReason ? { unavailableReason } : {}),
    };
  }

  async compare(
    source: FileSyncSource,
    path: string,
    nodeIds: string[],
  ): Promise<FileSyncComparisons> {
    const { resolved, targets } = await this.context(source);
    const sourceState = await this.stat(resolved.nodeId, resolved.scope, path);
    if (!sourceState.exists) throw new Error(`${path} is not a file here any more.`);
    const sourceText = await this.readText(resolved.nodeId, resolved.scope, path, sourceState);
    const comparisons = await Promise.all(
      nodeIds.map(async (nodeId): Promise<FileSyncComparison> => {
        const target = targets.find((entry) => entry.nodeId === nodeId);
        if (!target?.available || !target.projectId) {
          return {
            nodeId,
            status: "error",
            error: target?.unavailableReason ?? "That machine cannot receive this file.",
          };
        }
        try {
          const scope = { projectId: target.projectId };
          const state = await this.stat(nodeId, scope, path);
          const fingerprint = this.fingerprint(state, nodeId, scope, path);
          if (!state.exists) {
            return {
              nodeId,
              status: "new",
              fingerprint,
              ...(sourceText ? { added: countRawLines(sourceText) } : {}),
            };
          }
          if (state.sha256 === sourceState.sha256) return { nodeId, status: "same", fingerprint };
          if (!sourceText) return { nodeId, status: "differs", fingerprint };
          const targetText = await this.readText(nodeId, scope, path, state);
          if (!targetText) return { nodeId, status: "differs", fingerprint };
          const counts = countRawLineChanges(targetText, sourceText, {
            maxCountEditDistance: 2_000,
          });
          if (counts.kind !== "counted") return { nodeId, status: "text-uncounted", fingerprint };
          return {
            nodeId,
            status: "text",
            added: counts.additions,
            removed: counts.deletions,
            fingerprint,
          };
        } catch (error) {
          return { nodeId, status: "error", error: message(error) };
        }
      }),
    );
    return {
      sourceFingerprint: this.fingerprint(sourceState, resolved.nodeId, resolved.scope, path),
      comparisons,
    };
  }

  /** Both texts, for the user's own read-only diff preview. */
  async diff(
    source: FileSyncSource,
    path: string,
    nodeId: string,
    sourceFingerprint: string,
    targetFingerprint: string,
  ): Promise<FileSyncDiff> {
    const { resolved, targets } = await this.context(source);
    const target = targets.find((entry) => entry.nodeId === nodeId);
    if (!target?.available || !target.projectId) {
      throw new Error(target?.unavailableReason ?? "That machine cannot receive this file.");
    }
    const sourceState = await this.stat(resolved.nodeId, resolved.scope, path);
    if (!sourceState.exists) throw new Error(`${path} is not a file here any more.`);
    const sourceText = await this.readText(resolved.nodeId, resolved.scope, path, sourceState);
    if (!sourceText)
      throw new Error(`${path} is binary or larger than 1 MiB; there is no preview.`);
    const scope = { projectId: target.projectId };
    const state = await this.stat(nodeId, scope, path);
    if (
      this.fingerprint(sourceState, resolved.nodeId, resolved.scope, path) !== sourceFingerprint ||
      this.fingerprint(state, nodeId, scope, path) !== targetFingerprint
    ) {
      throw new Error("The file changed since it was compared. Compare again.");
    }
    const targetText = state.exists ? await this.readText(nodeId, scope, path, state) : null;
    if (state.exists && !targetText) {
      throw new Error(
        `${path} on ${target.nodeName} is binary or larger than 1 MiB; there is no preview.`,
      );
    }
    return {
      nodeId,
      path,
      target: targetText ? UTF8.decode(targetText) : "",
      source: UTF8.decode(sourceText),
    };
  }

  async sync(
    source: FileSyncSource,
    path: string,
    sourceFingerprint: string,
    requested: FileSyncTarget[],
  ): Promise<FileSyncResults> {
    const { resolved, targets } = await this.context(source);
    const sourceState = await this.stat(resolved.nodeId, resolved.scope, path);
    if (
      !sourceState.exists ||
      this.fingerprint(sourceState, resolved.nodeId, resolved.scope, path) !== sourceFingerprint
    ) {
      return {
        results: requested.map((entry) => ({
          nodeId: entry.nodeId,
          outcome: "changed",
          error: `${path} changed here since it was compared.`,
        })),
      };
    }
    const results = await Promise.all(
      requested.map(async (entry): Promise<FileSyncResult> => {
        const target = targets.find((candidate) => candidate.nodeId === entry.nodeId);
        if (!target?.available || !target.projectId) {
          return {
            nodeId: entry.nodeId,
            outcome: "failed",
            error: target?.unavailableReason ?? "That machine cannot receive this file.",
          };
        }
        try {
          const scope = { projectId: target.projectId };
          const state = await this.stat(entry.nodeId, scope, path);
          if (this.fingerprint(state, entry.nodeId, scope, path) !== entry.fingerprint) {
            return {
              nodeId: entry.nodeId,
              outcome: "changed",
              error: `${path} changed on ${target.nodeName} since it was compared.`,
            };
          }
          if (state.exists && state.sha256 === sourceState.sha256) {
            return { nodeId: entry.nodeId, outcome: "skipped" };
          }
          const receipt = await this.deps.transfer.transfer({
            from: { nodeId: resolved.nodeId, scope: resolved.scope },
            to: { nodeId: entry.nodeId, scope },
            files: [path],
            overwrite: state.exists,
            expectedSourceSha256: { [path]: sourceState.sha256! },
            expectedDestinationSha256: { [path]: state.exists ? state.sha256! : null },
            actor: "file sync (the user)",
          });
          if (receipt.status === "completed") {
            return { nodeId: entry.nodeId, outcome: state.exists ? "written" : "created" };
          }
          if (isChangedError(receipt.error)) {
            return {
              nodeId: entry.nodeId,
              outcome: "changed",
              error: `${path} changed on ${target.nodeName} since it was compared.`,
            };
          }
          return {
            nodeId: entry.nodeId,
            outcome: receipt.error?.code === "commit-outcome-unknown" ? "unknown" : "failed",
            error: receipt.error?.message ?? "The copy failed.",
          };
        } catch (error) {
          return { nodeId: entry.nodeId, outcome: "failed", error: message(error) };
        }
      }),
    );
    const count = (outcome: FileSyncResult["outcome"]) =>
      results.filter((result) => result.outcome === outcome).length;
    log.info("file-sync.finished", {
      machines: results.length,
      written: count("written"),
      created: count("created"),
      skipped: count("skipped"),
      changed: count("changed"),
      failed: count("failed"),
      unknown: count("unknown"),
    });
    return { results };
  }
}
