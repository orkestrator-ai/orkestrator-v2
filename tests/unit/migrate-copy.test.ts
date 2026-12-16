import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  linkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCopyOutput } from "../../apps/backend/src/core/containers/replacement.js";
import { read, SHELL_FIXTURE_TEST_TIMEOUT_MS, withCallerPath } from "./firewall-test-support";
import { gnuToolPath, missingGnuTools, titleWithSkip } from "./gnu-shell-tools";

/**
 * The verified copy helper (`docker/orkestrator-migrate.sh`), run with the
 * host's GNU tar as an ordinary user. Ownership is whatever the test user
 * extracts, so what is checked here is that the manifest compares it, not
 * that root restores it.
 */
// The image runs it with a root-only PATH; this copy keeps gnuToolPath's tools.
const SCRIPT_DIR = mkdtempSync(join(tmpdir(), "ork-migrate-script-"));
const SCRIPT = join(SCRIPT_DIR, "orkestrator-migrate.sh");
writeFileSync(SCRIPT, withCallerPath(read("docker/orkestrator-migrate.sh")));
afterAll(() => rmSync(SCRIPT_DIR, { recursive: true, force: true }));
const SHELL_ENV = { ...process.env, PATH: gnuToolPath };
const NO_GNU_TAR = missingGnuTools("tar");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(): { root: string; src: string } {
  const root = mkdtempSync(join(tmpdir(), "ork-migrate-"));
  dirs.push(root);
  const src = join(root, "src", "ws");
  mkdirSync(join(src, "sub", "empty"), { recursive: true });
  writeFileSync(join(src, "a.txt"), "hello\n");
  linkSync(join(src, "a.txt"), join(src, "sub", "hard.txt"));
  symlinkSync("a.txt", join(src, "link"));
  writeFileSync(join(src, "sub", "b.bin"), Buffer.from([0, 1, 2, 255]));
  return { root, src };
}

function archiveOf(root: string): Buffer {
  return execFileSync("tar", ["-C", join(root, "src"), "-cf", "-", "ws"], { env: SHELL_ENV });
}

function runCopy(input: Buffer, destination: string, strip: number, ...wildcards: string[]) {
  const run = spawnSync("bash", [SCRIPT, "copy-stream", destination, String(strip), ...wildcards], {
    input,
    env: SHELL_ENV,
  });
  return run.stdout.toString();
}

function copyStream(input: Buffer, destination: string, strip: number, ...wildcards: string[]) {
  return parseCopyOutput(runCopy(input, destination, strip, ...wildcards));
}

describe.skipIf(NO_GNU_TAR !== undefined)(titleWithSkip("verified copy helper", NO_GNU_TAR), () => {
  test("copies files, hard links, symlinks and empty directories and verifies them", () => {
    const { root } = workspace();
    const archive = archiveOf(root);
    const destination = join(root, "dst");
    const result = copyStream(archive, destination, 1);
    expect(result).toMatchObject({ ok: true, files: 3 });
    // The hard link is a link again, not a second copy.
    expect(statSync(join(destination, "sub", "hard.txt")).ino).toBe(
      statSync(join(destination, "a.txt")).ino,
    );
    expect(statSync(join(destination, "sub", "empty")).isDirectory()).toBe(true);
  });

  test("a destination that differs from the stream is a mismatch, not a copy", () => {
    const { root } = workspace();
    const archive = archiveOf(root);
    const extraFile = join(root, "extra-file");
    mkdirSync(extraFile);
    writeFileSync(join(extraFile, "stale.txt"), "left over");
    expect(copyStream(archive, extraFile, 1)).toEqual({ ok: false, reason: "mismatch:files" });
    const extraDir = join(root, "extra-dir");
    mkdirSync(join(extraDir, "stale-dir"), { recursive: true });
    expect(runCopy(archive, extraDir, 1)).toContain("status=mismatch kind=dirs");
  });

  test("a selective copy does not count the parent directories it creates", () => {
    const { root } = workspace();
    const archive = archiveOf(root);
    expect(copyStream(archive, join(root, "selected"), 1, "ws/sub/b.bin")).toMatchObject({
      ok: true,
      files: 1,
    });
  });

  test("a selective copy that matches nothing is a complete, empty copy", () => {
    // A legacy ~/.codex always exists (the entrypoint creates it) but holds no
    // databases until Codex runs; this read as a symlinked root and refused
    // the whole migration.
    const { root, src } = workspace();
    mkdirSync(join(src, ".codex"));
    writeFileSync(join(src, ".codex", "config.toml"), "model = 'x'\n");
    const archive = execFileSync("tar", ["-C", src, "-cf", "-", ".codex"], { env: SHELL_ENV });
    const output = runCopy(
      archive,
      join(root, "no-databases"),
      1,
      ".codex/*.sqlite",
      ".codex/*.sqlite-wal",
      ".codex/*.sqlite-shm",
    );
    expect(output).not.toContain("root-symlink");
    expect(parseCopyOutput(output)).toMatchObject({ ok: true, files: 0, bytes: 0 });
  });

  test.each(["listing", "root"])(
    "a missing %s completion times out as extract-failed",
    (missing) => {
      const { root } = workspace();
      const work = join(root, "copy-work");
      const waitLog = join(root, "waits");
      const decisionLog = join(root, "markers-at-timeout");
      const surviving = missing === "listing" ? "root" : "listing";
      mkdirSync(work);
      // Discard this consumer's completion marker while letting every archive
      // consumer finish normally. The other markers must be present so each
      // side of the timeout guard is exercised independently.
      symlinkSync("/dev/null", join(work, `${missing}.status`));
      const run = spawnSync(
        "bash",
        [
          "-c",
          [
            'mktemp() { printf "%s\\n" "$COPY_TEST_WORK"; }',
            // Hold back the surviving consumer so it is still running when the
            // pipeline returns: its marker then has to be awaited, not assumed.
            // Process substitutions inherit this function.
            "tar() {",
            '  case "$1" in',
            '    -tv) [[ "$COPY_TEST_SURVIVING" == listing ]] && command sleep 0.3 ;;',
            '    -tvR) [[ "$COPY_TEST_SURVIVING" == root ]] && command sleep 0.3 ;;',
            "  esac",
            '  command tar "$@"',
            "}",
            // The consumers are process substitutions of the pipeline's tee, so
            // they are not this shell's children and `wait` cannot join them.
            // Before the first simulated poll, wait (bounded) until extraction
            // and the surviving consumer have written their complete markers.
            "await_markers() {",
            "  local i",
            "  for (( i = 0; i < 2000; i++ )); do",
            '    [[ -s "$COPY_TEST_WORK/extract.status" && -s "$COPY_TEST_WORK/$COPY_TEST_SURVIVING.status" ]] &&',
            '      [[ "$(< "$COPY_TEST_WORK/$COPY_TEST_SURVIVING.status")" == done ]] && return 0',
            "    command sleep 0.01",
            "  done",
            "  exit 98",
            "}",
            // Record which markers exist at the last poll, just before the
            // helper's timeout decision. Markers are only ever added.
            "record_markers() {",
            "  local marker",
            "  for marker in listing root; do",
            '    [[ -s "$COPY_TEST_WORK/$marker.status" ]] && printf "%s\\n" "$marker"',
            '  done > "$COPY_TEST_DECISION_LOG"',
            "}",
            // Keep the log open across all 600 simulated sleeps.
            // Fail on an extra poll even if the helper never leaves its loop.
            'exec 3>"$COPY_TEST_WAIT_LOG"',
            "polls=0",
            'sleep() { (( polls == 0 )) && await_markers; (( ++polls <= 600 )) || exit 99; (( polls == 600 )) && record_markers; printf "%s\\n" "$1" >&3; }',
            'source "$1" "${@:2}"',
            "status=$?",
            // Preserve the markers for assertions; afterEach owns cleanup.
            "trap - EXIT",
            'exit "$status"',
          ].join("\n"),
          "copy-timeout-test",
          SCRIPT,
          "copy-stream",
          join(root, "selected"),
          "1",
          // Pick a regular member: a.txt may be archived as a hard link to
          // sub/hard.txt, which a selective extraction would omit.
          "ws/sub/b.bin",
        ],
        {
          input: archiveOf(root),
          env: {
            ...SHELL_ENV,
            COPY_TEST_WORK: work,
            COPY_TEST_WAIT_LOG: waitLog,
            COPY_TEST_DECISION_LOG: decisionLog,
            COPY_TEST_SURVIVING: surviving,
          },
          // Real tar consumers and all 600 polls took up to 8 s under
          // contention (10009). Bound the shell separately from the poll count.
          timeout: SHELL_FIXTURE_TEST_TIMEOUT_MS,
        },
      );
      expect(run.error).toBeUndefined();
      expect(run.status).toBe(3);
      expect(run.stdout.toString().trim()).toBe("ORKESTRATOR_COPY status=extract-failed");
      expect(parseCopyOutput(run.stdout.toString())).toEqual({
        ok: false,
        reason: "extract-failed",
      });
      expect(readFileSync(waitLog, "utf8").trim().split("\n")).toEqual(Array(600).fill("0.1"));
      // At the timeout decision only the discarded marker was absent.
      expect(readFileSync(decisionLog, "utf8")).toBe(`${surviving}\n`);
      expect(statSync(join(work, `${missing}.status`)).size).toBe(0);
      expect(readFileSync(join(work, `${surviving}.status`), "utf8")).toBe("done\n");
      expect(
        readFileSync(join(work, "extract.status"), "utf8"),
        readFileSync(join(work, "extract.err"), "utf8"),
      ).toBe("0\n");
    },
  );

  test("a symlinked root is refused for whole-tree and selective copies", () => {
    const { root } = workspace();
    const linked = join(root, "linked");
    mkdirSync(join(root, "real"));
    writeFileSync(join(root, "real", "state_5.sqlite"), "db");
    mkdirSync(linked);
    symlinkSync("../real", join(linked, ".codex"));
    const archive = execFileSync("tar", ["-C", linked, "-cf", "-", ".codex"], { env: SHELL_ENV });
    expect(runCopy(archive, join(root, "whole"), 1)).toContain("status=root-symlink");
    expect(runCopy(archive, join(root, "selected-link"), 1, ".codex/*.sqlite")).toContain(
      "status=root-symlink",
    );
  });

  test("device nodes are refused", () => {
    const { root } = workspace();
    // A character device member, written without needing mknod.
    const craft = spawnSync("python3", [
      "-c",
      [
        "import sys, tarfile, io",
        "buf = io.BytesIO()",
        "with tarfile.open(fileobj=buf, mode='w') as t:",
        "    d = tarfile.TarInfo('ws'); d.type = tarfile.DIRTYPE; d.mode = 0o755; t.addfile(d)",
        "    c = tarfile.TarInfo('ws/null'); c.type = tarfile.CHRTYPE; c.devmajor = 1; c.devminor = 3; t.addfile(c)",
        "sys.stdout.buffer.write(buf.getvalue())",
      ].join("\n"),
    ]);
    if (craft.status !== 0) throw new Error("python3 is needed to craft the archive");
    const output = runCopy(craft.stdout, join(root, "dev"), 1);
    expect(output).toContain("status=unsupported kind=device");
    expect(parseCopyOutput(output)).toEqual({
      ok: false,
      reason: "unsupported:device",
    });
  });

  test("the manifest compares numeric ownership", () => {
    const script = require("node:fs").readFileSync(SCRIPT, "utf8") as string;
    expect(script).toContain('"$TAR_UID" "$TAR_GID"');
    expect(script).toContain("%U:%G");
    expect(script).toContain("--numeric-owner");
  });

  /** Byte offset of each member's header, read from GNU tar's block numbers. */
  function memberOffsets(archive: Buffer): number[] {
    const listing = execFileSync("tar", ["-tR", "-f", "-"], {
      input: archive,
      env: { ...SHELL_ENV, LC_ALL: "C" },
    }).toString();
    return [...listing.matchAll(/^block (\d+): (?!\*\*)/gm)].map((match) => Number(match[1]) * 512);
  }

  // Where the cut falls depends on member order, which depends on the file
  // system; a cut right after a complete member passed GNU tar's own checks and
  // reported a partial copy as complete on CI. Both positions are checked.
  test("a truncated archive fails extraction instead of reporting a partial copy", () => {
    const { root } = workspace();
    const archive = archiveOf(root);
    const offsets = memberOffsets(archive);
    expect(offsets.length).toBeGreaterThan(2);
    const midMember = offsets[2]! + 100;
    const afterMember = offsets[2]!;
    for (const [name, end] of [
      ["mid-member", midMember],
      ["after-member", afterMember],
      ["after-member-partial-block", afterMember + 341],
    ] as const) {
      const result = copyStream(archive.subarray(0, end), join(root, `truncated-${name}`), 1);
      expect({ name, ok: result.ok }).toEqual({ name, ok: false });
    }
  });

  test("a stream without its end-of-archive block is refused even when tar accepts it", () => {
    const { root } = workspace();
    const archive = archiveOf(root);
    const last = memberOffsets(archive).at(-1)!;
    // Everything up to the last member's header: tar extracts it with exit 0.
    const accepted = spawnSync("tar", ["-t", "-f", "-"], {
      input: archive.subarray(0, last),
      env: SHELL_ENV,
    });
    expect(accepted.status).toBe(0);
    expect(copyStream(archive.subarray(0, last), join(root, "cut"), 1).ok).toBe(false);
    // The whole stream, its zero blocks included, still copies.
    expect(copyStream(archive, join(root, "whole"), 1).ok).toBe(true);
  });

  test("a volume copy archives the extended attributes extraction keeps", () => {
    // Extraction keeps `user.*` attributes and file capabilities; a producer
    // without `--xattrs` never put them in the archive, so a volume rebuild
    // dropped file capabilities (seen live on Engine 29). Hosts whose tar has
    // no xattr support only warn, so the copy itself is checked everywhere.
    const script = readFileSync(SCRIPT, "utf8");
    const includes = [
      "--xattrs",
      "--xattrs-include=user.*",
      "--xattrs-include=security.capability",
    ];
    const extractor = script.slice(script.indexOf("tar_filter_args() {"));
    const producer = script.slice(script.indexOf("    copy-volume)"));
    for (const flag of includes) {
      expect(extractor.slice(0, extractor.indexOf("\n}"))).toContain(`"${flag}"`);
      expect(producer.slice(0, producer.indexOf(";;"))).toContain(
        flag.replace("user.*", "'user.*'"),
      );
    }

    const { root, src } = workspace();
    mkdirSync(join(src, ".orkestrator"), { recursive: true });
    writeFileSync(join(src, ".orkestrator", "storage-marker.json"), "{}\n");
    const destination = join(root, "volume-copy");
    const run = spawnSync("bash", [SCRIPT, "copy-volume", src, destination], { env: SHELL_ENV });
    expect(parseCopyOutput(run.stdout.toString())).toMatchObject({ ok: true, files: 3 });
    // The source volume's marker is never copied over the candidate's own.
    expect(() => statSync(join(destination, ".orkestrator", "storage-marker.json"))).toThrow();
    expect(statSync(join(destination, "sub", "hard.txt")).ino).toBe(
      statSync(join(destination, "a.txt")).ino,
    );
  });

  test("a hard link whose target is outside the archive is not a verified copy", () => {
    const { root } = workspace();
    const craft = spawnSync("python3", [
      "-c",
      [
        "import sys, tarfile, io",
        "buf = io.BytesIO()",
        "with tarfile.open(fileobj=buf, mode='w') as t:",
        "    d = tarfile.TarInfo('ws'); d.type = tarfile.DIRTYPE; d.mode = 0o755; t.addfile(d)",
        "    h = tarfile.TarInfo('ws/escape'); h.type = tarfile.LNKTYPE; h.linkname = '../../etc/passwd'; t.addfile(h)",
        "sys.stdout.buffer.write(buf.getvalue())",
      ].join("\n"),
    ]);
    if (craft.status !== 0) throw new Error("python3 is needed to craft the archive");
    const destination = join(root, "escape");
    const result = copyStream(craft.stdout, destination, 1);
    expect(result.ok).toBe(false);
    expect(() => statSync(join(root, "etc"))).toThrow();
  });
});
