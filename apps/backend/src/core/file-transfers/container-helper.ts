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
  const { parts, dir, name, temp, fd } = file;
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
  if (!named || named.ino !== staged.ino || Number(staged.size) !== size)
    throw refuse("path-changed");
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

const cancelled = new Set();
const operations = {
  hello() {
    return { ok: typeof fs.statfsSync === "function" && fs.existsSync("/proc/self/fd") };
  },
  space() {
    const space = fs.statfsSync(ROOT);
    return { free: space.bavail * space.bsize, total: space.blocks * space.bsize };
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
    const walk = async (parts, prefix) => {
      const pending = [{ parts, prefix }];
      while (pending.length > 0) {
        const folder = pending.pop();
        if (cancelled.has(id)) throw refuse("cancelled");
        await new Promise((resolve) => setImmediate(resolve));
        let dir;
        let entries;
        try {
          dir = openFolder(folder.parts, false);
          entries = fs.readdirSync("/proc/self/fd/" + dir, { withFileTypes: true });
        } catch {
          if (dir !== undefined) close(dir);
          add(left, [folder.prefix, "unreadable"]);
          continue;
        }
        entries.sort((a, b) => (a.name < b.name ? -1 : 1));
        const folders = [];
        for (const entry of entries) {
          const relative = folder.prefix ? folder.prefix + "/" + entry.name : entry.name;
          if (entry.name.toLowerCase() === ".git") add(left, [relative, "git"]);
          else if (entry.isSymbolicLink()) add(left, [relative, "link"]);
          else if (entry.isDirectory())
            folders.push({ parts: [...folder.parts, entry.name], prefix: relative });
          else if (!entry.isFile()) add(left, [relative, "special"]);
          else if (entry.name.startsWith(TEMP)) add(left, [relative, "temporary"]);
          else {
            let stats = null;
            try { stats = fs.lstatSync(at(dir, entry.name)); } catch {}
            if (stats && stats.isFile() && !/[\0\r\n\\]/.test(entry.name))
              add(found, [relative, stats.size, (stats.mode & 0o111) !== 0, true]);
            else add(left, [relative, "unreadable"]);
          }
        }
        close(dir);
        pending.push(...folders.reverse());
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
      if (count === 0) throw refuse(file.version ? "source-changed" : "path-changed");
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
      let resumed = true;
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
        resumed = false;
        fd = fs.openSync(at(dir, temp), C.O_RDWR | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
      }
      return { state: "open", resumed, handle: keep({ parts, dir, name, temp, fd }) };
    } catch (error) {
      if (fd !== null) close(fd);
      close(dir);
      throw error;
    }
  },
  async write({ handle, offset }, body) {
    await writeFully(opened(handle).fd, body, offset);
    return {};
  },
  async sync({ handle }) {
    await datasync(opened(handle).fd);
    return {};
  },
  async publish({ handle, size, rules }) {
    const outcome = await putInPlace(opened(handle), size, rules);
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
        fs.writeSync(fd, data, 0, data.length, 0);
        await datasync(fd);
        const outcome = await putInPlace({ parts, dir, name, temp, fd }, size, rules);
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
