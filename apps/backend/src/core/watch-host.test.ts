import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { WATCH_HOST_MAX_LINE_CHARS, WatchHost, watchDirectory } from "./watch-host.js";

/**
 * A helper process the test plays both ends of. Both pipes count what was
 * written and what the reader received, so `flushed` resolves once every line
 * has been delivered: the host reads synchronously from its `data` listener,
 * which was registered first.
 */
function fakeHelper() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    kill: () => boolean;
    unref: () => void;
    killed: number;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.killed = 0;
  child.kill = () => {
    child.killed += 1;
    return true;
  };
  child.unref = () => undefined;
  const counts = { toHelper: 0, received: 0, toHost: 0, read: 0 };
  let waiters: Array<() => void> = [];
  const settle = () => {
    if (counts.received < counts.toHelper || counts.read < counts.toHost) return;
    const done = waiters;
    waiters = [];
    for (const resolve of done) resolve();
  };
  const hostWrite = child.stdin.write.bind(child.stdin) as (chunk: string) => boolean;
  (child.stdin as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => {
    counts.toHelper += chunk.length;
    return hostWrite(chunk);
  };
  const sent: Array<Record<string, unknown>> = [];
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: string) => {
    counts.received += chunk.length;
    for (const line of chunk.split("\n")) if (line) sent.push(JSON.parse(line));
    settle();
  });
  let counting = false;
  /** Writes to the host's end; the host attached its reader when it spawned this helper. */
  const write = (text: string) => {
    if (!counting) {
      counting = true;
      child.stdout.on("data", (chunk: string) => {
        counts.read += chunk.length;
        settle();
      });
    }
    counts.toHost += text.length;
    child.stdout.write(text);
  };
  return {
    child: child as unknown as ChildProcess,
    raw: child,
    sent,
    write,
    say: (message: unknown) => write(`${JSON.stringify(message)}\n`),
    /** Resolves once both ends have read everything written to them. */
    flushed: () =>
      new Promise<void>((resolve) => {
        waiters.push(resolve);
        settle();
      }),
  };
}

function hostWith() {
  const helpers: Array<ReturnType<typeof fakeHelper>> = [];
  const host = new WatchHost(() => {
    const helper = fakeHelper();
    helpers.push(helper);
    return helper.child;
  });
  return { host, helpers };
}

describe("WatchHost", () => {
  test("linked worktrees share a watch until its last independent handle closes", async () => {
    const { host, helpers } = hostWith();
    const seen: string[] = [];
    const listen = (name: string, recursive = true) => {
      const handle = host.watch("/repo/.git/refs", (_, file) => seen.push(`${name} ${file}`), {
        recursive,
      });
      handle.onEventsLost?.(() => seen.push(`${name} lost`));
      return handle;
    };
    const first = listen("first");
    const second = listen("second");
    const shallow = listen("shallow", false);
    first.close();
    await expect(first.established).rejects.toMatchObject({ code: "ECANCELED" });
    const helper = helpers[0]!;
    helper.say({ type: "ready", id: 1 });
    await second.established;
    const late = listen("late");
    await late.established;
    expect(host.openWatches).toBe(3);
    helper.say({ type: "events", batches: [[1, [["rename", "heads/main"]], true, true]] });
    helper.say({ type: "ready", id: 2 });
    await shallow.established;
    expect(helper.sent).toEqual([
      { op: "watch", id: 1, path: "/repo/.git/refs", recursive: true },
      { op: "watch", id: 2, path: "/repo/.git/refs", recursive: false },
    ]);
    expect(seen).toEqual([
      "second heads/main",
      "second null",
      "second lost",
      "late heads/main",
      "late null",
      "late lost",
    ]);
    second.close();
    late.close();
    shallow.close();
    const drained = once(helper.raw.stdin, "end");
    helper.raw.stdin.end();
    await drained;
    expect(helper.sent.slice(2)).toEqual([
      { op: "close", id: 1 },
      { op: "close", id: 2 },
    ]);
    expect(host.openWatches).toBe(0);
  });

  test("a failed shared watch rejects all subscribers and can be opened again", async () => {
    const { host, helpers } = hostWith();
    const errors: string[] = [];
    const subscribe = () => {
      const handle = host.watch("/repo/.git", () => undefined, { recursive: false });
      handle.on("error", (error) => errors.push(error.message));
      return handle;
    };
    const a = subscribe();
    const b = subscribe();
    const helper = helpers[0]!;
    helper.say({ type: "error", id: 1, code: "ENOENT" });
    for (const handle of [a, b])
      await expect(handle.established).rejects.toMatchObject({ code: "ENOENT" });
    expect(errors).toHaveLength(2);
    expect(host.openWatches).toBe(0);
    const replacement = subscribe();
    a.close();
    helper.say({ type: "ready", id: 2 });
    await replacement.established;
    expect(host.openWatches).toBe(1);
    replacement.close();
  });

  test("a listener can close a sibling or itself, or subscribe again, during a shared batch", async () => {
    const { host, helpers } = hostWith();
    // Another directory's watch first, so the shared one is not id 1.
    const unrelated = host.watch("/elsewhere", () => undefined, { recursive: true });
    const helper = helpers[0]!;
    const seen: string[] = [];
    let replacement: ReturnType<typeof host.watch> | undefined;
    const listen = (name: string, onEvent?: () => void) => {
      const handle = host.watch(
        "/repo",
        (_, file) => {
          seen.push(`${name} ${file}`);
          onEvent?.();
        },
        { recursive: true },
      );
      handle.onEventsLost?.(() => seen.push(`${name} lost`));
      return handle;
    };
    const first = listen("first", () => {
      if (replacement) return;
      sibling.close();
      replacement = listen("replacement");
    });
    const sibling = listen("sibling");
    const self = listen("self", () => self.close());
    const kept = listen("kept");
    helper.say({
      type: "events",
      batches: [
        [
          2,
          [
            ["rename", "x"],
            ["change", "y"],
          ],
          true,
          true,
        ],
      ],
    });
    await helper.flushed();
    // A closed handle hears nothing more, and one subscribed during the batch
    // hears nothing of it.
    expect(seen).toEqual([
      "first x",
      "first y",
      "first null",
      "first lost",
      "self x",
      "kept x",
      "kept y",
      "kept null",
      "kept lost",
    ]);
    expect(host.openWatches).toBe(4);
    expect(helper.sent.filter((message) => message.path === "/repo")).toHaveLength(1);
    seen.length = 0;
    helper.say({ type: "events", batches: [[2, [["rename", "z"]], false]] });
    await helper.flushed();
    expect(seen).toEqual(["first z", "kept z", "replacement z"]);
    for (const handle of [first, kept, replacement!, unrelated]) handle.close();
  });

  test("closing the last handle during a batch ends the watch, and a new one starts afresh", async () => {
    const { host, helpers } = hostWith();
    const seen: string[] = [];
    let replacement: ReturnType<typeof host.watch> | undefined;
    const only = host.watch(
      "/repo",
      (_, file) => {
        seen.push(`only ${file}`);
        only.close();
        replacement = host.watch("/repo", (_type, name) => seen.push(`replacement ${name}`), {
          recursive: true,
        });
      },
      { recursive: true },
    );
    only.onEventsLost?.(() => seen.push("only lost"));
    const helper = helpers[0]!;
    helper.say({
      type: "events",
      batches: [
        [
          1,
          [
            ["rename", "x"],
            ["rename", "y"],
          ],
          true,
          true,
        ],
      ],
    });
    await helper.flushed();
    expect(seen).toEqual(["only x"]);
    expect(helper.sent).toEqual([
      { op: "watch", id: 1, path: "/repo", recursive: true },
      { op: "close", id: 1 },
      { op: "watch", id: 2, path: "/repo", recursive: true },
    ]);
    // The old watch's late events reach nobody; the new one's reach its handle.
    helper.say({ type: "events", batches: [[1, [["rename", "late"]], false]] });
    helper.say({ type: "events", batches: [[2, [["rename", "fresh"]], false]] });
    await helper.flushed();
    expect(seen).toEqual(["only x", "replacement fresh"]);
    expect(host.openWatches).toBe(1);
    replacement!.close();
  });

  test("a lost helper or a refused watch fails each handle of a shared directory once", async () => {
    const { host, helpers } = hostWith();
    const errors: string[] = [];
    const subscribe = (name: string, target = "/repo") => {
      const handle = host.watch(target, () => undefined, { recursive: true });
      handle.on("error", (error: NodeJS.ErrnoException) => errors.push(`${name} ${error.code}`));
      return handle;
    };
    subscribe("a");
    subscribe("b");
    subscribe("other", "/other");
    helpers[0]!.raw.emit("exit", 1);
    expect(errors.sort()).toEqual(["a EWATCHHOST", "b EWATCHHOST", "other EWATCHHOST"]);
    expect(host.openWatches).toBe(0);

    // A refusal: one handle's error listener closes its sibling, which is then
    // cancelled rather than failed, and a resubscribe opens a fresh watch.
    errors.length = 0;
    let retried: ReturnType<typeof host.watch> | undefined;
    const first = host.watch("/repo", () => undefined, { recursive: true });
    const second = host.watch("/repo", () => undefined, { recursive: true });
    first.on("error", (error: NodeJS.ErrnoException) => {
      errors.push(`first ${error.code}`);
      second.close();
      retried = subscribe("retried");
    });
    second.on("error", (error: NodeJS.ErrnoException) => errors.push(`second ${error.code}`));
    const helper = helpers[1]!;
    await helper.flushed();
    const refusedId = helper.sent.at(-1)!.id;
    helper.say({ type: "error", id: refusedId, code: "ENOENT" });
    await helper.flushed();
    expect(errors).toEqual(["first ENOENT"]);
    await expect(second.established).rejects.toMatchObject({ code: "ECANCELED" });
    expect(helper.sent.at(-1)).toMatchObject({ op: "watch", path: "/repo" });
    expect(helper.sent.at(-1)!.id).not.toBe(refusedId);
    expect(host.openWatches).toBe(1);
    retried!.close();
  });

  test("a start returns before the helper answers, and only asks it", async () => {
    const { host, helpers } = hostWith();
    let established = false;
    const handle = host.watch("/wt", () => undefined, { recursive: true });
    void handle.established?.then(() => (established = true));
    await helpers[0]!.flushed();
    expect(helpers).toHaveLength(1);
    expect(helpers[0]!.sent).toEqual([{ op: "watch", id: 1, path: "/wt", recursive: true }]);
    expect(established).toBe(false);

    helpers[0]!.say({ type: "ready", id: 1 });
    await helpers[0]!.flushed();
    expect(established).toBe(true);
  });

  test("delivers a batch to its own watch, and reports overflow as an unknown path", async () => {
    const { host, helpers } = hostWith();
    const seen: Array<[string, string, string | null]> = [];
    host.watch("/a", (type, name) => seen.push(["a", type, name]), { recursive: true });
    host.watch("/b", (type, name) => seen.push(["b", type, name]), { recursive: true });
    helpers[0]!.say({
      type: "events",
      batches: [
        [
          1,
          [
            ["rename", "x"],
            ["change", "y"],
          ],
          true,
        ],
        [2, [["rename", null]], false],
      ],
    });
    await helpers[0]!.flushed();
    expect(seen).toEqual([
      ["a", "rename", "x"],
      ["a", "change", "y"],
      ["a", "change", null],
      ["b", "rename", null],
    ]);
  });

  test("a lost flag reaches only that watch's lost listeners, after its events", async () => {
    const { host, helpers } = hostWith();
    const seen: string[] = [];
    const a = host.watch("/a", (type, name) => seen.push(`a ${type} ${name}`), {
      recursive: true,
    });
    const b = host.watch("/b", (type, name) => seen.push(`b ${type} ${name}`), {
      recursive: true,
    });
    a.onEventsLost?.(() => seen.push("a lost"));
    b.onEventsLost?.(() => seen.push("b lost"));
    helpers[0]!.say({
      type: "events",
      batches: [
        [1, [["rename", "x"]], false, true],
        [2, [["change", "y"]], false, false],
        // An older helper sends no flag at all.
        [2, [["change", "z"]], false],
      ],
    });
    await helpers[0]!.flushed();
    expect(seen).toEqual(["a rename x", "a lost", "b change y", "b change z"]);

    // A watch closed by one of its own listeners hears nothing more.
    seen.length = 0;
    const c = host.watch(
      "/c",
      () => {
        seen.push("c event");
        c.close();
      },
      { recursive: true },
    );
    c.onEventsLost?.(() => seen.push("c lost"));
    helpers[0]!.say({ type: "events", batches: [[3, [["rename", "q"]], false, true]] });
    await helpers[0]!.flushed();
    expect(seen).toEqual(["c event"]);
  });

  test("a close returns at once, tells the helper, and silences late events", async () => {
    const { host, helpers } = hostWith();
    const seen: Array<string | null> = [];
    const errors: Error[] = [];
    const handle = host.watch("/a", (_type, name) => seen.push(name), { recursive: true });
    handle.on("error", (error) => errors.push(error));
    handle.close();
    handle.close();
    await expect(handle.established).rejects.toMatchObject({ code: "ECANCELED" });
    await helpers[0]!.flushed();
    expect(helpers[0]!.sent.filter((message) => message.op === "close")).toEqual([
      { op: "close", id: 1 },
    ]);
    helpers[0]!.say({ type: "events", batches: [[1, [["rename", "late"]], false]] });
    helpers[0]!.say({ type: "ready", id: 1 });
    await helpers[0]!.flushed();
    expect(seen).toEqual([]);
    expect(errors).toEqual([]);
    expect(host.openWatches).toBe(0);
  });

  test("a refused watch reports its code through `error` and rejects `established`", async () => {
    const { host, helpers } = hostWith();
    const errors: NodeJS.ErrnoException[] = [];
    const handle = host.watch("/gone", () => undefined, { recursive: true });
    handle.on("error", (error) => errors.push(error));
    helpers[0]!.say({ type: "error", id: 1, code: "ENOENT" });
    await expect(handle.established).rejects.toMatchObject({ code: "ENOENT" });
    expect(errors.map((error) => error.code)).toEqual(["ENOENT"]);
    expect(host.openWatches).toBe(0);
  });

  test("an error before anyone listens still reaches the first listener", async () => {
    const { host, helpers } = hostWith();
    const handle = host.watch("/gone", () => undefined, { recursive: true });
    helpers[0]!.say({ type: "error", id: 1, code: "ENOENT" });
    await helpers[0]!.flushed();
    const errors: unknown[] = [];
    handle.on("error", (error) => errors.push(error));
    expect(errors).toHaveLength(1);
  });

  test("a lost helper fails every open watch, and the next start spawns another", async () => {
    const { host, helpers } = hostWith();
    const errors: unknown[] = [];
    host.watch("/a", () => undefined, { recursive: true }).on("error", (e) => errors.push(e));
    host.watch("/b", () => undefined, { recursive: true }).on("error", (e) => errors.push(e));
    helpers[0]!.raw.emit("exit", 1);
    expect(errors).toHaveLength(2);
    expect(host.openWatches).toBe(0);

    host.watch("/c", () => undefined, { recursive: true });
    await helpers.at(-1)!.flushed();
    expect(helpers).toHaveLength(2);
    expect(helpers[1]!.sent).toEqual([{ op: "watch", id: 3, path: "/c", recursive: true }]);
  });

  test("a helper that cannot be spawned degrades to the watch's error", async () => {
    const host = new WatchHost(() => {
      throw new Error("spawn refused");
    });
    const handle = host.watch("/a", () => undefined, { recursive: true });
    await expect(handle.established).rejects.toMatchObject({ code: "EWATCHHOST" });
  });

  test("garbage or an unbounded line from the helper ends it", async () => {
    const { host, helpers } = hostWith();
    const errors: unknown[] = [];
    host.watch("/a", () => undefined, { recursive: true }).on("error", (e) => errors.push(e));
    helpers[0]!.write("not json\n");
    await helpers[0]!.flushed();
    expect(errors).toHaveLength(1);
    expect(helpers[0]!.raw.killed).toBe(1);

    host.watch("/b", () => undefined, { recursive: true }).on("error", (e) => errors.push(e));
    helpers[1]!.write("x".repeat(WATCH_HOST_MAX_LINE_CHARS + 1));
    await helpers[1]!.flushed();
    expect(errors).toHaveLength(2);
    expect(helpers[1]!.raw.killed).toBe(1);
  });
});

/** The real helper program, as `bun -e` runs it. */
describe("the helper process", () => {
  let directory = "";
  const host = new WatchHost();

  afterEach(async () => {
    host.stop();
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = "";
  });

  test("establishes a watch on a directory and refuses a missing one", async () => {
    directory = await realpath(await mkdtemp(path.join(tmpdir(), "ork-watch-host-")));
    const live = host.watch(directory, () => undefined, { recursive: false });
    await live.established;
    const missing = host.watch(path.join(directory, "absent"), () => undefined, {
      recursive: false,
    });
    await expect(missing.established).rejects.toMatchObject({ code: "ENOENT" });
    live.close();
  }, 60_000);

  test("is only used on macOS", async () => {
    directory = await realpath(await mkdtemp(path.join(tmpdir(), "ork-watch-host-")));
    const inProcess = watchDirectory(directory, () => undefined, { recursive: false }, "linux");
    expect(inProcess.established).toBeUndefined();
    inProcess.close();
    const hosted = watchDirectory(directory, () => undefined, { recursive: false }, "darwin");
    await hosted.established;
    hosted.close();
  }, 60_000);
});
