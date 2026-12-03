import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { CancellationToken } from "builder-util-runtime";
import electronUpdater from "electron-updater";
import { GenericDifferentialDownloader } from "electron-updater/out/differentialDownloader/GenericDifferentialDownloader.js";
import { configureLogger, parseLogRecordLine } from "@orkestrator/protocol/logger";
import { installEssentialLog } from "@orkestrator/protocol/node/essential-log";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import { createAutoUpdateController, type UpdaterLike } from "../electron/auto-update";
import { createUpdaterLibraryLogger } from "../electron/updater-log";

let capture: LogCapture;

beforeEach(() => {
  capture = captureLogs();
});

afterEach(() => capture.restore());

class FixtureAppImageUpdater extends electronUpdater.AppImageUpdater {
  constructor(private readonly checkError?: Error) {
    super(null, { version: "1.0.0", isPackaged: true } as never);
  }

  override isUpdaterActive(): boolean {
    return true;
  }

  protected override async getUpdateInfoAndProvider(): Promise<never> {
    throw this.checkError ?? new Error("No feed configured in this test");
  }
}

function connectController(updater: UpdaterLike) {
  const showMessageBox = mock(async () => ({ response: 1, checkboxChecked: false }));
  const controller = createAutoUpdateController({
    updater,
    productName: "Orkestrator",
    currentVersion: "1.0.0",
    getWindow: () => null,
    showMessageBox,
  });
  return { controller, showMessageBox };
}

async function withEssentialLog(run: () => Promise<void> | void) {
  // captureLogs receives ordinary output in memory, with no normal file writer.
  const root = await mkdtemp(path.join(os.tmpdir(), "updater-essential-"));
  const log = installEssentialLog({ dataDir: root, owner: "desktop" });
  try {
    await run();
    await log.flush();
    const text = await readFile(path.join(log.directory, "essential.jsonl"), "utf8");
    return text.split("\n").flatMap((line) => {
      const record = parseLogRecordLine(line);
      return record?.area === "updater" ? [record] : [];
    });
  } finally {
    await log.stop();
    await rm(root, { recursive: true, force: true });
  }
}

describe("electron-updater logging", () => {
  test("keeps the library's info and warn levels under the updater area", () => {
    const logger = createUpdaterLibraryLogger();
    logger.info("Checking for update");
    logger.warn("slow");
    expect(capture.outputs.map(({ method, line }) => [method, line])).toEqual([
      ["info", '[updater] library.message message="Checking for update"'],
      ["warn", "[updater] library.message message=slow"],
    ]);
  });

  test("a recoverable differential fallback is written as a warning", () => {
    createUpdaterLibraryLogger().error(
      "Cannot download differentially, fallback to full download: block map unavailable",
    );
    expect(capture.outputs.map(({ method }) => method)).toEqual(["warn"]);
  });

  test.each([
    ["offline", new Error("net::ERR_INTERNET_DISCONNECTED")],
    ["DNS failure", Object.assign(new Error("getaddrinfo failed"), { code: "ENOTFOUND" })],
    ["HTTP outage", Object.assign(new Error("Service unavailable"), { statusCode: 503 })],
  ] as const)(
    "keeps a transient failed check out of the essential log (%s)",
    async (_kind, error) => {
      const updater = new FixtureAppImageUpdater(error);
      updater.logger = createUpdaterLibraryLogger(updater);
      const { controller, showMessageBox } = connectController(updater);

      expect(await withEssentialLog(() => controller.checkSilently())).toEqual([]);
      expect(showMessageBox).not.toHaveBeenCalled();
      expect(
        capture
          .records()
          .filter(({ area, level }) => area === "updater" && level !== "info")
          .map(({ event, level }) => [event, level]),
      ).toEqual([
        ["library.message", "warn"],
        ["update.failed", "warn"],
        ["check.failed", "warn"],
      ]);
    },
  );

  test("keeps a signature failure on the AppImageUpdater error path in the essential log", async () => {
    const updater = new FixtureAppImageUpdater();
    updater.logger = createUpdaterLibraryLogger(updater);
    connectController(updater);

    const entries = await withEssentialLog(() => {
      updater.emit("error", new Error("Signature verification failed"));
    });
    expect(entries.map(({ event, level }) => [event, level])).toEqual([["update.failed", "error"]]);
    expect(capture.records()).toContainEqual(
      expect.objectContaining({ area: "updater", event: "library.message", level: "warn" }),
    );
  });

  test("persists one failure when native staging invalidates a downloaded update", async () => {
    const nativeUpdater = new EventEmitter();
    // Only Electron's native emitter is substituted. MacUpdater's forwarding
    // listener and the controller both run as they do in the app.
    const requireFromUpdater = createRequire(require.resolve("electron-updater"));
    const realElectron = requireFromUpdater("electron");
    const electronModule = requireFromUpdater.cache[requireFromUpdater.resolve("electron")]!;
    let updater: InstanceType<typeof electronUpdater.MacUpdater>;
    try {
      electronModule.exports = { autoUpdater: nativeUpdater };
      updater = new electronUpdater.MacUpdater(undefined, { version: "1.0.0" } as never);
    } finally {
      electronModule.exports = realElectron;
    }
    updater.logger = createUpdaterLibraryLogger(updater);
    const { controller } = connectController(updater);
    const entries = await withEssentialLog(async () => {
      updater.emit("update-downloaded", { version: "2.0.0" } as never);
      nativeUpdater.emit("error", new Error("Native staging failed"));
      expect(await controller.installStaged("2.0.0")).toBe(false);
    });
    expect(entries.map(({ event, level }) => [event, level])).toEqual([["update.failed", "error"]]);
  });

  test("persists a rejected descriptor close after a successful differential download", async () => {
    const downloader = new GenericDifferentialDownloader({ size: 0, sha512: "" }, null as never, {
      oldFile: "old.AppImage",
      newFile: "new.AppImage",
      newUrl: new URL("https://example.test/new.AppImage"),
      logger: createUpdaterLibraryLogger(),
      requestHeaders: null,
      cancellationToken: new CancellationToken(),
    });
    // Substitute the successful transfer, leaving the library's cleanup and
    // deferred fd-close rejection intact. This fd is outside the OS fd limit.
    Object.assign(downloader, {
      async doDownloadFile(_tasks: unknown, opened: Array<{ descriptor: number; path: string }>) {
        opened.push({ descriptor: 0x7fff_ffff, path: "private-fixture-path" });
      },
    });
    const map = {
      version: "2" as const,
      files: [{ name: "file", offset: 0, checksums: [], sizes: [] }],
    };
    const entries = await withEssentialLog(async () => {
      await downloader.download(map, map);
    });
    expect(entries.map(({ event, level }) => [event, level])).toEqual([
      ["library.file-close-failed", "error"],
    ]);
    expect(JSON.stringify(entries)).not.toContain("private-fixture-path");
  });

  test("retains library stderr that happens to begin with Error", () => {
    createUpdaterLibraryLogger().error("Error: installer stderr");
    expect(capture.records()).toContainEqual(
      expect.objectContaining({ area: "updater", event: "library.message", level: "error" }),
    );
  });

  test("by default the differential download plan is neither built nor written", () => {
    const logger = createUpdaterLibraryLogger();
    // How DifferentialDownloader reaches its plan: it checks for the method first.
    const buildPlan = mock(() => JSON.stringify([{ start: 0, end: 1, kind: "COPY" }], null, 2));
    if (logger.debug != null) logger.debug(buildPlan());
    expect(buildPlan).not.toHaveBeenCalled();
    expect(capture.lines).toEqual([]);
  });

  test("with debug on, a pretty-printed plan is one bounded line", () => {
    configureLogger({ areaLevels: { updater: "debug" } });
    const logger = createUpdaterLibraryLogger();
    const plan = Array.from({ length: 2600 }, (_, start) => ({
      start,
      end: start + 1,
      kind: "COPY",
    }));
    logger.debug?.(JSON.stringify(plan, null, 2));
    expect(capture.lines).toHaveLength(1);
    expect(capture.lines[0]).not.toContain("\n");
    // The 2 KiB field bound applies before the newlines are escaped.
    expect(capture.lines[0]!.length).toBeLessThan(3000);
    expect(capture.outputs[0]?.method).toBe("debug");
  });

  test("a level change applies without recreating the logger", () => {
    const logger = createUpdaterLibraryLogger();
    expect(logger.debug).toBeUndefined();
    configureLogger({ level: "debug" });
    expect(logger.debug).toBeFunction();
  });

  test("strips signed URL parameters and takes errors through the safe formatter", () => {
    const logger = createUpdaterLibraryLogger();
    logger.info("Downloading https://x.test/a.zip?signature=abcdef123456&sig=abcdef123456");
    expect(capture.lines[0]).not.toContain("abcdef123456");
    logger.warn(Object.assign(new Error("native failure"), { stderr: "private" }));
    expect(capture.lines[1]).not.toContain("private");
    expect(capture.lines[1]).toContain("error.outputOmitted=true");
  });

  test("a value that is neither text nor an error is not copied", () => {
    createUpdaterLibraryLogger().info({ secret: "private" });
    expect(capture.lines).toEqual(['[updater] library.message message="[non-text]"']);
  });
});
