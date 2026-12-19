import { afterEach, beforeEach, describe, expect, test, spyOn } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { graphTemplateDigest } from "@orkestrator/protocol/graphs/compile";
import { GRAPH_LIBRARY_BOUNDS } from "@orkestrator/protocol/graphs/library";
import { GraphProjectTemplates } from "./project-templates.js";
import * as watchHost from "../watch-host.js";
import { GraphTemplateError } from "./template-errors.js";
import {
  FakeGraphProjectWatch,
  sampleGraphTemplate,
  waitForGraphCondition,
} from "./template-test-support.js";

let root: string;
let checkout: string;
let graphs: string;
let watch: FakeGraphProjectWatch;
let changes: string[];
let reader: GraphProjectTemplates;
let checkouts: Record<string, string | null>;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ork-graph-project-"));
  checkout = path.join(root, "checkout");
  graphs = path.join(checkout, ".orkestrator", "graphs");
  await mkdir(checkout, { recursive: true });
  watch = new FakeGraphProjectWatch();
  changes = [];
  checkouts = { p1: checkout, bare: null };
  reader = new GraphProjectTemplates({
    checkoutOf: async (projectId) => {
      if (!(projectId in checkouts)) throw new GraphTemplateError("not-found", "no project");
      return checkouts[projectId] ?? null;
    },
    onChange: (projectId) => changes.push(projectId),
    startWatch: watch.start,
    settleMs: 0,
  });
});

afterEach(async () => {
  reader.close();
  await rm(root, { recursive: true, force: true });
});

async function write(name: string, value: unknown): Promise<void> {
  await mkdir(graphs, { recursive: true });
  await writeFile(
    path.join(graphs, name),
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

describe("reading .orkestrator/graphs", () => {
  test("a missing directory or checkout lists nothing", async () => {
    expect((await reader.scan("p1")).source).toMatchObject({
      status: "ok",
      files: 0,
      problems: [],
    });
    expect((await reader.scan("bare")).source.status).toBe("no-checkout");
    await expect(reader.scan("gone")).rejects.toThrow(GraphTemplateError);
  });

  test("reads valid templates with digests and reports every refused file", async () => {
    const template = sampleGraphTemplate("from-repo");
    await write("review.graph.json", template);
    await write("broken.graph.json", "{ not json");
    await write("dupe.graph.json", '{"format":"orkestrator.graph","format":"x"}');
    await write("big.graph.json", "x".repeat(GRAPH_LIBRARY_BOUNDS.maxProjectFileBytes + 1));
    await write(".hidden.graph.json", template);
    await write("notes.json", template);
    await mkdir(path.join(graphs, "dir.graph.json"));
    await writeFile(path.join(root, "outside.json"), JSON.stringify(template));
    await symlink(path.join(root, "outside.json"), path.join(graphs, "link.graph.json"));

    const scan = await reader.scan("p1");
    expect(scan.files.map((file) => file.path)).toEqual([".orkestrator/graphs/review.graph.json"]);
    expect(scan.files[0]?.digest).toBe(graphTemplateDigest(template));
    expect(scan.source.problems.map((problem) => [problem.path, problem.code])).toEqual([
      [".orkestrator/graphs/.hidden.graph.json", "invalid-name"],
      [".orkestrator/graphs/big.graph.json", "too-large"],
      [".orkestrator/graphs/broken.graph.json", "invalid-template"],
      [".orkestrator/graphs/dir.graph.json", "not-a-file"],
      [".orkestrator/graphs/dupe.graph.json", "invalid-template"],
      [".orkestrator/graphs/link.graph.json", "not-a-file"],
    ]);
    // Duplicate keys are refused by the strict reader, with the guard's code.
    const dupe = scan.source.problems.find((problem) => problem.path.endsWith("dupe.graph.json"));
    expect(dupe?.errors?.[0]?.code).toBe("invalid_json");
    // Problems never echo file contents.
    expect(JSON.stringify(scan.source)).not.toContain("not json");
  });

  test("bounds the number of files read", async () => {
    await mkdir(graphs, { recursive: true });
    for (let index = 0; index <= GRAPH_LIBRARY_BOUNDS.maxProjectFiles; index += 1) {
      await writeFile(path.join(graphs, `t${String(index).padStart(3, "0")}.graph.json`), "{}");
    }
    const scan = await reader.scan("p1");
    expect(scan.source.truncated).toBe(true);
    expect(scan.source.files).toBe(GRAPH_LIBRARY_BOUNDS.maxProjectFiles);
    expect(scan.source.problems[0]?.code).toBe("too-many-files");
  });

  test("refuses a template directory that leads outside the checkout", async () => {
    const elsewhere = path.join(root, "elsewhere");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(path.join(elsewhere, "x.graph.json"), JSON.stringify(sampleGraphTemplate()));
    await mkdir(path.join(checkout, ".orkestrator"), { recursive: true });
    await symlink(elsewhere, graphs);
    const scan = await reader.scan("p1");
    expect(scan.source.status).toBe("unavailable");
    expect(scan.files).toEqual([]);
  });

  test("reuses a scan while nothing changed and re-reads after a change", async () => {
    await write("a.graph.json", sampleGraphTemplate("a"));
    const first = await reader.scan("p1");
    expect(await reader.scan("p1")).toBe(first);
    await write("a.graph.json", { ...sampleGraphTemplate("a"), name: "Changed name" });
    const second = await reader.scan("p1");
    expect(second).not.toBe(first);
    expect(second.files[0]?.template.name).toBe("Changed name");
  });
});

describe("watching", () => {
  test.each([false, true])(
    "reconciles startup-gap edits (directory initially missing: %s)",
    async (missing) => {
      reader.close();
      if (!missing) await write("a.graph.json", sampleGraphTemplate("a"));
      let ready!: () => void;
      const established = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const targets: string[] = [];
      reader = new GraphProjectTemplates({
        checkoutOf: async () => checkout,
        onChange: (id) => changes.push(id),
        settleMs: 0,
        startWatch: (target) => {
          targets.push(target);
          return { established, close() {} };
        },
      });
      await reader.scan("p1");
      await waitForGraphCondition(() => targets.length === 1);
      await write("a.graph.json", { ...sampleGraphTemplate("a"), name: "Startup edit" });
      expect(changes).toEqual([]);
      ready();
      await waitForGraphCondition(() => changes.length === 1);
      expect((await reader.scan("p1")).files[0]?.template.name).toBe("Startup edit");
      await waitForGraphCondition(() => targets.at(-1) === graphs);
      expect(changes).toEqual(["p1"]);
    },
  );

  test("a watch lost while the checkout is moving is rebound at the new root", async () => {
    const { rename } = await import("node:fs/promises");
    await reader.scan("p1");
    await waitForGraphCondition(() => reader.watchedProjects().length === 1);
    // A rescan between the folder's rename and its publication cannot read it.
    const moved = path.join(root, "moved");
    await rename(checkout, moved);
    expect((await reader.scan("p1")).source.status).toBe("unavailable");
    expect(reader.watchedProjects()).toEqual([]);
    expect(reader.wantsWatch("p1")).toBe(true);
    // Publication (or rollback) rebinds it wherever the checkout now is.
    checkouts.p1 = moved;
    await reader.rebind("p1");
    await waitForGraphCondition(() => reader.watchedProjects().length === 1);
    graphs = path.join(moved, ".orkestrator", "graphs");
    await write("a.graph.json", sampleGraphTemplate("a"));
    expect(watch.open()[0]?.startsWith(moved)).toBe(true);
    watch.fire();
    await waitForGraphCondition(() => changes.includes("p1"));
    // An explicit forget (a removed project) drops the interest too.
    reader.forget("p1");
    expect(reader.wantsWatch("p1")).toBe(false);
  });

  test("readiness from a retired watch cannot rescan or rearm it", async () => {
    reader.close();
    let ready!: () => void;
    const established = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let reads = 0;
    reader = new GraphProjectTemplates({
      checkoutOf: async () => {
        reads++;
        return checkout;
      },
      onChange: (id) => changes.push(id),
      startWatch: () => ({ established, close() {} }),
      settleMs: 0,
    });
    await reader.scan("p1");
    await waitForGraphCondition(() => reader.watchedProjects().length === 1);
    reader.forget("p1");
    await write("a.graph.json", sampleGraphTemplate("a"));
    ready();
    // The watch's own readiness handler was registered before this await, so
    // it has run once `established` settles here. Any settle timer it armed
    // (settleMs 0) fires before this zero-delay one, and a rescan's first act
    // is a checkout read, so `reads` is the evidence that none started.
    await established;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads).toBe(1);
    expect(changes).toEqual([]);
    expect(reader.watchedProjects()).toEqual([]);
  });

  test("a rescan still in flight when the reader closes announces nothing", async () => {
    reader.close();
    const gate = Promise.withResolvers<void>();
    let reads = 0;
    reader = new GraphProjectTemplates({
      checkoutOf: async () => {
        reads++;
        if (reads === 2) await gate.promise;
        return checkout;
      },
      onChange: (id) => changes.push(id),
      startWatch: watch.start,
      settleMs: 0,
    });
    // Capture the rescan's own promise, so the test awaits its completion
    // instead of sleeping and hoping the late announcement had time to arrive.
    const rescans: Array<Promise<void>> = [];
    const rescan = reader["rescan"].bind(reader);
    reader["rescan"] = (...args) => {
      const settled = rescan(...args);
      rescans.push(settled);
      return settled;
    };
    await reader.scan("p1");
    await waitForGraphCondition(() => watch.open().length === 1);
    await write("a.graph.json", sampleGraphTemplate("a"));
    watch.fire();
    await waitForGraphCondition(() => reads === 2);
    reader.close();
    gate.resolve();
    await Promise.all(rescans);
    expect(rescans).toHaveLength(1);
    expect(changes).toEqual([]);
  });

  test("closing before readiness settles without retiring a replacement graph watch", async () => {
    reader.close();
    const registrations: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
    reader = new GraphProjectTemplates({
      checkoutOf: async () => checkout,
      onChange: (id) => changes.push(id),
      settleMs: 0,
      startWatch: () => {
        const ready = Promise.withResolvers<void>();
        registrations.push(ready);
        return { established: ready.promise, close: () => ready.reject(new Error("closed")) };
      },
    });
    await reader.scan("p1");
    await waitForGraphCondition(() => registrations.length === 1);
    reader.forget("p1");
    await reader.scan("p1");
    await waitForGraphCondition(() => registrations.length === 2);
    expect(reader.watchedProjects()).toEqual(["p1"]);
    await write("a.graph.json", sampleGraphTemplate("a"));
    registrations[1]!.resolve();
    await waitForGraphCondition(() => changes.length === 1);
    expect((await reader.scan("p1")).files[0]?.template.id).toBe("a");
    reader.close();
    await Promise.resolve();
    expect(reader.watchedProjects()).toEqual([]);
  });

  test("watches the template directory without recursion and re-reads on an event", async () => {
    await write("a.graph.json", sampleGraphTemplate("a"));
    await reader.scan("p1");
    await waitForGraphCondition(() => watch.open().length === 1);
    expect(watch.open()).toEqual([graphs]);

    await write("a.graph.json", { ...sampleGraphTemplate("a"), name: "Edited" });
    watch.fire();
    await waitForGraphCondition(() => changes.length === 1);
    expect(changes).toEqual(["p1"]);
    expect((await reader.scan("p1")).files[0]?.template.name).toBe("Edited");

    // An event that changes nothing the library shows is not announced.
    watch.fire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(changes).toEqual(["p1"]);
  });

  test("watches the nearest existing parent until the directory exists", async () => {
    await reader.scan("p1");
    await waitForGraphCondition(() => watch.open().length === 1);
    expect(watch.open()).toEqual([checkout]);
    await write("new.graph.json", sampleGraphTemplate("new"));
    watch.fire();
    await waitForGraphCondition(() => changes.length === 1);
    // The rescan moved the watch down to the template directory.
    await waitForGraphCondition(() => watch.open()[0] === graphs);
    expect(watch.open()).toEqual([graphs]);
    expect(watch.closed).toBe(1);
  });

  test("an asynchronously refused watch is dropped and the next scan retries", async () => {
    reader.close();
    let fail: ((error: Error) => void) | undefined;
    let starts = 0;
    let closes = 0;
    const start = spyOn(watchHost, "watchDirectory").mockImplementation(() => {
      starts += 1;
      const handle = {
        on: (_event: "error", listener: (error: Error) => void) => {
          fail = listener;
          return handle;
        },
        close: () => {
          closes += 1;
        },
      };
      return handle;
    });
    reader = new GraphProjectTemplates({ checkoutOf: async () => checkout });
    try {
      await reader.scan("p1");
      await waitForGraphCondition(() => starts === 1);
      expect(reader.watchedProjects()).toEqual(["p1"]);
      fail!(Object.assign(new Error("refused"), { code: "ENOENT" }));
      expect(reader.watchedProjects()).toEqual([]);
      expect(closes).toBe(1);
      await write("new.graph.json", sampleGraphTemplate("new"));
      expect((await reader.scan("p1")).files).toHaveLength(1);
      await waitForGraphCondition(() => starts === 2);
    } finally {
      start.mockRestore();
    }
  });

  test("the default watch reloads when its handle reports lost events", async () => {
    reader.close();
    let lose: (() => void) | undefined;
    const start = spyOn(watchHost, "watchDirectory").mockImplementation(() => {
      const handle = {
        on: () => handle,
        close: () => undefined,
        onEventsLost: (listener: () => void) => {
          lose = listener;
        },
      };
      return handle;
    });
    reader = new GraphProjectTemplates({
      checkoutOf: async () => checkout,
      onChange: (id) => changes.push(id),
      settleMs: 0,
    });
    try {
      await write("a.graph.json", sampleGraphTemplate("a"));
      await reader.scan("p1");
      await waitForGraphCondition(() => lose !== undefined);
      // The edit's own event was lost in a stream rebuild; only the flag arrives.
      await write("a.graph.json", { ...sampleGraphTemplate("a"), name: "Lost edit" });
      lose!();
      await waitForGraphCondition(() => changes.length === 1);
      expect(changes).toEqual(["p1"]);
      expect((await reader.scan("p1")).files[0]?.template.name).toBe("Lost edit");
    } finally {
      start.mockRestore();
    }
  });

  test("stops watching on close and evicts the least recently scanned project", async () => {
    const small = new GraphProjectTemplates({
      checkoutOf: async (projectId) => (projectId === "bare" ? null : checkout),
      startWatch: watch.start,
      maxWatchedProjects: 1,
    });
    await small.scan("one");
    await waitForGraphCondition(() => small.watchedProjects().length === 1);
    await small.scan("two");
    await waitForGraphCondition(() => small.watchedProjects()[0] === "two");
    expect(small.watchedProjects()).toEqual(["two"]);
    small.close();
    expect(small.watchedProjects()).toEqual([]);
    expect(watch.open()).toEqual([]);
  });
});
