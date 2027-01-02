import { writeGoalSummary } from "./goals-live-summary";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { directoryZipEntries, zipArchive } from "../../scripts/zip-archive";
import {
  MAX_ARTIFACT_FILES,
  MAX_ARTIFACT_TREE_BYTES,
  MAX_SANITIZABLE_FILE_BYTES,
  MAX_UNPACKED_TRACE_BYTES,
  sanitizeAgentTestingArtifacts,
} from "./artifact-sanitizer";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((target) =>
      rm(target, {
        recursive: true,
        force: true,
      }),
    ),
  );
});

describe("agent-test artifact sanitizer", () => {
  test("redacts gateway credentials from plain results and Playwright traces", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ork-agent-artifacts-"));
    temporaryDirectories.push(root);
    const secret = "persistent-gateway-token";
    const session = "temporary-browser-session";
    await writeFile(path.join(root, "results.json"), JSON.stringify({ secret }));

    const traceSource = await mkdtemp(path.join(os.tmpdir(), "ork-agent-trace-source-"));
    temporaryDirectories.push(traceSource);
    await writeFile(
      path.join(traceSource, "trace.network"),
      [
        `authorization: Bearer ${secret}`,
        `cookie: orkestrator_gateway_auth=${session}; theme=dark`,
        JSON.stringify({ name: "orkestrator_gateway_auth", value: session }),
        `cookie: __Host-orkestrator_gateway_auth=${session}`,
        JSON.stringify({ name: "__Host-orkestrator_gateway_auth", value: session }),
      ].join("\n"),
    );
    const archive = path.join(root, "trace.zip");
    await writeFile(archive, zipArchive(await directoryZipEntries(traceSource)));

    await sanitizeAgentTestingArtifacts(root, [secret]);

    expect(await readFile(path.join(root, "results.json"), "utf8")).not.toContain(secret);
    const unpacked = await mkdtemp(path.join(os.tmpdir(), "ork-agent-trace-check-"));
    temporaryDirectories.push(unpacked);
    expect(spawnSync("unzip", ["-qq", archive, "-d", unpacked]).status).toBe(0);
    const trace = await readFile(path.join(unpacked, "trace.network"), "utf8");
    expect(trace).not.toContain(secret);
    expect(trace).not.toContain(session);
    expect(trace).toContain("orkestrator_gateway_auth=[REDACTED]");
  }, 20_000);

  test("stages the redacted trace beside the original so the swap cannot cross filesystems", async () => {
    // `rename` fails with EXDEV across mount points, and on Linux the temp
    // directory is routinely a separate tmpfs from the checkout. Staging beside
    // the archive is what keeps the swap on one filesystem.
    const root = await mkdtemp(path.join(os.tmpdir(), "ork-agent-staging-"));
    temporaryDirectories.push(root);
    const traceSource = await mkdtemp(path.join(os.tmpdir(), "ork-agent-staging-source-"));
    temporaryDirectories.push(traceSource);
    await writeFile(
      path.join(traceSource, "trace.network"),
      "cookie: orkestrator_gateway_auth=leaked\n",
    );
    const archive = path.join(root, "trace.zip");
    await writeFile(archive, zipArchive(await directoryZipEntries(traceSource)));

    await sanitizeAgentTestingArtifacts(root, []);

    const unpacked = await mkdtemp(path.join(os.tmpdir(), "ork-agent-staging-check-"));
    temporaryDirectories.push(unpacked);
    expect(spawnSync("unzip", ["-qq", archive, "-d", unpacked]).status).toBe(0);
    expect(await readFile(path.join(unpacked, "trace.network"), "utf8")).toContain(
      "orkestrator_gateway_auth=[REDACTED]",
    );
    // No staging directory survives next to the archive it redacted.
    expect(await readdir(root)).toEqual(["trace.zip"]);
  }, 20_000);

  test("destroys an archive it could not redact rather than leaving the original", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ork-agent-unredactable-"));
    temporaryDirectories.push(root);
    const archive = path.join(root, "trace.zip");
    // Not a zip at all, so unpacking fails and the redacted replacement can
    // never be installed. The file still on disk is the unredacted one.
    await writeFile(archive, "cookie: orkestrator_gateway_auth=leaked\n");

    await expect(sanitizeAgentTestingArtifacts(root, [])).rejects.toThrow(
      "Unable to unpack an agent-test trace for redaction",
    );

    await expect(readFile(archive, "utf8")).rejects.toThrow();
  });

  test("rejects and destroys an artifact that exceeds the sanitizer memory bound", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ork-agent-oversized-"));
    temporaryDirectories.push(root);
    const artifact = path.join(root, "oversized.log");
    await writeFile(artifact, "potential-secret");
    await truncate(artifact, MAX_SANITIZABLE_FILE_BYTES + 1);

    await expect(sanitizeAgentTestingArtifacts(artifact, ["potential-secret"])).rejects.toThrow(
      "sanitization limit",
    );
    await expect(readFile(artifact)).rejects.toThrow();
  });

  test("removes only an oversized artifact and still redacts safe evidence", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ork-agent-partial-bound-"));
    temporaryDirectories.push(root);
    const oversized = path.join(root, "oversized.log");
    const safe = path.join(root, "results.json");
    const secret = "preserve-and-redact-this-secret";
    await writeFile(oversized, "uninspectable");
    await truncate(oversized, MAX_SANITIZABLE_FILE_BYTES + 1);
    await writeFile(safe, JSON.stringify({ secret }));

    await expect(sanitizeAgentTestingArtifacts(root, [secret])).rejects.toThrow(
      "sanitization limit",
    );

    expect(await stat(root)).not.toBeNull();
    expect(await stat(oversized).catch(() => null)).toBeNull();
    const retained = await readFile(safe, "utf8");
    expect(retained).not.toContain(secret);
    expect(retained).toContain("[REDACTED]");
  });
});

test("a long failed-run trace larger than 16 MiB survives redaction", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ork-agent-long-trace-"));
  const source = await mkdtemp(path.join(os.tmpdir(), "ork-agent-long-trace-source-"));
  temporaryDirectories.push(root, source);
  // Store without compression so the archive itself exceeds the old bound.
  const content = "x".repeat(17 * 1024 * 1024) + "\ncookie: orkestrator_gateway_auth=secret\n";
  await writeFile(path.join(source, "trace.network"), content);
  const archive = path.join(root, "trace.zip");
  await writeFile(archive, zipArchive(await directoryZipEntries(source), { store: true }));
  expect((await stat(archive)).size).toBeGreaterThan(16 * 1024 * 1024);
  await sanitizeAgentTestingArtifacts(root, []);
  const unpacked = spawnSync("unzip", ["-p", archive, "trace.network"], {
    maxBuffer: 20 * 1024 * 1024,
  }).stdout.toString();
  expect(unpacked).toContain("orkestrator_gateway_auth=[REDACTED]");
  expect(unpacked).not.toContain("=secret");
}, 20_000);

describe("traces over the in-memory limits", () => {
  const session = "temporary-browser-session";
  const cookie = `orkestrator_gateway_auth=${session}`;
  const click = { type: "before", callId: "call@1", class: "Frame", method: "click" };
  const fulfil = (params: object) => ({
    type: "before",
    callId: "call@2",
    class: "Route",
    method: "fulfill",
    params: { status: 200, ...params },
  });
  const jsonLines = (events: object[]) =>
    Buffer.from(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
  const read = (archive: string, member: string) =>
    spawnSync("unzip", ["-p", archive, member], { encoding: "utf8" }).stdout;
  const makeRoot = async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ork-agent-large-trace-"));
    temporaryDirectories.push(root);
    return root;
  };
  const members = (archive: string) =>
    spawnSync("unzip", ["-Z1", archive], { encoding: "utf8" }).stdout.trim().split("\n").sort();
  const warningsOf = async (run: () => unknown): Promise<string[]> => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await run();
      return warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
  };
  /** Sparse files of `bytes` in all, named to be read before the others. */
  const fillBudget = async (root: string, bytes: number) => {
    for (let index = 0; bytes > 0; index += 1) {
      const size = Math.min(bytes, MAX_SANITIZABLE_FILE_BYTES);
      const file = path.join(root, `filler-${index}.log`);
      await writeFile(file, "");
      await truncate(file, size);
      bytes -= size;
    }
  };

  test("keeps every redacted trace, without the module bodies the suite served", async () => {
    const root = await makeRoot();
    const body = Buffer.alloc(6 * 1024 * 1024, "m").toString("base64");
    const log = jsonLines([
      click,
      ...Array.from({ length: 9 }, () => fulfil({ body, isBase64: true })),
      fulfil({ body: '{"result":false}', isBase64: false, headers: [{ name: "cookie", cookie }] }),
      // Base64 would hide the cookie from the text redaction.
      fulfil({ body: Buffer.from(cookie).toString("base64"), isBase64: true }),
    ]);
    expect(log.byteLength).toBeGreaterThan(MAX_SANITIZABLE_FILE_BYTES);
    const first = path.join(root, "trace.zip");
    const entries = [
      { name: "1-trace.trace", data: log },
      { name: "1-trace.network", data: Buffer.from(`GET /src/main.tsx ${cookie}\n`) },
    ];
    await writeFile(first, zipArchive(entries, { store: true }));
    const archives = [first];
    for (let index = 1; index * log.byteLength <= MAX_ARTIFACT_TREE_BYTES; index += 1) {
      const directory = path.join(root, `case-${index}`);
      await mkdir(directory);
      archives.push(path.join(directory, "trace.zip"));
      await copyFile(first, archives.at(-1)!);
    }

    await sanitizeAgentTestingArtifacts(root, []);

    for (const archive of archives) {
      const events = read(archive, "1-trace.trace");
      const calls = events
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(calls).toHaveLength(12);
      expect(calls[0]).toEqual(click);
      expect(calls[1]).toEqual(
        fulfil({ body: "[left out of the trace: 6291456 bytes]", isBase64: false }),
      );
      expect(calls[10].params.body).toBe('{"result":false}');
      expect(events).not.toContain(session);
      expect(events).not.toContain(Buffer.from(cookie).toString("base64"));
      expect(read(archive, "1-trace.network")).toBe(
        "GET /src/main.tsx orkestrator_gateway_auth=[REDACTED]\n",
      );
    }
    expect(await readdir(path.join(root, "case-1"))).toEqual(["trace.zip"]);
  }, 30_000);

  test("keeps the steps and requests when a trace has too many screenshots", async () => {
    const root = await makeRoot();
    const archive = path.join(root, "trace.zip");
    const frames = Array.from({ length: MAX_ARTIFACT_FILES }, (_, index) => ({
      name: `screencast/${index}.jpeg`,
      data: Buffer.from([0xff, 0xd8]),
    }));
    await writeFile(
      archive,
      zipArchive([
        ...frames,
        { name: "resources/reply.json", data: Buffer.from("{}") },
        { name: "1-trace.trace", data: jsonLines([click]) },
        { name: "1-trace.network", data: Buffer.from(`${cookie}\n`) },
      ]),
    );
    const warnings = await warningsOf(() => sanitizeAgentTestingArtifacts(root, []));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Left screencast/ out");

    expect(members(archive)).toEqual(["1-trace.network", "1-trace.trace", "resources/reply.json"]);
    expect(read(archive, "1-trace.trace")).toBe(jsonLines([click]).toString());
    expect(read(archive, "1-trace.network")).not.toContain(session);
  }, 30_000);

  test("keeps the steps and requests when saved responses and page snapshots are too large", async () => {
    const root = await makeRoot();
    const archive = path.join(root, "trace.zip");
    const snapshot = {
      type: "frame-snapshot",
      snapshot: { html: "x".repeat(MAX_SANITIZABLE_FILE_BYTES / 2) },
    };
    await writeFile(
      archive,
      zipArchive([
        ...Array.from({ length: MAX_ARTIFACT_FILES }, (_, index) => ({
          name: `resources/${index}.json`,
          data: Buffer.from("{}"),
        })),
        { name: "1-trace.trace", data: jsonLines([click, snapshot, snapshot, fulfil({})]) },
        { name: "1-trace.network", data: Buffer.from(`${cookie}\n`) },
      ]),
    );

    const warnings = await warningsOf(() => sanitizeAgentTestingArtifacts(root, []));

    expect(warnings.map((warning) => warning.split(" out of ")[0])).toEqual([
      "Left screencast/",
      "Left resources/",
      "Left page snapshots",
    ]);
    expect(members(archive)).toEqual(["1-trace.network", "1-trace.trace"]);
    expect(read(archive, "1-trace.trace")).toBe(jsonLines([click, fulfil({})]).toString());
    expect(read(archive, "1-trace.network")).not.toContain(session);
  }, 30_000);

  test("destroys a trace whose requests alone are too large", async () => {
    const root = await makeRoot();
    const network = Buffer.alloc(MAX_SANITIZABLE_FILE_BYTES + 1, "x\n");
    network.write(cookie);
    await writeFile(
      path.join(root, "trace.zip"),
      zipArchive([
        { name: "1-trace.trace", data: jsonLines([click]) },
        { name: "1-trace.network", data: network },
      ]),
    );

    const warnings = await warningsOf(() =>
      expect(sanitizeAgentTestingArtifacts(root, [])).rejects.toThrow("sanitization limit"),
    );

    expect(warnings).toHaveLength(3);
    expect(await readdir(root)).toEqual([]);
  }, 30_000);

  test("leaves screenshots out of a later trace that would not fit the run's budget", async () => {
    const root = await makeRoot();
    await fillBudget(root, MAX_ARTIFACT_TREE_BYTES - 1024 * 1024);
    const bytes = zipArchive([
      // Random bytes do not compress, so two of these exceed the last MiB.
      { name: "screencast/1.jpeg", data: randomBytes(600 * 1024) },
      { name: "1-trace.trace", data: jsonLines([click]) },
    ]);
    const archives = ["trace-1.zip", "trace-2.zip"].map((name) => path.join(root, name));
    for (const archive of archives) await writeFile(archive, bytes);

    const warnings = await warningsOf(() => sanitizeAgentTestingArtifacts(root, []));

    expect(warnings).toEqual([
      `Left screencast/ out of a trace that was too large: ${archives[1]}`,
    ]);
    expect(members(archives[0]!)).toEqual(["1-trace.trace", "screencast/1.jpeg"]);
    expect(members(archives[1]!)).toEqual(["1-trace.trace"]);
    for (const archive of archives)
      expect(read(archive, "1-trace.trace")).toBe(jsonLines([click]).toString());
  }, 30_000);

  test("removes a trace unread once the run's budget is spent", async () => {
    const root = await makeRoot();
    await fillBudget(root, MAX_ARTIFACT_TREE_BYTES);
    await writeFile(path.join(root, "over.log"), "x");
    await writeFile(
      path.join(root, "trace.zip"),
      zipArchive([{ name: "1-trace.trace", data: jsonLines([click]) }]),
    );

    const warnings = await warningsOf(() =>
      expect(sanitizeAgentTestingArtifacts(root, [])).rejects.toThrow("safety bound"),
    );

    // Unpacking it would have tried to make it fit, with a warning for each part.
    expect(warnings).toEqual([]);
    const names = await readdir(root);
    expect(names).not.toContain("over.log");
    expect(names).not.toContain("trace.zip");
  }, 30_000);

  test("keeps the steps of a trace with more files than a listing of them could buffer", async () => {
    const root = await makeRoot();
    const archive = path.join(root, "trace.zip");
    const frames = Array.from({ length: 12_000 }, (_, index) => ({
      name: `screencast/${"frame".repeat(20)}-${index}.jpeg`,
      data: Buffer.from([0xff, 0xd8]),
    }));
    // One line for each file would exceed the 1 MiB that spawnSync buffers.
    expect(frames.reduce((total, frame) => total + frame.name.length, 0)).toBeGreaterThan(
      1024 * 1024,
    );
    await writeFile(
      archive,
      zipArchive([...frames, { name: "1-trace.trace", data: jsonLines([click]) }]),
    );

    await warningsOf(() => sanitizeAgentTestingArtifacts(root, []));

    expect(members(archive)).toEqual(["1-trace.trace"]);
  }, 30_000);

  test("leaves out an event cut short, and reads one with other spacing", async () => {
    const root = await makeRoot();
    const archive = path.join(root, "trace.zip");
    const encoded = Buffer.from(cookie).toString("base64");
    const line = JSON.stringify(fulfil({ body: encoded, isBase64: true }));
    const spaced = line.replaceAll('":', '" : ');
    await writeFile(
      archive,
      zipArchive([
        {
          name: "1-trace.trace",
          data: Buffer.from(`${JSON.stringify(click)}\n${spaced}\n${line.slice(0, -2)}`),
        },
      ]),
    );

    const warnings = await warningsOf(() => sanitizeAgentTestingArtifacts(root, []));

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Left 1 unreadable event(s) out");
    expect(read(archive, "1-trace.trace")).toBe(
      jsonLines([
        click,
        fulfil({ body: `[left out of the trace: ${cookie.length} bytes]`, isBase64: false }),
      ]).toString(),
    );
  });

  test("redacts a log with a character cut short and keeps the bytes of a screenshot", async () => {
    const root = await makeRoot();
    const archive = path.join(root, "trace.zip");
    const secret = "gateway-tökén";
    const cut = Buffer.from([0x0a, 0xe2, 0x82]);
    const screenshot = randomBytes(4096);
    await writeFile(
      archive,
      zipArchive([
        { name: "1-trace.network", data: Buffer.concat([Buffer.from(`${cookie} ${secret}`), cut]) },
        { name: "resources/1.png", data: screenshot },
      ]),
    );

    await sanitizeAgentTestingArtifacts(root, [secret]);

    const bytesOf = (member: string) => spawnSync("unzip", ["-p", archive, member]).stdout;
    expect(bytesOf("1-trace.network")).toEqual(
      Buffer.concat([Buffer.from("orkestrator_gateway_auth=[REDACTED] [REDACTED]"), cut]),
    );
    expect(bytesOf("resources/1.png")).toEqual(screenshot);
  });

  // Apple's `unzip` refuses a link, with exit code 2, when its target is absolute
  // or leads out of the folder at the moment the link is made. It restores one
  // that goes through a name still missing then, which a later link can supply.
  // Linux's `unzip` restores them all.
  test.each([
    ["that every unzip restores", () => "later/../../../../outside.txt", true],
    ["that Apple's unzip refuses", (outside: string) => outside, process.platform !== "darwin"],
  ])("does not write through a link in the archive, %s", async (_, targetOf, restored) => {
    const parent = await makeRoot();
    const outside = path.join(parent, "outside.txt");
    // Holds what the cleaning would redact, and differs from the trace's own log,
    // so either one written through a link shows.
    const untouched = jsonLines([{ ...click, callId: "outside", cookie }]);
    await writeFile(outside, untouched);
    // The cleaning handles event logs and other files separately: one link of each.
    const links = ["1-trace.trace.slim", "2-trace.trace"];
    const bytes = zipArchive([
      { name: "1-trace.trace", data: jsonLines([{ ...click, cookie }]) },
      { name: "resources/reply.json", data: Buffer.from("{}") },
      ...links.map((name) => ({ name, data: Buffer.from(targetOf(outside)) })),
      { name: "later", data: Buffer.from("resources") },
    ]);
    // The file mode is 8 bytes before the name in the archive's directory, which
    // follows all the files. This one marks the entry as a symbolic link.
    for (const link of [...links, "later"])
      bytes.writeUInt32LE(0o120777 * 0x10000, bytes.lastIndexOf(link) - 8);
    const root = path.join(parent, "run");
    await mkdir(root);
    const archive = path.join(root, "trace.zip");
    await writeFile(archive, bytes);
    // As deep below `parent` as the cleaning unpacks, so the links lead to the same file.
    const check = path.join(parent, "check", "staging", "trace");
    await mkdir(path.dirname(check), { recursive: true });
    expect(spawnSync("unzip", ["-qq", archive, "-d", check]).status).toBe(restored ? 0 : 2);
    for (const link of links) {
      const reached = await realpath(path.join(check, link)).catch(() => null);
      expect(reached).toBe(restored ? await realpath(outside) : null);
    }

    const failure = await sanitizeAgentTestingArtifacts(root, []).catch((error: Error) => error);

    expect(await readFile(outside)).toEqual(untouched);
    if (restored) {
      expect(failure).toBeUndefined();
      expect(await readdir(root)).toEqual(["trace.zip"]);
      expect(members(archive)).toEqual(["1-trace.trace", "resources/reply.json"]);
      expect(read(archive, "1-trace.trace")).toBe(
        jsonLines([{ ...click, cookie: "orkestrator_gateway_auth=[REDACTED]" }]).toString(),
      );
    } else {
      // What `unzip` could not fully unpack is removed, not kept uncleaned.
      expect(await readdir(root)).toEqual([]);
      expect(failure?.message).toBe("Unable to unpack an agent-test trace for redaction");
    }
  });

  test("destroys a trace when there is no place to unpack it", async () => {
    const root = await makeRoot();
    // The longest file name there is, so the longer one of its staging directory fails.
    const archive = path.join(root, `${"t".repeat(251)}.zip`);
    await writeFile(archive, zipArchive([{ name: "1-trace.network", data: Buffer.from(cookie) }]));

    await expect(sanitizeAgentTestingArtifacts(root, [])).rejects.toThrow("ENAMETOOLONG");

    expect(await readdir(root)).toEqual([]);
  });

  const oversized = (event: object) => {
    const line = jsonLines([event]);
    expect(line.byteLength).toBeGreaterThan(MAX_SANITIZABLE_FILE_BYTES);
    return line;
  };
  // Past the limit by less than one read, so the event's end is in the next one.
  const filler = "x".repeat(MAX_SANITIZABLE_FILE_BYTES);
  test.each([
    ["without an end", () => Buffer.alloc(MAX_SANITIZABLE_FILE_BYTES + 1, "x")],
    ["that serves a module", () => oversized(fulfil({ body: filler, isBase64: true }))],
    ["of another kind", () => oversized({ ...click, filler })],
  ])(
    "destroys a trace with an event too large to redact, %s",
    async (_, makeLog) => {
      const root = await makeRoot();
      await writeFile(
        path.join(root, "trace.zip"),
        zipArchive([{ name: "1-trace.trace", data: makeLog() }]),
      );

      await expect(sanitizeAgentTestingArtifacts(root, [])).rejects.toThrow("too large to redact");

      expect(await readdir(root)).toEqual([]);
    },
    30_000,
  );

  test("destroys a trace that would unpack past the disk limit, without unpacking it", async () => {
    const root = await makeRoot();
    const bytes = zipArchive([{ name: "1-trace.trace", data: Buffer.from(cookie) }]);
    // The uncompressed size in the archive's directory, which `unzip` reads first.
    const directory = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bytes.writeUInt32LE(MAX_UNPACKED_TRACE_BYTES + 1, directory + 24);
    await writeFile(path.join(root, "trace.zip"), bytes);

    await expect(sanitizeAgentTestingArtifacts(root, [])).rejects.toThrow("unpacks to more than");

    expect(await readdir(root)).toEqual([]);
  });
});

test("later live-goal workers retain earlier statuses and error detail", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ork-goal-summary-"));
  temporaryDirectories.push(root);
  const file = path.join(root, "summary.json");
  const identity = { platform: "grok", environmentKind: "local" };
  writeGoalSummary(file, {
    ...identity,
    scenarios: { blocked: { status: "blocked", detail: "needs a key" } },
  });
  // A replacement worker has a fresh module-level record.
  writeGoalSummary(file, { ...identity, scenarios: { compact: { status: "complete" } } });
  expect(JSON.parse(await readFile(file, "utf8")).scenarios).toEqual({
    blocked: { status: "blocked", detail: "needs a key" },
    compact: { status: "complete" },
  });
  writeGoalSummary(file, {
    platform: "codex",
    environmentKind: "local",
    scenarios: { plan: { status: "limited" } },
  });
  expect(Object.keys(JSON.parse(await readFile(file, "utf8")).scenarios)).toEqual(["plan"]);
});
