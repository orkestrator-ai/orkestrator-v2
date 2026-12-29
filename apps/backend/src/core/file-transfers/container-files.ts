import { ContainerChannel, type Answer, type ContainerWorkspace } from "./container-channel.js";
import { changed, fatal, stagedChanged, transient, type TransferError } from "./errors.js";
import {
  OMITTED_REASONS,
  volumeOf,
  type DestinationFiles,
  type Digest,
  type ListedFile,
  type OmittedReason,
  type SmallFile,
  type SmallFileResult,
  type SourceFile,
  type SourceFiles,
  type SpaceReading,
  type WriteRules,
} from "./files.js";
import { BUNDLE_FILE_BYTES, PAGE_FILES } from "./limits.js";
import { scopePath, transferable } from "./scope-paths.js";

/**
 * The workspace of a container on this machine as one end of a transfer. The
 * helper in the container (`container-helper.ts`) does every file operation;
 * this side never opens a path the container controls.
 */

const REASONS: Readonly<Record<string, (path: string) => TransferError>> = {
  "source-changed": changed,
  "staged-changed": stagedChanged,
  short: () => transient("hash-failed", "The temporary file is shorter than expected."),
  "not-open": () => transient("not-open", "The environment's container was restarted."),
  "not-found": (path) => fatal("not-found", `${path} does not exist at the source.`),
  "not-regular": (path) => fatal("not-regular", `${path} is not a regular file.`),
  link: (path) => fatal("not-regular", `${path} is a link, which is not followed.`),
  changed: (path) => fatal("changed", `${path} changed there since it was compared.`),
  "path-changed": () =>
    fatal("path-changed", "A folder on the way changed or is a link in the environment."),
  "scope-missing": () => transient("scope-missing", "The environment has no workspace yet."),
  "git-metadata": () => fatal("git-metadata", "Git metadata cannot be transferred."),
  ENOSPC: () => fatal("insufficient-space", "The destination's disk is full."),
  EDQUOT: () => fatal("insufficient-space", "The destination's disk is full."),
  EACCES: (path) => denied(path),
  EPERM: (path) => denied(path),
  EROFS: (path) => denied(path),
};

function denied(path: string): TransferError {
  return fatal("permission-denied", `The environment may not open ${path}.`);
}

function check(answer: Answer, path: string): Answer {
  const { error } = answer.header;
  if (error === undefined) return answer;
  const reason = typeof error === "string" && Object.hasOwn(REASONS, error) ? REASONS[error] : null;
  throw reason?.(path) ?? fatal("failed", `${path} could not be handled in the environment.`);
}

const count = (value: unknown): number =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;

const rulesOf = ({ overwrite, executable, expectedSha256 }: WriteRules) => ({
  overwrite,
  executable,
  ...(expectedSha256 === undefined ? {} : { expected: expectedSha256 }),
});

/** The longest path the host takes from a container; Linux allows no longer one. */
const MAX_PATH = 4_096;

const pathsOf = (value: unknown): unknown[][] => {
  if (value === undefined) return [];
  if (Array.isArray(value) && value.every((entry) => Array.isArray(entry)))
    return value as unknown[][];
  throw unexpectedList();
};

function unexpectedList(): TransferError {
  return fatal("unexpected-list", "The environment listed something that was not asked for.");
}

/**
 * A page of a list the container made. It decides what is written at the
 * destination, so nothing passes that is not one of the `wanted` paths or
 * below one of them.
 */
function pageOf(
  header: Record<string, unknown>,
  wanted: ReadonlySet<string>,
): { files: ListedFile[]; left: Array<[path: string, reason: OmittedReason]> } {
  const asked = (value: unknown): string => {
    if (typeof value !== "string" || value.length > MAX_PATH) throw unexpectedList();
    if (wanted.has("") || wanted.has(value)) return value;
    for (let at = value.lastIndexOf("/"); at > 0; at = value.lastIndexOf("/", at - 1))
      if (wanted.has(value.slice(0, at))) return value;
    throw unexpectedList();
  };
  const files: ListedFile[] = [];
  const left: Array<[string, OmittedReason]> = [];
  for (const [path, size, executable, found] of pathsOf(header.files)) {
    const file = asked(path);
    if (!Number.isSafeInteger(size) || (size as number) < 0) throw unexpectedList();
    if (!transferable(file)) {
      left.push([file, "unreadable"]);
      continue;
    }
    files.push({
      path: file,
      size: size as number,
      executable: executable === true,
      ...(found === true ? { found: true } : {}),
    });
  }
  for (const [path, reason] of pathsOf(header.left)) {
    const known = OMITTED_REASONS.find((each) => each === reason);
    if (!known) throw unexpectedList();
    left.push([asked(path), known]);
  }
  return { files, left };
}

/** Lets the helper hash a file as it grows, one request at a time. */
class ContainerDigest implements Digest {
  at = 0;
  readonly sha256: Promise<string>;
  private limit = 0;
  private asking = false;
  private over = false;
  private settle!: { resolve(sha256: string): void; reject(error: unknown): void };

  constructor(
    private readonly size: number,
    private readonly ask: (limit: number) => Promise<Answer>,
  ) {
    this.sha256 = new Promise((resolve, reject) => {
      this.settle = { resolve, reject };
    });
    this.sha256.catch(() => undefined);
    if (size === 0) this.next();
  }

  advance(limit: number): void {
    this.limit = Math.max(this.limit, Math.min(limit, this.size));
    if (this.limit > this.at) this.next();
  }

  private next(): void {
    if (this.asking || this.over) return;
    this.asking = true;
    this.ask(this.limit).then(
      ({ header }) => {
        this.asking = false;
        this.at = count(header.at);
        if (typeof header.sha256 === "string") {
          this.over = true;
          this.settle.resolve(header.sha256);
        } else if (this.limit > this.at) this.next();
      },
      (error: unknown) => {
        this.asking = false;
        this.over = true;
        this.settle.reject(error);
      },
    );
  }
}

interface OpenSource {
  info: SourceFile;
  /** A small file came whole with the answer; nothing is open for it. */
  data?: Uint8Array;
  handle: number;
  generation: number;
  digest?: Digest;
}

export class ContainerSource implements SourceFiles {
  private readonly channel: ContainerChannel;
  private readonly files = new Map<string, Promise<OpenSource>>();

  constructor(workspace: ContainerWorkspace) {
    this.channel = new ContainerChannel(workspace);
  }

  async list(
    paths: readonly string[],
    page: (files: ListedFile[]) => void,
    omit: (path: string, reason: OmittedReason) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const wanted = paths.map((entry) => (entry === "." || entry === "./" ? "" : scopePath(entry)));
    const asked = new Set(wanted);
    const answer = await this.channel.cancellable(
      { op: "list", paths: wanted, page: PAGE_FILES },
      signal,
      (header) => {
        const { files, left } = pageOf(header, asked);
        page(files);
        for (const [path, reason] of left) omit(path, reason);
      },
    );
    check(answer, wanted.length === 1 ? wanted[0] || "The workspace" : "One of the paths");
  }

  private async opened(path: string): Promise<OpenSource> {
    const known = this.files.get(path);
    if (known) {
      const file = await known.catch(() => null);
      if (file && (file.data || file.generation === this.channel.generation)) return file;
      if (this.files.get(path) === known) this.files.delete(path);
      return this.opened(path);
    }
    const opening = this.openNow(path);
    this.files.set(path, opening);
    opening.catch(() => {
      if (this.files.get(path) === opening) this.files.delete(path);
    });
    return opening;
  }

  private async openNow(path: string): Promise<OpenSource> {
    const safe = scopePath(path);
    const { header, body } = check(
      await this.channel.call({ op: "open", path: safe, inline: BUNDLE_FILE_BYTES }),
      safe,
    );
    const { generation } = this.channel;
    const info = {
      size: count(header.size),
      version: String(header.version).slice(0, 200),
      executable: header.executable === true,
    };
    if (header.handle !== undefined) return { info, handle: count(header.handle), generation };
    if (body.length !== info.size) throw changed(path);
    return { info, data: Uint8Array.from(body), handle: 0, generation };
  }

  async open(path: string): Promise<SourceFile> {
    return (await this.opened(path)).info;
  }

  private async version(path: string, version: string): Promise<OpenSource> {
    const file = await this.opened(path);
    if (file.info.version === version) return file;
    throw changed(path);
  }

  /** A changed file is opened anew the next time it is asked for. */
  private async asked(path: string, answer: Promise<Answer>): Promise<Answer> {
    try {
      return check(await answer, path);
    } catch (error) {
      if ((error as TransferError).kind === "changed") await this.release(path);
      throw error;
    }
  }

  async read(path: string, version: string, offset: number, length: number): Promise<Uint8Array> {
    const file = await this.version(path, version);
    if (file.data) return file.data.subarray(offset, offset + length);
    const { handle, generation } = file;
    const { body } = await this.asked(
      path,
      this.channel.callOn(generation, { op: "read", handle, offset, length }),
    );
    if (body.length !== length) throw changed(path);
    return body;
  }

  digest(path: string, version: string): Digest {
    let started: Digest | null = null;
    let limit = 0;
    // The file may have to be opened first; the hash follows it from then on.
    const sha256 = this.version(path, version).then((file) => {
      started = this.digestOf(path, file);
      started.advance(limit);
      return started.sha256;
    });
    sha256.catch(() => undefined);
    return {
      advance: (to) => {
        limit = Math.max(limit, to);
        started?.advance(to);
      },
      get at() {
        return started?.at ?? 0;
      },
      sha256,
    };
  }

  private digestOf(path: string, file: OpenSource): Digest {
    if (file.digest) return file.digest;
    const { info, data, handle, generation } = file;
    file.digest = data
      ? {
          advance: () => undefined,
          at: info.size,
          sha256: Promise.resolve(new Bun.CryptoHasher("sha256").update(data).digest("hex")),
        }
      : new ContainerDigest(info.size, (limit) =>
          this.asked(
            path,
            this.channel.callOn(generation, { op: "follow", handle, limit, size: info.size }),
          ),
        );
    return file.digest;
  }

  async release(path: string): Promise<void> {
    const known = this.files.get(path);
    if (!known) return;
    this.files.delete(path);
    const file = await known.catch(() => null);
    if (!file || file.data || file.generation !== this.channel.generation) return;
    await this.channel
      .callOn(file.generation, { op: "release", handle: file.handle })
      .catch(() => undefined);
  }

  async close(): Promise<void> {
    this.files.clear();
    this.channel.close();
  }
}

interface OpenDestination {
  handle: number;
  generation: number;
  digest?: Digest;
}

export class ContainerDestination implements DestinationFiles {
  private readonly channel: ContainerChannel;
  private readonly files = new Map<string, OpenDestination>();

  constructor(workspace: ContainerWorkspace) {
    this.channel = new ContainerChannel(workspace);
  }

  async space(paths: readonly string[]): Promise<SpaceReading[]> {
    const wanted = paths.map(scopePath);
    const { header } = check(
      await this.channel.call({ op: "space", paths: wanted }),
      "The workspace",
    );
    const spaces = (Array.isArray(header.spaces) ? header.spaces : []) as unknown[];
    return wanted.map((_, index) => {
      const reading = spaces[index];
      const [free, total] = (Array.isArray(reading) ? reading : []) as unknown[];
      return volumeOf(count(free), count(total));
    });
  }

  place(): Promise<string> {
    return this.channel.container();
  }

  async occupied(paths: readonly string[]): Promise<boolean[]> {
    const wanted = paths.map(scopePath);
    const { header } = check(
      await this.channel.call({ op: "occupied", paths: wanted }),
      "One of the paths",
    );
    const answers = Array.isArray(header.occupied) ? header.occupied : [];
    return wanted.map((_, index) => answers[index] === true);
  }

  async prepare(
    path: string,
    temp: string,
    size: number,
    rules: WriteRules,
  ): Promise<{ state: "exists" } | { state: "open"; length: number }> {
    await this.release(path);
    const safe = scopePath(path);
    const { header } = check(
      await this.channel.call({ op: "prepare", path: safe, temp, size, rules: rulesOf(rules) }),
      safe,
    );
    if (header.state === "exists") return { state: "exists" };
    this.files.set(path, {
      handle: count(header.handle),
      generation: this.channel.generation,
    });
    return { state: "open", length: count(header.length) };
  }

  private async on(
    path: string,
    header: Record<string, unknown>,
    body?: Uint8Array,
  ): Promise<Answer> {
    const file = this.files.get(path);
    if (!file) throw transient("not-open", "The file is not open for writing.");
    const { handle, generation } = file;
    return check(await this.channel.callOn(generation, { ...header, handle }, body), path);
  }

  async write(path: string, offset: number, data: Uint8Array): Promise<void> {
    await this.on(path, { op: "write", offset }, data);
  }

  async sync(path: string): Promise<void> {
    await this.on(path, { op: "sync" });
  }

  digest(path: string, size: number): Digest {
    const file = this.files.get(path);
    if (!file) throw transient("not-open", "The file is not open for writing.");
    file.digest ??= new ContainerDigest(size, (limit) =>
      this.on(path, { op: "follow", limit, size }),
    );
    return file.digest;
  }

  async read(path: string, offset: number, length: number): Promise<Uint8Array> {
    return (await this.on(path, { op: "read", offset, length })).body;
  }

  async publish(path: string, size: number, rules: WriteRules): Promise<"published" | "exists"> {
    const { header } = await this.on(path, { op: "publish", size, rules: rulesOf(rules) });
    this.files.delete(path);
    return header.outcome === "exists" ? "exists" : "published";
  }

  async holds(path: string, size: number, sha256: string): Promise<boolean> {
    const safe = scopePath(path);
    const { header } = check(
      await this.channel.call({ op: "holds", path: safe, size, sha256 }),
      safe,
    );
    return header.holds === true;
  }

  async release(path: string): Promise<void> {
    const file = this.files.get(path);
    if (!file) return;
    this.files.delete(path);
    if (file.generation !== this.channel.generation) return;
    await this.channel
      .callOn(file.generation, { op: "release", handle: file.handle })
      .catch(() => undefined);
  }

  async discard(path: string, temp: string): Promise<void> {
    await this.release(path);
    const safe = scopePath(path);
    check(await this.channel.call({ op: "discard", path: safe, temp }), safe);
  }

  async writeSmall(files: readonly SmallFile[]): Promise<SmallFileResult[]> {
    const { header } = check(
      await this.channel.call(
        {
          op: "small",
          files: files.map(({ path, temp, data, rules }) => ({
            path: scopePath(path),
            temp,
            size: data.length,
            rules: rulesOf(rules),
          })),
        },
        Buffer.concat(files.map(({ data }) => data)),
      ),
      files.length === 1 ? files[0]!.path : "One of the files",
    );
    const results = Array.isArray(header.results) ? header.results : [];
    return files.map((_, index) => ({
      status: results[index] === "written" ? "written" : "exists",
    }));
  }

  async close(): Promise<void> {
    this.files.clear();
    this.channel.close();
  }
}
