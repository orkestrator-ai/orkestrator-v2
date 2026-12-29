/**
 * The program that reads and writes a container's workspace for a transfer
 * (docs/architecture/file-transfers.md, "Containers"). The machine that hosts
 * the container starts it with `docker exec -i` and talks to it over standard
 * input and output; it ends when its input does.
 *
 * It runs as the container's normal user and needs only the image's Node. It
 * is told paths, offsets and bytes: never a pass, an address or the journal,
 * because every program in the container could read those.
 *
 * Paths are taken apart and opened folder by folder below an open root with
 * `O_NOFOLLOW`, through `/proc/self/fd`, so a folder that is swapped for a
 * link in the meantime leads nowhere.
 *
 * Frames both ways: u32 header length, u32 body length, JSON header, body.
 */
export const CONTAINER_TRANSFER_HELPER = String.raw`
"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");
const C = fs.constants;
const ROOT = process.argv[1];
const TEMP = process.argv[2];
const FOLDER = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;
const READ = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;
const PIECE = 1024 * 1024;

function refuse(code) {
  return Object.assign(new Error(code), { refusal: code });
}
function send(header, body) {
  const json = Buffer.from(JSON.stringify(header));
  const length = body ? body.length : 0;
  const head = Buffer.allocUnsafe(8);
  head.writeUInt32BE(json.length, 0);
  head.writeUInt32BE(length, 4);
  process.stdout.write(length ? Buffer.concat([head, json, body]) : Buffer.concat([head, json]));
}
/** Once what was sent has left, so that a slow reader slows a long answer down. */
async function sent() {
  while (process.stdout.writableNeedDrain)
    await new Promise((resolve) => process.stdout.once("drain", resolve));
}

const at = (dir, name) => "/proc/self/fd/" + dir + "/" + name;
function split(relative) {
  const parts = String(relative).split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.includes("\0")) throw refuse("invalid-path");
    if (part.toLowerCase() === ".git") throw refuse("git-metadata");
  }
  return parts;
}
function close(fd) {
  try { fs.closeSync(fd); } catch {}
}
function openFolder(parts, create) {
  let fd;
  try {
    fd = fs.openSync(ROOT, FOLDER);
  } catch {
    throw refuse("scope-missing");
  }
  try {
    for (const part of parts) {
      let next;
      try {
        next = fs.openSync(at(fd, part), FOLDER);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        if (!create) throw refuse("not-found");
        try {
          fs.mkdirSync(at(fd, part));
        } catch (made) {
          if (made.code !== "EEXIST") throw made;
        }
        next = fs.openSync(at(fd, part), FOLDER);
      }
      close(fd);
      fd = next;
    }
    return fd;
  } catch (error) {
    close(fd);
    if (error.code === "ENOTDIR" || error.code === "ELOOP") throw refuse("path-changed");
    throw error;
  }
}
function parent(relative, create) {
  const parts = split(relative);
  const name = parts.pop();
  return { parts, name, dir: openFolder(parts, create) };
}
/** The regular file a name leads to, without following a link; null for nothing there. */
function openFile(dir, name, flags) {
  let fd;
  try {
    fd = fs.openSync(at(dir, name), flags === undefined ? READ : flags);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error.code === "ELOOP" || error.code === "EISDIR" || error.code === "ENXIO")
      throw refuse("not-regular");
    throw error;
  }
  if (fs.fstatSync(fd).isFile()) return fd;
  close(fd);
  throw refuse("not-regular");
}
const stamp = (fd) => fs.fstatSync(fd, { bigint: true });
/** Without the device: a container that restarts may see its disk under another number. */
const version = (s) => [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(".");
/** Whether nothing was written to a temporary file in between; a mark or a link is no write. */
const content = (s) => [s.dev, s.ino, s.size, s.mtimeNs].join(".");
function occupied(dir, name) {
  try {
    return fs.lstatSync(at(dir, name), { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
const read = (fd, buffer, start, length, position) =>
  new Promise((resolve, reject) =>
    fs.read(fd, buffer, start, length, position, (error, count) =>
      error ? reject(error) : resolve(count)));
async function readFully(fd, offset, length) {
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const count = await read(fd, buffer, done, length - done, offset + done);
    if (count === 0) break;
    done += count;
  }
  return buffer.subarray(0, done);
}
async function writeFully(fd, data, offset) {
  let done = 0;
  while (done < data.length)
    done += await new Promise((resolve, reject) =>
      fs.write(fd, data, done, data.length - done, offset + done, (error, count) =>
        error ? reject(error) : resolve(count)));
}
const datasync = (fd) =>
  new Promise((resolve, reject) =>
    fs.fdatasync(fd, (error) => (error ? reject(error) : resolve())));
async function hashFile(fd, size) {
  const hash = crypto.createHash("sha256");
  const piece = Buffer.allocUnsafe(PIECE);
  for (let done = 0; done < size; ) {
    const count = await read(fd, piece, 0, Math.min(PIECE, size - done), done);
    if (count === 0) return "";
    hash.update(piece.subarray(0, count));
    done += count;
  }
  return hash.digest("hex");
}

let last = 0;
const files = new Map();
function keep(file) {
  last += 1;
  files.set(last, file);
  return last;
}
function drop(handle) {
  const file = files.get(handle);
  if (!file) return;
  files.delete(handle);
  close(file.fd);
  close(file.dir);
}
function opened(handle) {
  const file = files.get(handle);
  if (!file) throw refuse("not-open");
  return file;
}
/** A source is still the version that was opened, under its name too. */
function unchanged(file) {
  const named = occupied(file.dir, file.name);
  return version(stamp(file.fd)) === file.version && named !== null && version(named) === file.version;
}

/** What is at the destination now, when it still satisfies the rules. */
async function checkRules(dir, name, rules) {
  if (rules.expected === undefined)
    return { exists: !rules.overwrite && occupied(dir, name) !== null, current: null };
  const fd = openFile(dir, name);
  if (fd === null) {
    if (rules.expected !== null) throw refuse("changed");
    return { exists: false, current: null };
  }
  try {
    const before = stamp(fd);
    if (rules.expected === null || (await hashFile(fd, Number(before.size))) !== rules.expected)
      throw refuse("changed");
    if (version(stamp(fd)) !== version(before)) throw refuse("changed");
    return { exists: false, current: version(before) };
  } finally {
    close(fd);
  }
}
function remove(dir, name) {
  try {
    fs.unlinkSync(at(dir, name));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
function assertTemp(name) {
  if (typeof name !== "string" || !name.startsWith(TEMP) || name.includes("/"))
    throw refuse("invalid-path");
}
async function putInPlace(file, size, rules) {
  const { parts, dir, name, temp, fd, left } = file;
  const { current } = await checkRules(dir, name, { ...rules, overwrite: true });
  // From here to the end nothing is awaited.
  const again = openFolder(parts, false);
  try {
    const here = fs.fstatSync(again);
    const open = fs.fstatSync(dir);
    if (here.ino !== open.ino || here.dev !== open.dev) throw refuse("path-changed");
  } finally {
    close(again);
  }
  const staged = stamp(fd);
  const named = occupied(dir, temp);
  if (!named || named.ino !== staged.ino) throw refuse("path-changed");
  if (left !== content(staged) || Number(staged.size) !== size) throw refuse("staged-changed");
  const previous = occupied(dir, name);
  if (rules.expected !== undefined) {
    const now = previous && version(previous);
    if (now !== current) throw refuse("changed");
  }
  if (rules.overwrite && previous && !previous.isFile()) throw refuse("not-regular");
  const mode = rules.overwrite && previous
    ? (Number(previous.mode) & 0o777) | (rules.executable && rules.expected === undefined ? 0o100 : 0)
    : rules.executable ? 0o700 : 0o600;
  fs.fchmodSync(fd, mode);
  if (rules.overwrite && rules.expected !== null) {
    fs.renameSync(at(dir, temp), at(dir, name));
    return "published";
  }
  let published = true;
  try {
    fs.linkSync(at(dir, temp), at(dir, name));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    // A crash between the two steps leaves both names on one file.
    published = occupied(dir, name)?.ino === staged.ino;
  }
  remove(dir, temp);
  if (!published && rules.expected === null) throw refuse("changed");
  return published ? "published" : "exists";
}

function spaceIn(parts) {
  for (let depth = parts.length; ; depth -= 1) {
    let dir;
    try {
      dir = openFolder(parts.slice(0, depth), false);
    } catch (error) {
      if (depth > 0 && error.refusal === "not-found") continue;
      throw error;
    }
    try {
      const space = fs.statfsSync("/proc/self/fd/" + dir);
      return [space.bavail * space.bsize, space.blocks * space.bsize];
    } finally {
      close(dir);
    }
  }
}

const cancelled = new Set();
const operations = {
  hello() {
    return { ok: typeof fs.statfsSync === "function" && fs.existsSync("/proc/self/fd") };
  },
  /** For each path, what is free where its nearest existing folder is. */
  space({ paths }) {
    const known = new Map();
    return {
      spaces: paths.map((path) => {
        const parts = split(path);
        parts.pop();
        const folder = parts.join("/");
        if (!known.has(folder)) known.set(folder, spaceIn(parts));
        return known.get(folder);
      }),
    };
  },
  async list({ id, paths, page }) {
    let found = [];
    let left = [];
    const flush = () => {
      if (found.length + left.length > 0) send({ id, files: found, left });
      found = [];
      left = [];
    };
    const add = (list, entry) => {
      list.push(entry);
      if (found.length + left.length >= page) flush();
    };
    // Depth first with the folders on the way down open, read a few entries at
    // a time: memory follows the depth of the tree and never its width.
    const walk = async (parts, prefix) => {
      const open = [];
      const enter = (parts, prefix) => {
        let dir;
        try {
          dir = openFolder(parts, false);
          const entries = fs.opendirSync("/proc/self/fd/" + dir, { bufferSize: 64 });
          open.push({ parts, prefix, dir, entries });
        } catch {
          if (dir !== undefined) close(dir);
          add(left, [prefix, "unreadable"]);
        }
      };
      const leave = ({ dir, entries }) => {
        try { entries.closeSync(); } catch {}
        close(dir);
      };
      try {
        enter(parts, prefix);
        for (let count = 1; open.length > 0; count += 1) {
          if (count % 256 === 0) {
            await sent();
            await new Promise((resolve) => setImmediate(resolve));
          }
          if (cancelled.has(id)) throw refuse("cancelled");
          const folder = open[open.length - 1];
          let entry = null;
          try {
            entry = folder.entries.readSync();
          } catch {
            add(left, [folder.prefix, "unreadable"]);
          }
          if (!entry) {
            leave(open.pop());
            continue;
          }
          const { name } = entry;
          const relative = folder.prefix ? folder.prefix + "/" + name : name;
          let kind = entry;
          if (![entry.isFile(), entry.isDirectory(), entry.isSymbolicLink()].includes(true))
            // Some file systems do not say what an entry is.
            try { kind = fs.lstatSync(at(folder.dir, name)); } catch {}
          if (name.toLowerCase() === ".git") add(left, [relative, "git"]);
          else if (kind.isSymbolicLink()) add(left, [relative, "link"]);
          else if (/[\0\r\n\\]/.test(name)) add(left, [relative, "unreadable"]);
          else if (kind.isDirectory()) enter([...folder.parts, name], relative);
          else if (!kind.isFile()) add(left, [relative, "special"]);
          else if (name.startsWith(TEMP)) add(left, [relative, "temporary"]);
          else {
            let stats = null;
            try { stats = fs.lstatSync(at(folder.dir, name)); } catch {}
            if (stats && stats.isFile())
              add(found, [relative, stats.size, (stats.mode & 0o111) !== 0, true]);
            else add(left, [relative, "unreadable"]);
          }
        }
      } finally {
        for (const folder of open) leave(folder);
      }
    };
    for (const requested of paths) {
      if (requested === "") {
        await walk([], "");
        continue;
      }
      const { parts, name, dir } = parent(requested, false);
      let stats;
      try {
        stats = occupied(dir, name);
      } finally {
        close(dir);
      }
      if (!stats) throw refuse("not-found");
      if (stats.isDirectory()) await walk([...parts, name], requested);
      else if (stats.isFile())
        add(found, [requested, Number(stats.size), (Number(stats.mode) & 0o111) !== 0, false]);
      else throw refuse(stats.isSymbolicLink() ? "link" : "not-regular");
    }
    flush();
    return {};
  },
  async open({ path, inline }) {
    const { name, dir } = parent(path, false);
    let fd = null;
    try {
      fd = openFile(dir, name);
      if (fd === null) throw refuse("not-found");
      const now = stamp(fd);
      const file = { dir, name, fd, version: version(now), size: Number(now.size) };
      const info = {
        size: file.size,
        version: file.version,
        executable: (Number(now.mode) & 0o111) !== 0,
      };
      if (file.size <= inline) {
        const data = await readFully(fd, 0, file.size);
        if (data.length !== file.size || !unchanged(file)) throw refuse("source-changed");
        close(fd);
        close(dir);
        return [info, data];
      }
      return { ...info, handle: keep(file) };
    } catch (error) {
      if (fd !== null) close(fd);
      close(dir);
      throw error;
    }
  },
  async read({ handle, offset, length }) {
    const file = opened(handle);
    const data = await readFully(file.fd, offset, length);
    if (file.version && (data.length !== length || !unchanged(file))) throw refuse("source-changed");
    return [{}, data];
  },
  /** Hashes on to "limit"; answers with the hash once the whole file was read. */
  async follow({ handle, limit, size }) {
    const file = opened(handle);
    file.hash ??= crypto.createHash("sha256");
    file.hashed ??= 0;
    const piece = Buffer.allocUnsafe(PIECE);
    while (file.hashed < limit) {
      const count = await read(file.fd, piece, 0, Math.min(PIECE, limit - file.hashed), file.hashed);
      opened(handle);
      if (count === 0) throw refuse(file.version ? "source-changed" : "short");
      file.hash.update(piece.subarray(0, count));
      file.hashed += count;
    }
    if (file.hashed < size) return { at: file.hashed };
    if (file.version && !unchanged(file)) throw refuse("source-changed");
    const sha256 = file.hash.digest("hex");
    file.hash = undefined;
    file.hashed = undefined;
    return { at: size, sha256 };
  },
  release({ handle }) {
    drop(handle);
    return {};
  },
  occupied({ paths }) {
    return {
      occupied: paths.map((path) => {
        try {
          const { name, dir } = parent(path, false);
          try {
            return occupied(dir, name) !== null;
          } finally {
            close(dir);
          }
        } catch (error) {
          if (error.refusal === "not-found") return false;
          throw error;
        }
      }),
    };
  },
  async prepare({ path, temp, size, rules }) {
    assertTemp(temp);
    const { parts, name, dir } = parent(path, true);
    let fd = null;
    try {
      if ((await checkRules(dir, name, rules)).exists) {
        remove(dir, temp);
        close(dir);
        return { state: "exists" };
      }
      try {
        fd = openFile(dir, temp, C.O_RDWR | C.O_NOFOLLOW | C.O_NONBLOCK);
      } catch (error) {
        if (!error.refusal) throw error;
        remove(dir, temp);
      }
      if (fd !== null) {
        const stats = fs.fstatSync(fd);
        // Only this transfer's own private file may be continued.
        if (stats.nlink !== 1 || stats.size > size || stats.uid !== process.getuid()) {
          close(fd);
          fd = null;
          remove(dir, temp);
        }
      }
      if (fd === null) {
        fd = fs.openSync(at(dir, temp), C.O_RDWR | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
      }
      const now = stamp(fd);
      const file = { parts, dir, name, temp, fd, left: content(now), turn: Promise.resolve() };
      return { state: "open", length: Number(now.size), handle: keep(file) };
    } catch (error) {
      if (fd !== null) close(fd);
      close(dir);
      throw error;
    }
  },
  /** One after another: the file must still be as the last write left it. */
  async write({ handle, offset }, body) {
    const file = opened(handle);
    const writing = file.turn.then(async () => {
      const { fd } = opened(handle);
      const mine = file.left === content(stamp(fd));
      await writeFully(fd, body, offset);
      file.left = mine ? content(stamp(fd)) : "";
    });
    file.turn = writing.catch(() => {});
    await writing;
    return {};
  },
  async sync({ handle }) {
    await datasync(opened(handle).fd);
    return {};
  },
  async publish({ handle, size, rules }) {
    const file = opened(handle);
    await file.turn;
    const outcome = await putInPlace(file, size, rules);
    drop(handle);
    return { outcome };
  },
  async holds({ path, size, sha256 }) {
    let dir;
    let fd = null;
    try {
      const found = parent(path, false);
      dir = found.dir;
      fd = openFile(dir, found.name);
      if (fd === null || fs.fstatSync(fd).size !== size) return { holds: false };
      return { holds: (await hashFile(fd, size)) === sha256 };
    } catch {
      return { holds: false };
    } finally {
      if (fd !== null) close(fd);
      if (dir !== undefined) close(dir);
    }
  },
  discard({ path, temp }) {
    assertTemp(temp);
    let found;
    try {
      found = parent(path, false);
    } catch (error) {
      if (error.refusal) return {};
      throw error;
    }
    try {
      remove(found.dir, temp);
    } finally {
      close(found.dir);
    }
    return {};
  },
  async small({ files: list }, body) {
    const results = [];
    let start = 0;
    for (const { path, temp, size, rules } of list) {
      const data = body.subarray(start, start + size);
      start += size;
      assertTemp(temp);
      const { parts, name, dir } = parent(path, true);
      let fd = null;
      try {
        if ((await checkRules(dir, name, rules)).exists) {
          results.push("exists");
          continue;
        }
        remove(dir, temp);
        fd = fs.openSync(at(dir, temp), C.O_RDWR | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
        await writeFully(fd, data, 0);
        await datasync(fd);
        const staged = { parts, dir, name, temp, fd, left: content(stamp(fd)) };
        const outcome = await putInPlace(staged, size, rules);
        results.push(outcome === "published" ? "written" : "exists");
      } catch (error) {
        remove(dir, temp);
        throw error;
      } finally {
        if (fd !== null) close(fd);
        close(dir);
      }
    }
    return { results };
  },
  cancel({ list }) {
    cancelled.add(list);
    return {};
  },
};

let busy = 0;
async function handle(header, body) {
  const { id, op } = header;
  busy += 1;
  try {
    if (!Object.hasOwn(operations, op)) throw refuse("unknown-operation");
    const answer = await operations[op](header, body);
    if (Array.isArray(answer)) send({ id, done: true, ...answer[0] }, answer[1]);
    else send({ id, done: true, ...answer });
  } catch (error) {
    send({ id, done: true, error: error.refusal || error.code || "failed" });
  } finally {
    busy -= 1;
    cancelled.delete(id);
  }
}

let chunks = [];
let held = 0;
let needed = 8;
let lengths = null;
process.stdin.on("data", (chunk) => {
  chunks.push(chunk);
  held += chunk.length;
  while (held >= needed) {
    let data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, held);
    if (!lengths) {
      lengths = { header: data.readUInt32BE(0), body: data.readUInt32BE(4) };
      needed = 8 + lengths.header + lengths.body;
      chunks = [data];
      continue;
    }
    const header = JSON.parse(data.toString("utf8", 8, 8 + lengths.header));
    const body = data.subarray(8 + lengths.header, needed);
    data = data.subarray(needed);
    chunks = data.length ? [data] : [];
    held = data.length;
    needed = 8;
    lengths = null;
    void handle(header, body);
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdout.on("error", () => process.exit(0));
setInterval(() => { if (busy > 0) send({ id: 0 }); }, 10000).unref();
`;
