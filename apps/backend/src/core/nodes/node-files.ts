import { normalizeAgentMessagingSettings } from "@orkestrator/protocol/agent-mail";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";

import {
  dockerExec,
  isPathInsideRoot,
  normalizeConfiguredProjectFiles,
} from "../commands/index.js";
import { validateRelativeFilePath, workspaceFilePath } from "../path-safety.js";
import { serializeFileWrite } from "../file-write-precondition.js";
import { quoteShell } from "../commands/agent-support.js";
import { CONTAINER_SAFE_BASE64_READER } from "../containers/index.js";
import { GuardedNodeUpload } from "./node-file-publication.js";
import { runGitWithFsmonitorFallback, withoutStatOnlyBinaries } from "../git/index.js";
import {
  mailAttachmentSpoolDir,
  sweepProjectHomeMailAttachments,
  sweepStaleMailAttachmentBatches,
} from "../mail-attachments.js";
import { isProjectHomeEnvironment } from "../project-home-environment.js";
import { recordSeedFile, SEED_MANIFEST } from "./node-seed.js";
import type { StorageService } from "../storage/index.js";
import {
  ContainerDestination,
  ContainerSource,
  fatal,
  FolderDestination,
  FolderSource,
  transient,
  type ContainerWorkspace,
  type DestinationFiles,
  type FolderScope,
  type SourceFiles,
} from "../file-transfers/index.js";

/**
 * File operations a command node uses on a node (including itself) for
 * cross-node file transfer, environment seed files and project-file
 * comparison (docs/architecture/command-nodes.md, "Projects on leaf nodes").
 *
 * Every path is relative and confined to its scope's root (realpath
 * checked); only regular files are read or written. File contents and
 * `.env` values never reach a log, an event or an error message.
 */

export const NODE_FILE_CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_NODE_FILE_BYTES = 64 * 1024 * 1024;
const MAX_ENV_FILE_BYTES = 1024 * 1024;
const UPLOAD_PREFIX = ".orkestrator-upload-";

/** Where a file lives on a node. */
export type NodeFileScope =
  | { environmentId: string }
  | { projectId: string }
  /** The staging area for an environment's seed files (deleted after setup). */
  | { seedEnvironmentId: string }
  /** A batch of mailed images between a coordinator and where they land. */
  | { mailAttachments: string };

export function seedFilesDir(dataDir: string, environmentId: string): string {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_-]{0,199}$/.test(environmentId)) {
    throw new Error("Invalid seed environment ID.");
  }
  return path.join(dataDir, "node-seed", environmentId);
}

export function parseNodeFileScope(value: unknown): NodeFileScope {
  const record = value as Record<string, unknown> | null;
  if (record && typeof record.environmentId === "string" && record.environmentId) {
    return { environmentId: record.environmentId };
  }
  if (record && typeof record.projectId === "string" && record.projectId) {
    return { projectId: record.projectId };
  }
  if (record && typeof record.seedEnvironmentId === "string" && record.seedEnvironmentId) {
    return { seedEnvironmentId: record.seedEnvironmentId };
  }
  if (record && typeof record.mailAttachments === "string" && record.mailAttachments) {
    return { mailAttachments: record.mailAttachments };
  }
  throw new Error("Expected a file scope: an environmentId, a projectId or a seedEnvironmentId.");
}

function scopeInProject(
  scope: NodeFileScope,
  projectId: string,
  environmentIds: ReadonlySet<string>,
): boolean {
  return (
    ("projectId" in scope && scope.projectId === projectId) ||
    ("environmentId" in scope && environmentIds.has(scope.environmentId))
  );
}

type FileStat = {
  exists: boolean;
  size?: number;
  sha256?: string;
  occupied?: boolean;
  executable?: boolean;
};
type FileChunk = { contentBase64: string; size: number; eof: boolean };

export class NodeFiles {
  private readonly uploads = new Map<
    string,
    {
      scope: NodeFileScope;
      relativePath: string;
      expiry: ReturnType<typeof setTimeout>;
      target: string;
      temp: string;
      size: number;
      written: number;
      sha256: string;
      overwrite: boolean;
      /** Replace only while the destination still has this hash (`null`: is absent). */
      expectedSha256?: string | null;
      guarded?: GuardedNodeUpload;
      executable?: boolean;
    }
  >();

  private openingUploads = 0;

  /** Scopes of uploads still resolving their target, before they are tracked. */
  private readonly openingScopes = new Set<NodeFileScope>();

  /** Projects whose checkout folder is moving, with their environment IDs. */
  private readonly movingProjects = new Map<string, ReadonlySet<string>>();

  private readonly committingMailBatches = new Map<string, string>();

  private readonly envWrites = new Map<string, Promise<unknown>>();

  constructor(
    private readonly storage: StorageService,
    private readonly options: {
      uploadTtlMs?: number;
      execContainer?: typeof dockerExec;
      beforeGuardedPublish?: () => Promise<void>;
      /** Scopes the transfer engine is writing into now. */
      receivingScopes?: () => unknown[];
      /** Starts the transfer helper in a container; Docker unless a test says otherwise. */
      startContainerHelper?: ContainerWorkspace["start"];
    } = {},
  ) {}

  /** The scope's files as the source of an engine transfer. */
  async transferSource(scope: NodeFileScope): Promise<SourceFiles> {
    const container = await this.transferContainer(scope);
    if (container) return new ContainerSource(container);
    const folder = this.transferScope(scope);
    await folder.root({ create: false });
    return new FolderSource(folder);
  }

  /** The scope as the destination of an engine transfer. */
  async transferDestination(scope: NodeFileScope): Promise<DestinationFiles> {
    const container = await this.transferContainer(scope);
    if (container) return new ContainerDestination(container);
    const folder = this.transferScope(scope);
    await folder.root({ create: true });
    return new FolderDestination(folder);
  }

  /**
   * The container of a containerized environment. It is looked up again after
   * every interruption, because a restart or rebuild may have replaced it.
   */
  private async transferContainer(scope: NodeFileScope): Promise<ContainerWorkspace | null> {
    if (!("environmentId" in scope)) return null;
    const { environmentId } = scope;
    const first = await this.storage.getEnvironment(environmentId);
    if (!first) throw fatal("environment-deleted", "The environment was deleted.");
    if (first.environmentType !== "containerized") return null;
    const container = async () => {
      const environment = await this.storage.getEnvironment(environmentId);
      if (!environment) throw fatal("environment-deleted", "The environment was deleted.");
      if (environment.status !== "running" || !environment.containerId)
        throw transient(
          "environment-stopped",
          `Start the environment ${environment.name} to transfer its files.`,
        );
      // Its repository is cloned into the empty workspace first.
      if (environment.setupPhase === "running")
        throw transient(
          "environment-setup",
          `Waiting for the setup of the environment ${environment.name} to finish.`,
        );
      return environment.containerId;
    };
    await container();
    return { container, start: this.options.startContainerHelper };
  }

  private transferScope(scope: NodeFileScope): FolderScope {
    return {
      root: async (options) => {
        this.assertNotMoving(scope);
        return this.root(scope, options);
      },
      reserved: (relativePath) => relativePath === SEED_MANIFEST,
      published: async (relativePath) => {
        if ("seedEnvironmentId" in scope) await this.recordSeed(scope, relativePath);
      },
    };
  }

  private assertNotMoving(scope: NodeFileScope): void {
    if (Array.from(this.movingProjects).some(([id, envs]) => scopeInProject(scope, id, envs)))
      throw new Error("The project folder is being moved. Try again when it finishes.");
  }

  private receiving(): NodeFileScope[] {
    return (this.options.receivingScopes?.() ?? []).map((scope) => parseNodeFileScope(scope));
  }

  /** A delivered seed file joins the setup copy list, one after another. */
  private async recordSeed(scope: NodeFileScope, relativePath: string): Promise<void> {
    const root = await this.root(scope);
    const previous = this.envWrites.get(root) ?? Promise.resolve();
    const record = previous.catch(() => undefined).then(() => recordSeedFile(root, relativePath));
    this.envWrites.set(root, record);
    const cleanup = () => {
      if (this.envWrites.get(root) === record) this.envWrites.delete(root);
    };
    void record.then(cleanup, cleanup);
    await record;
  }

  /** Receiving-only nodes must also expire transfers abandoned before delivery. */
  async sweepMailAttachments(): Promise<void> {
    await sweepStaleMailAttachmentBatches(
      this.storage.getDataDir(),
      Date.now(),
      (batch) =>
        Array.from(this.committingMailBatches.values()).includes(batch) ||
        this.receiving().some(
          (scope) => "mailAttachments" in scope && scope.mailAttachments === batch,
        ) ||
        Array.from(this.uploads.values()).some(
          (upload) => "mailAttachments" in upload.scope && upload.scope.mailAttachments === batch,
        ),
    );
    // A project home whose record is gone (a removed project, a deletion that
    // stopped part-way) loses its images; a failed read keeps them.
    const config = await this.storage.loadConfig();
    await sweepProjectHomeMailAttachments(
      this.storage.getDataDir(),
      async (environmentId) => {
        const environment = await this.storage.getEnvironment(environmentId).then(
          (value) => value ?? null,
          () => undefined,
        );
        return environment === undefined || isProjectHomeEnvironment(environment);
      },
      Date.now(),
      normalizeAgentMessagingSettings(config.global.agentMessaging).retentionDays,
    );
  }

  /** The scope's root directory on this node. */
  async root(scope: NodeFileScope, options: { create?: boolean } = {}): Promise<string> {
    if ("mailAttachments" in scope) {
      const dir = mailAttachmentSpoolDir(this.storage.getDataDir(), scope.mailAttachments);
      if (options.create) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      return dir;
    }
    if ("seedEnvironmentId" in scope) {
      const dir = seedFilesDir(this.storage.getDataDir(), scope.seedEnvironmentId);
      if (!(await this.storage.getEnvironment(scope.seedEnvironmentId))) {
        throw new Error("That seed environment does not exist on this node.");
      }
      const base = path.dirname(dir);
      const baseLink = await fs.lstat(base).then(
        (s) => s.isSymbolicLink(),
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      );
      if (baseLink) throw new Error("Seed directories cannot be symbolic links.");
      await fs.mkdir(base, { recursive: true, mode: 0o700 });
      if (
        await fs.lstat(dir).then(
          (s) => s.isSymbolicLink(),
          (e) => {
            if (e.code === "ENOENT") return false;
            throw e;
          },
        )
      )
        throw new Error("Seed directories cannot be symbolic links.");
      if (options.create) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      return dir;
    }
    if ("projectId" in scope) {
      const project = await this.storage.getProject(scope.projectId);
      if (!project?.localPath) throw new Error("That project has no local checkout on this node.");
      return project.localPath;
    }
    const environment = await this.storage.getEnvironment(scope.environmentId);
    if (!environment) throw new Error("That environment does not exist on this node.");
    if (environment.environmentType === "containerized") {
      throw new Error(
        "Files reach a containerized environment only from a machine with the current file transfer.",
      );
    }
    if (!environment.worktreePath)
      throw new Error("That environment has no workspace yet; start it first.");
    return environment.worktreePath;
  }

  private async resolve(
    scope: NodeFileScope,
    relativePath: string,
    forWrite: boolean,
  ): Promise<string> {
    const safe = validateRelativeFilePath(relativePath, "file path");
    const root = await fs.realpath(await this.root(scope, { create: forWrite }));
    if (forWrite && safe.split(/[\\/]/).some((part) => part.toLowerCase() === ".git")) {
      throw new Error("Writing Git metadata is not allowed.");
    }
    const target = path.join(root, safe);
    if (forWrite) {
      const parent = path.dirname(target);
      // Validate each existing component before creating anything below it.
      let cursor = root;
      for (const component of path.relative(root, parent).split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, component);
        const existing = await fs.realpath(cursor).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (existing && !isPathInsideRoot(existing, root))
          throw new Error("The file path leaves its scope.");
        if (
          existing &&
          path
            .relative(root, existing)
            .split(path.sep)
            .some((part) => part.toLowerCase() === ".git")
        )
          throw new Error("Writing Git metadata is not allowed.");
        // Another write may create the same directory first. Whatever is there
        // now is checked below, exactly as one that existed all along.
        if (!existing) {
          await fs.mkdir(cursor).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") throw error;
          });
        }
        if (!isPathInsideRoot(await fs.realpath(cursor), root))
          throw new Error("The file path leaves its scope.");
      }
      const realParent = await fs.realpath(parent);
      if (!isPathInsideRoot(realParent, root)) throw new Error("The file path leaves its scope.");
      if (
        path
          .relative(root, realParent)
          .split(path.sep)
          .some((part) => part.toLowerCase() === ".git")
      )
        throw new Error("Writing Git metadata is not allowed.");
      return path.join(realParent, path.basename(target));
    }
    let real: string;
    try {
      real = await fs.realpath(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
        throw Object.assign(new Error("The file path is occupied."), { code: "not-regular" });
      }
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // A dangling link is still an occupied destination.
      const entry = await fs.lstat(target).catch((failure: NodeJS.ErrnoException) => {
        if (failure.code === "ENOENT") return null;
        throw failure;
      });
      if (entry)
        throw Object.assign(new Error("The file path is occupied."), { code: "not-regular" });
      throw Object.assign(new Error(`File not found: ${safe}`), { code: "not-found" });
    }
    if (!isPathInsideRoot(real, root)) throw new Error("The file path leaves its scope.");
    return real;
  }

  private async containerSource(scope: NodeFileScope): Promise<string | null> {
    if (!("environmentId" in scope)) return null;
    const environment = await this.storage.getEnvironment(scope.environmentId);
    if (environment?.environmentType !== "containerized") return null;
    if (environment.status !== "running" || !environment.containerId) {
      throw new Error("Start the container workspace before syncing its files.");
    }
    return environment.containerId;
  }

  private async readContainer<T>(
    containerId: string,
    relativePath: string,
    mode: "node-file-stat" | "node-file-read",
    offset = 0,
    length = 0,
  ): Promise<T> {
    const target = workspaceFilePath(relativePath);
    if (relativePath.split(/[\\/]/).some((part) => part.toLowerCase() === ".git")) {
      throw new Error("Git metadata cannot be transferred.");
    }
    const exec = this.options.execContainer ?? dockerExec;
    const answer = await exec(
      containerId,
      `node -e ${quoteShell(CONTAINER_SAFE_BASE64_READER)} -- /workspace ${quoteShell(target)} ${MAX_NODE_FILE_BYTES} ${mode} ${offset} ${length}`,
    );
    return JSON.parse(answer) as T;
  }

  async stat(scope: NodeFileScope, relativePath: string): Promise<FileStat> {
    const container = await this.containerSource(scope);
    if (container) return this.readContainer(container, relativePath, "node-file-stat");
    let file: string;
    try {
      file = await this.resolve(scope, relativePath, false);
    } catch (error) {
      if ((error as { code?: unknown }).code === "not-found") return { exists: false };
      throw error;
    }
    const stats = await fs.stat(file);
    if (!stats.isFile()) return { exists: false, occupied: true };
    return {
      exists: true,
      size: stats.size,
      sha256: await sha256File(file),
      executable: (stats.mode & 0o111) !== 0,
    };
  }

  /**
   * The size of whatever a write that may not overwrite would leave alone at
   * `relativePath`, without reading it, or null. Anything uncertain is null
   * too: the write then decides, and reports what is wrong.
   */
  async existingSize(scope: NodeFileScope, relativePath: string): Promise<number | null> {
    if (relativePath === SEED_MANIFEST) return null;
    try {
      const file = await this.resolve(scope, relativePath, false);
      const inside = path.relative(await fs.realpath(await this.root(scope)), file);
      const git = [relativePath, inside].some((name) =>
        name.split(/[\\/]/).some((part) => part.toLowerCase() === ".git"),
      );
      return git ? null : (await fs.stat(file)).size;
    } catch {
      return null;
    }
  }

  /** One chunk of a file, base64. */
  async read(
    scope: NodeFileScope,
    relativePath: string,
    offset: number,
    length: number,
  ): Promise<FileChunk> {
    const bounded = Math.max(0, Math.min(length, NODE_FILE_CHUNK_BYTES));
    const container = await this.containerSource(scope);
    if (container)
      return this.readContainer(container, relativePath, "node-file-read", offset, bounded);
    const file = await this.resolve(scope, relativePath, false);
    const stats = await fs.stat(file);
    if (!stats.isFile()) throw new Error("Only regular files can be transferred.");
    if (stats.size > MAX_NODE_FILE_BYTES) throw new Error("The file is larger than 64 MiB.");
    const handle = await fs.open(file, fsConstants.O_RDONLY);
    try {
      const buffer = Buffer.alloc(Math.max(0, Math.min(bounded, stats.size - offset)));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      return {
        contentBase64: buffer.subarray(0, bytesRead).toString("base64"),
        size: stats.size,
        eof: offset + bytesRead >= stats.size,
      };
    } finally {
      await handle.close();
    }
  }

  /** Start an upload; the file appears only when `commit` verifies size and hash. */
  async beginWrite(input: {
    scope: NodeFileScope;
    path: string;
    size: number;
    sha256: string;
    overwrite: boolean;
    /**
     * Replace the destination only while its SHA-256 is still this, or while
     * it is still absent (`null`); checked here and again at commit.
     */
    expectedSha256?: string | null;
    executable?: boolean;
  }): Promise<{ uploadId: string }> {
    if (!Number.isSafeInteger(input.size) || input.size < 0 || input.size > MAX_NODE_FILE_BYTES) {
      throw new Error("The file is larger than 64 MiB.");
    }
    if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw new Error("Expected a sha256 hash.");
    if (
      input.expectedSha256 !== undefined &&
      input.expectedSha256 !== null &&
      !/^[0-9a-f]{64}$/.test(input.expectedSha256)
    ) {
      throw new Error("Expected an expected sha256 hash or null.");
    }
    if (this.uploads.size + this.openingUploads >= 64)
      throw new Error("Too many open file uploads.");
    this.assertNotMoving(input.scope);
    this.openingUploads += 1;
    this.openingScopes.add(input.scope);
    try {
      return await this.openUpload(input);
    } finally {
      this.openingScopes.delete(input.scope);
      this.openingUploads -= 1;
    }
  }

  /**
   * Hold a project's checkout and its environments' workspaces against file
   * transfers while the folder moves. An upload keeps its temporary file and
   * absolute target from begin to commit, abort or expiry, so a move refuses
   * while one is open and new ones are refused until the returned release.
   */
  reserveProjectMove(projectId: string, environmentIds: ReadonlySet<string>): () => void {
    const scopes = [
      ...this.openingScopes,
      ...Array.from(this.uploads.values(), (u) => u.scope),
      ...this.receiving(),
    ];
    if (scopes.some((scope) => scopeInProject(scope, projectId, environmentIds)))
      throw new Error("A file transfer into this project is in progress.");
    if (this.movingProjects.has(projectId)) throw new Error("Another move is already running.");
    this.movingProjects.set(projectId, environmentIds);
    return () => {
      if (this.movingProjects.get(projectId) === environmentIds)
        this.movingProjects.delete(projectId);
    };
  }

  private async openUpload(
    input: Parameters<NodeFiles["beginWrite"]>[0],
  ): Promise<{ uploadId: string }> {
    if (input.path === SEED_MANIFEST) throw new Error("Protected seed manifest.");
    const uploadId = randomUUID();
    const temporaryName = `${UPLOAD_PREFIX}${uploadId}`;
    const relativePath = validateRelativeFilePath(input.path);
    let guarded: GuardedNodeUpload | undefined;
    let target: string;
    if (input.expectedSha256 !== undefined) {
      if (relativePath.split(path.sep).some((part) => part.toLowerCase() === ".git")) {
        throw new Error("Writing Git metadata is not allowed.");
      }
      if (!input.overwrite && input.expectedSha256 !== null) {
        throw new Error("The guarded write mode does not match its destination condition.");
      }
      const root = await fs.realpath(await this.root(input.scope, { create: true }));
      target = path.join(root, relativePath);
      guarded = new GuardedNodeUpload(root, relativePath, temporaryName);
      try {
        await guarded.checkDestination(input.expectedSha256, MAX_NODE_FILE_BYTES, input.path);
      } catch (error) {
        guarded.close();
        throw error;
      }
    } else {
      target = await this.resolve(input.scope, input.path, true);
      if (
        !input.overwrite &&
        (await fs.stat(target).then(
          () => true,
          () => false,
        ))
      ) {
        throw Object.assign(new Error(`${input.path} already exists there.`), { code: "exists" });
      }
    }
    const temp = path.join(path.dirname(target), temporaryName);
    if (!guarded) await fs.writeFile(temp, Buffer.alloc(0), { mode: 0o600, flag: "wx" });
    const expiry = setTimeout(
      () => {
        void this.abortWrite(uploadId).catch(() => undefined);
      },
      this.options.uploadTtlMs ?? 15 * 60_000,
    );
    expiry.unref?.();
    this.uploads.set(uploadId, {
      scope: input.scope,
      relativePath: input.path,
      expiry,
      target,
      temp,
      size: input.size,
      written: 0,
      sha256: input.sha256,
      overwrite: input.overwrite,
      guarded,
      executable: input.executable,
      ...(input.expectedSha256 !== undefined ? { expectedSha256: input.expectedSha256 } : {}),
    });
    return { uploadId };
  }

  async appendWrite(uploadId: string, contentBase64: string): Promise<{ written: number }> {
    return serializeFileWrite(`node-upload:${uploadId}`, async () => {
      const upload = this.uploads.get(uploadId);
      if (!upload) throw new Error("That upload is not open.");
      const chunk = Buffer.from(contentBase64, "base64");
      if (chunk.length > NODE_FILE_CHUNK_BYTES) throw new Error("A chunk is at most 4 MiB.");
      if (upload.written + chunk.length > upload.size) {
        this.uploads.delete(uploadId);
        clearTimeout(upload.expiry);
        if (upload.guarded) upload.guarded.close();
        else await fs.rm(upload.temp, { force: true });
        throw new Error("The upload is larger than announced.");
      }
      if (upload.guarded) await upload.guarded.append(chunk, upload.written);
      else await fs.appendFile(upload.temp, chunk);
      upload.written += chunk.length;
      return { written: upload.written };
    });
  }

  async commitWrite(uploadId: string): Promise<{ bytes: number; sha256: string }> {
    return serializeFileWrite(`node-upload:${uploadId}`, () => this.commitUpload(uploadId));
  }

  private async commitUpload(uploadId: string): Promise<{ bytes: number; sha256: string }> {
    const upload = this.uploads.get(uploadId);
    if (!upload) throw new Error("That upload is not open.");
    if ("mailAttachments" in upload.scope)
      this.committingMailBatches.set(uploadId, upload.scope.mailAttachments);
    clearTimeout(upload.expiry);
    try {
      await serializeFileWrite(`node-destination:${upload.target}`, async () => {
        if (upload.guarded && upload.expectedSha256 !== undefined) {
          if (upload.written !== upload.size)
            throw new Error("The transferred file did not match its size.");
          const staged = await upload.guarded.verify(upload.size, upload.sha256);
          const root = await this.root(upload.scope);
          const previous = await upload.guarded.checkDestination(
            upload.expectedSha256,
            MAX_NODE_FILE_BYTES,
            upload.relativePath,
          );
          await this.options.beforeGuardedPublish?.();
          upload.guarded.publish(root, previous, staged, upload.executable === true);
          return;
        }
        if ((await this.resolve(upload.scope, upload.relativePath, true)) !== upload.target) {
          throw new Error("The upload destination changed.");
        }
        const actual = await sha256File(upload.temp);
        if (upload.written !== upload.size || actual !== upload.sha256) {
          throw new Error(
            "The transferred file did not match its size or hash; nothing was written.",
          );
        }
        if (upload.overwrite) {
          await fs.rename(upload.temp, upload.target);
        } else {
          await fs.link(upload.temp, upload.target).catch((error: unknown) => {
            throw Object.assign(new Error("The destination appeared during the transfer."), {
              code: (error as { code?: unknown }).code === "EEXIST" ? "exists" : "failed",
            });
          });
        }
      });
      if ("seedEnvironmentId" in upload.scope)
        await this.recordSeed(upload.scope, upload.relativePath);
      return { bytes: upload.written, sha256: upload.sha256 };
    } finally {
      this.uploads.delete(uploadId);
      this.committingMailBatches.delete(uploadId);
      if (upload.guarded) upload.guarded.close();
      else await fs.rm(upload.temp, { force: true }).catch(() => undefined);
    }
  }

  async abortWrite(uploadId: string): Promise<{ aborted: boolean }> {
    return serializeFileWrite(`node-upload:${uploadId}`, async () => {
      const upload = this.uploads.get(uploadId);
      if (!upload) return { aborted: false };
      this.uploads.delete(uploadId);
      clearTimeout(upload.expiry);
      if (upload.guarded) upload.guarded.close();
      else await fs.rm(upload.temp, { force: true });
      return { aborted: true };
    });
  }

  /**
   * Read-only details a coordinator interrogates on an environment: its Git
   * status and diff against HEAD (bounded), one text file (bounded), and its
   * build pipelines' state (where tests run). Nothing here writes.
   */
  async environmentDetails(input: {
    environmentId: string;
    include: Array<"diff" | "file" | "tests">;
    path?: string;
  }): Promise<{ environmentId: string } & Record<string, unknown>> {
    const environment = await this.storage.getEnvironment(input.environmentId);
    if (!environment) throw new Error("That environment does not exist on this node.");
    const details: { environmentId: string } & Record<string, unknown> = {
      environmentId: input.environmentId,
    };
    if (input.include.includes("diff")) {
      const root = await this.root({ environmentId: input.environmentId });
      // Each read scans the working tree, so each retries without the fsmonitor daemon.
      const git = async (args: string[]) =>
        (await runGitWithFsmonitorFallback(["-C", root, ...args], { timeoutMs: 20_000 })).stdout;
      const [status, stat, patch] = await Promise.all([
        git(["status", "--porcelain=v1"]),
        git(["diff", "HEAD", "--stat"]),
        git(["diff", "HEAD"]),
      ]);
      const listLimit = 16 * 1024;
      const patchLimit = 64 * 1024;
      details.diff = {
        status: status.slice(0, listLimit),
        stat: withoutStatOnlyBinaries(stat, status).slice(0, listLimit),
        patch: patch.slice(0, patchLimit),
        truncated: patch.length > patchLimit || status.length > listLimit,
      };
    }
    if (input.include.includes("file")) {
      if (!input.path) throw new Error("Name the file to read.");
      const file = await this.resolve({ environmentId: input.environmentId }, input.path, false);
      const config = await this.storage.getRepositoryConfig(environment.projectId);
      const configured = normalizeConfiguredProjectFiles(config.filesToCopy);
      const root = await fs.realpath(await this.root({ environmentId: input.environmentId }));
      if (
        isEnvFile(input.path) ||
        isEnvFile(file) ||
        configured.includes(input.path) ||
        configured.includes(path.relative(root, file))
      ) {
        throw new Error(
          "Secret and selected project files require fingerprint comparison or an approved reveal.",
        );
      }
      const stats = await fs.stat(file);
      if (!stats.isFile()) throw new Error("Only regular files can be read.");
      const limit = 256 * 1024;
      const handle = await fs.open(file, fsConstants.O_RDONLY);
      try {
        const buffer = Buffer.alloc(Math.min(limit, stats.size));
        await handle.read(buffer, 0, buffer.length, 0);
        details.file = {
          path: input.path,
          size: stats.size,
          content: buffer.toString("utf8"),
          truncated: stats.size > limit,
        };
      } finally {
        await handle.close();
      }
    }
    if (input.include.includes("tests")) {
      const pipelines = await this.storage
        .listBuildPipelines(environment.projectId)
        .catch(() => []);
      details.tests = (pipelines as Array<Record<string, unknown>>)
        .filter((pipeline) => pipeline.environmentId === input.environmentId)
        .slice(-5)
        .map((pipeline) => ({
          id: pipeline.id,
          status: pipeline.status,
          ...(typeof pipeline.currentStage === "string"
            ? { currentStage: pipeline.currentStage }
            : {}),
          ...(Array.isArray(pipeline.stages)
            ? {
                stages: (pipeline.stages as Array<Record<string, unknown>>).map((stage) => ({
                  name: stage.name ?? stage.id,
                  status: stage.status,
                })),
              }
            : {}),
          updatedAt: pipeline.updatedAt,
        }));
    }
    return details;
  }

  /** Which of a project's seed files (`.env`, `.env.local`, selected files) its root has. */
  async seedFiles(projectId: string): Promise<Array<{ path: string; exists: boolean }>> {
    const config = await this.storage.getRepositoryConfig(projectId);
    const paths = [".env", ".env.local", ...normalizeConfiguredProjectFiles(config.filesToCopy)];
    const unique = [...new Set(paths)];
    return Promise.all(
      unique.map(async (entry) => ({
        path: entry,
        exists: (await this.stat({ projectId }, entry)).exists,
      })),
    );
  }

  /**
   * Fingerprints of a project's files under a one-time key: whole files,
   * and for `.env`-style files each key's value separately. Values never
   * leave the node; a fingerprint with a random key cannot be compared with
   * anything except the same comparison's other fingerprints.
   */
  async fingerprints(
    projectId: string,
    files: string[],
    key: Buffer,
  ): Promise<
    Array<{ path: string; exists: boolean; file?: string; envKeys?: Record<string, string> }>
  > {
    return Promise.all(
      files.map(async (relativePath) => {
        let file: string;
        try {
          file = await this.resolve({ projectId }, relativePath, false);
        } catch (error) {
          if ((error as { code?: unknown }).code === "not-found")
            return { path: relativePath, exists: false };
          throw error;
        }
        const content = await fs.readFile(file);
        const entry: {
          path: string;
          exists: boolean;
          file?: string;
          envKeys?: Record<string, string>;
        } = {
          path: relativePath,
          exists: true,
          file: createHmac("sha256", key).update(content).digest("hex"),
        };
        if (isEnvFile(relativePath) && content.length <= MAX_ENV_FILE_BYTES) {
          const envKeys: Record<string, string> = {};
          for (const [name, value] of parseEnv(content.toString("utf8"))) {
            envKeys[name] = createHmac("sha256", key).update(`${name}\0${value}`).digest("hex");
          }
          entry.envKeys = envKeys;
        }
        return entry;
      }),
    );
  }

  /** The plain value of one key, for an approved reveal or update only. */
  async envValues(
    projectId: string,
    relativePath: string,
    keys: string[],
  ): Promise<Record<string, string>> {
    if (!isEnvFile(relativePath)) throw new Error("Only .env files have keys.");
    const file = await this.resolve({ projectId }, relativePath, false);
    const values = new Map(parseEnv(await fs.readFile(file, "utf8")));
    const result: Record<string, string> = {};
    for (const name of keys) {
      const value = values.get(name);
      if (value !== undefined) result[name] = value;
    }
    return result;
  }

  /**
   * Set or remove keys in a project's `.env` file, keeping every other line
   * (comments, order, unrelated keys) as it is. Written atomically, 0600.
   */
  async applyEnvKeys(
    projectId: string,
    relativePath: string,
    set: Record<string, string>,
    remove: string[],
  ): Promise<{ set: number; removed: number }> {
    if (!isEnvFile(relativePath)) throw new Error("Only .env files have keys.");
    for (const name of [...Object.keys(set), ...remove]) {
      if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)) throw new Error("A key name is not valid.");
    }
    for (const value of Object.values(set)) {
      if (/[\r\n]/.test(value)) throw new Error("A value cannot span lines.");
    }
    const file = await this.resolve({ projectId }, relativePath, true);
    const previous = this.envWrites.get(file) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        const existing = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (existing && !existing.isFile())
          throw new Error("Only regular dotenv files can be updated.");
        const current = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "";
          throw error;
        });
        const lines = current.length ? current.split(/\r?\n/) : [];
        if (lines.at(-1) === "") lines.pop();
        const pending = new Map(Object.entries(set));
        const removing = new Set(remove);
        let removed = 0;
        const next: string[] = [];
        for (const line of lines) {
          const name = envLineKey(line);
          if (name && removing.has(name)) {
            removed += 1;
            continue;
          }
          if (name && Object.hasOwn(set, name) && !pending.has(name)) continue;
          if (name && pending.has(name)) {
            next.push(`${name}=${quoteEnv(pending.get(name)!)}`);
            pending.delete(name);
            continue;
          }
          next.push(line);
        }
        for (const [name, value] of pending) next.push(`${name}=${quoteEnv(value)}`);
        const temp = `${file}${UPLOAD_PREFIX}${randomUUID()}`;
        await fs.writeFile(temp, `${next.join("\n")}\n`, { mode: 0o600, flag: "wx" });
        await fs.rename(temp, file);
        return { set: Object.keys(set).length, removed };
      });
    this.envWrites.set(file, run);
    const cleanup = () => {
      if (this.envWrites.get(file) === run) this.envWrites.delete(file);
    };
    void run.then(cleanup, cleanup);
    return run;
  }
}

export function isEnvFile(relativePath: string): boolean {
  const name = path.basename(relativePath);
  return name === ".env" || name.startsWith(".env.") || name.endsWith(".env");
}

function envLineKey(line: string): string | null {
  const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(line);
  return match ? match[1]! : null;
}

/** `KEY=value` pairs of a dotenv file (last one wins); comments and blank lines skipped. */
export function parseEnv(text: string): Array<[string, string]> {
  const pairs = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const name = envLineKey(line);
    if (!name) continue;
    let value = line.slice(line.indexOf("=") + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    } else {
      const comment = value.search(/\s#/);
      if (comment >= 0) value = value.slice(0, comment).trimEnd();
    }
    pairs.set(name, value);
  }
  return [...pairs];
}

function quoteEnv(value: string): string {
  return /^[A-Za-z0-9_./:@+-]*$/.test(value) ? value : `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  const handle = await fs.open(file, fsConstants.O_RDONLY);
  try {
    for await (const chunk of handle.createReadStream()) hash.update(chunk as Buffer);
  } finally {
    await handle.close().catch(() => undefined);
  }
  return hash.digest("hex");
}
