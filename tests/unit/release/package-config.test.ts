import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { parseSync, Visitor } from "oxc-parser";
import { SHIPPED_FUSE_STATES } from "../../../scripts/packaged-security";

async function readJson<T>(relativePath: string): Promise<T> {
  return JSON.parse(await fs.readFile(path.join(process.cwd(), relativePath), "utf8")) as T;
}

async function readResource(relativePath: string): Promise<Buffer> {
  return fs.readFile(path.join(process.cwd(), "apps/desktop/electron/resources", relativePath));
}

function expectPngSignature(bytes: Buffer): void {
  expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

function expectLocalBackendAfterPermissionGate(source: string): void {
  const { program, errors } = parseSync("main.ts", source, { preserveParens: false });
  if (errors.length) throw new Error(errors[0]!.message);
  const startup = program.body.find(
    (node) => node.type === "FunctionDeclaration" && node.id?.name === "startApplication",
  );
  if (startup?.type !== "FunctionDeclaration" || !startup.body) {
    throw new Error("Expected a startApplication function body");
  }
  const body = startup.body;
  const settled = body.body.find((node) => {
    if (node.type !== "ExpressionStatement" || node.expression.type !== "AwaitExpression") {
      return false;
    }
    const argument = node.expression.argument;
    const member = argument.type === "ChainExpression" ? argument.expression : argument;
    return (
      member.type === "MemberExpression" &&
      member.object.type === "Identifier" &&
      member.object.name === "permissionGate" &&
      !member.computed &&
      member.property.type === "Identifier" &&
      member.property.name === "settled"
    );
  });
  if (!settled) throw new Error("Expected startApplication to await the permission gate");

  const permissionGateStarts: number[] = [];
  const backendStarts: number[] = [];
  new Visitor({
    CallExpression(node) {
      if (node.start < body.start || node.end > body.end || node.callee.type !== "Identifier") {
        return;
      }
      if (node.callee.name === "startMacOsPermissionGate") permissionGateStarts.push(node.start);
      if (node.callee.name === "startLocal") backendStarts.push(node.start);
    },
  }).visit(program);
  expect(permissionGateStarts.some((start) => start < settled.start)).toBe(true);
  expect(backendStarts.length).toBeGreaterThan(0);
  for (const start of backendStarts) {
    expect(start, "startLocal() must follow the permission gate await").toBeGreaterThanOrEqual(
      settled.end,
    );
  }
}

/**
 * Security report L3: a shipped app refuses `ELECTRON_RUN_AS_NODE`,
 * `--inspect` and `NODE_OPTIONS`, and loads only an integrity-checked
 * `app.asar`.
 */
const SHIPPED_FUSES = {
  runAsNode: false,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
};

describe("Electron packaging configuration", () => {
  test("keeps package entry points and package files aligned with the Electron build output", async () => {
    const packageJson = await readJson<{
      main: string;
      scripts?: Record<string, string>;
      devDependencies: Record<string, string>;
      build: {
        directories: { buildResources: string; output: string };
        electronFuses: Record<string, boolean>;
        files: string[];
        extraResources: Array<{ from: string; to: string; filter?: string[] }>;
        mac: {
          icon: string;
          minimumSystemVersion: string;
          identity: string | null;
          hardenedRuntime: boolean;
          notarize: boolean;
          extendInfo?: Record<string, string>;
          target: string[];
        };
        win?: { icon: string };
        linux: { category: string; executableName: string; icon: string };
      };
    }>("package.json");
    const miseConfig = Bun.TOML.parse(await fs.readFile("mise.toml", "utf8")) as {
      tasks: Record<string, { run?: string | string[] }>;
    };
    const tasks = miseConfig.tasks;
    const taskCommands = (name: string) => {
      const run = tasks[name]?.run;
      return Array.isArray(run) ? run.join("\n") : (run ?? "");
    };
    const electronTsconfig = await readJson<{
      compilerOptions: { outDir: string; rootDir: string };
      include: string[];
    }>("apps/desktop/tsconfig.electron.json");
    const desktopBundleScript = await fs.readFile(
      path.join(process.cwd(), "apps/desktop/scripts/electron-bundle.ts"),
      "utf8",
    );
    const bootstrapPreload = await fs.readFile(
      path.join(process.cwd(), "apps/desktop/electron/toolchain-bootstrap-preload.ts"),
      "utf8",
    );
    const desktopMain = await fs.readFile(
      path.join(process.cwd(), "apps/desktop/electron/main.ts"),
      "utf8",
    );
    // The window and connection bookkeeping main.ts wires.
    const desktopWindows = await fs.readFile(
      path.join(process.cwd(), "apps/desktop/electron/desktop-window-contexts.ts"),
      "utf8",
    );

    expect(packageJson.main).toBe("apps/desktop/dist/electron/main.js");
    // Only the Turbo root task that caches the root typecheck (mise-tasks.test.ts).
    expect(Object.keys(packageJson.scripts ?? {})).toEqual(["typecheck:root"]);
    expect(taskCommands("build")).toContain("turbo");
    expect(tasks.package).toBeUndefined();
    expect(taskCommands("package:mac")).toContain("bun install --frozen-lockfile");
    expect(taskCommands("package:mac")).toContain("mise run download:bun");
    expect(taskCommands("package:mac")).toContain("mise run build:all");
    expect(taskCommands("package:mac")).toContain("bunx electron-builder --mac --dir");
    expect(taskCommands("package:mac")).toContain("bun scripts/install-packaged-app-mac.ts");
    // The packaged Electron spec runs the unpacked build without installing it.
    expect(taskCommands("package:linux")).toContain("mise run package:linux:unpacked");
    expect(taskCommands("package:linux")).toContain("bun scripts/install-packaged-app-linux.ts");
    expect(taskCommands("package:linux:unpacked")).toContain("bun install --frozen-lockfile");
    expect(taskCommands("package:linux:unpacked")).toContain("mise run download:bun");
    expect(taskCommands("package:linux:unpacked")).toContain("mise run build:all");
    expect(taskCommands("package:linux:unpacked")).toContain("bunx electron-builder --linux --dir");
    expect(taskCommands("package:linux:unpacked")).not.toContain("install-packaged-app");
    expect(taskCommands("package:linux:unpacked")).not.toContain("packaged-test");
    // The packaged spec's own build: inspect fuse on, separate output, never installed.
    expect(taskCommands("package:linux:unpacked:test")).toContain("mise run build:all");
    expect(taskCommands("package:linux:unpacked:test")).toContain(
      "bunx electron-builder --linux --dir --config electron-builder.packaged-test.config.ts --publish never",
    );
    expect(taskCommands("package:linux:unpacked:test")).not.toContain("install-packaged-app");
    // L3 qualification: the shipping (not packaged-test) --dir build of this
    // host, unsigned, fuses read from the binary, then the hostile-launch spec.
    const securityTask = taskCommands("test:package:security");
    expect(securityTask).toContain("mise run build:all");
    expect(securityTask).toContain("--dir --publish never");
    expect(securityTask).toContain("bun scripts/verify-packaged-security.ts");
    expect(securityTask).toContain("packaged-security-electron.spec.ts");
    const securityBuild = securityTask
      .split("\n")
      .find((command) => command.startsWith("bunx electron-builder"));
    // package.json's own build: shipped fuses, ad-hoc mac identity, no notarization.
    expect(securityBuild).not.toContain("--config");
    for (const forbidden of [
      "install-packaged-app",
      "notarize",
      "release.config",
      "publish always",
    ]) {
      expect(securityTask).not.toContain(forbidden);
    }
    expect(securityTask.indexOf("electron-builder")).toBeLessThan(
      securityTask.indexOf("verify-packaged-security"),
    );
    expect(packageJson.build.electronFuses).toEqual(
      Object.fromEntries(
        Object.entries(SHIPPED_FUSE_STATES).map(([name, state]) => [name, state === "enabled"]),
      ),
    );
    expect(taskCommands("package:release")).toContain("electron-builder.release.config.ts");
    expect(taskCommands("package:release")).toContain("bunx electron-builder --mac");
    expect(taskCommands("package:release")).toContain(
      "electron-builder.release.config.ts --publish never",
    );
    expect(taskCommands("setup")).not.toContain("download:binaries");
    expect(taskCommands("build:all")).not.toContain("download:binaries");
    expect(taskCommands("docker:build")).not.toContain("--no-cache");
    expect(packageJson.devDependencies.electron).toBeDefined();
    expect(packageJson.build.directories).toMatchObject({
      buildResources: "apps/desktop/electron/resources",
      output: "release",
    });
    expect(packageJson.build.electronFuses).toEqual(SHIPPED_FUSES);
    expect(packageJson.build.mac.icon).toBe("icon.icns");
    // Electron 44 requires macOS 13 (Ventura); LSMinimumSystemVersion makes
    // macOS refuse to open the app on Monterey instead of letting it crash.
    expect(packageJson.build.mac.minimumSystemVersion).toBe("13.0");
    expect(packageJson.build.mac.identity).toBe("-");
    expect(packageJson.build.mac.hardenedRuntime).toBe(false);
    expect(packageJson.build.mac.notarize).toBe(false);
    expect(packageJson.build.mac.target).toEqual(["dmg"]);
    expect(packageJson.build.mac.extendInfo).toEqual({
      NSAppleMusicUsageDescription:
        "Orkestrator checks Music and media-library access at startup so agent searches are not interrupted later.",
      NSDesktopFolderUsageDescription:
        "Orkestrator searches project directories on your behalf so agents can work with files on the Desktop.",
      NSDocumentsFolderUsageDescription:
        "Orkestrator searches project directories on your behalf so agents can work with files in Documents.",
      NSDownloadsFolderUsageDescription:
        "Orkestrator searches project directories on your behalf so agents can work with files in Downloads.",
      NSPhotoLibraryUsageDescription:
        "Orkestrator checks Pictures, Movies, and Photos-library access at startup so agent searches are not interrupted later.",
    });
    expect(packageJson.build.win).toBeUndefined();
    expect(packageJson.build.linux.category).toBe("Development");
    expect(packageJson.build.linux.executableName).toBe("orkestrator-v2");
    expect(packageJson.build.linux.icon).toBe("icons");
    expect(packageJson.build.files).toEqual(
      expect.arrayContaining(["apps/desktop/dist/**", "package.json"]),
    );
    expect(packageJson.build.extraResources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from: "apps/web/dist", to: "web" }),
        expect.objectContaining({ from: "apps/backend/dist", to: "backend" }),
        expect.objectContaining({
          from: "apps/backend/dist/node_modules",
          to: "backend/node_modules",
        }),
        expect.objectContaining({ from: "bridges/claude-bridge", to: "claude-bridge" }),
        expect.objectContaining({ from: "bridges/codex-bridge", to: "codex-bridge" }),
        expect.objectContaining({ from: "bridges/acp-bridge", to: "acp-bridge" }),
        expect.objectContaining({ from: "bridges/cursor-bridge", to: "cursor-bridge" }),
        expect.objectContaining({ from: "binaries", to: "bin", filter: ["bun"] }),
        // The About panel's icon on Linux and Windows (`about-panel.ts`).
        { from: "apps/desktop/electron/resources/icon.png", to: "icon.png" },
      ]),
    );
    expect(electronTsconfig.compilerOptions.outDir).toBe("dist");
    expect(electronTsconfig.compilerOptions.rootDir).toBe(".");
    expect(electronTsconfig.include).toEqual(["electron/**/*.ts"]);
    expect(desktopBundleScript).toContain('"electron/toolchain-bootstrap-preload.ts"');
    expect(bootstrapPreload).toContain('ipcRenderer.on("orkestrator:toolchain-progress"');
    expect(bootstrapPreload).toContain('window.addEventListener("DOMContentLoaded"');
    expect(desktopMain).toContain("userDataDirectoryName(isDev)");
    // Security report L4: development mode and its dev-server URL come only
    // from desktopDevMode, which a packaged app never satisfies.
    expect(desktopMain).toContain("const devMode = desktopDevMode(app);");
    expect(desktopMain).not.toContain("process.env.ELECTRON_DEV");
    expect(desktopMain).not.toContain("process.env.VITE_DEV_SERVER_URL");
    expect(desktopMain).toContain("app.setDesktopName(LINUX_DESKTOP_ENTRY_FILENAME)");
    expect(desktopMain).toContain("app.setAboutPanelOptions(");
    expect(desktopMain).toContain("createToolchainProgressController");
    expect(desktopMain).toContain("onUnexpectedClose: () => app.quit()");
    expect(desktopMain).toContain("await toolchainProgress.close()");
    expect(desktopMain).toContain('alwaysQuit: runtimeFlavor === "agent-test"');
    expect(desktopMain).toContain("new DesktopWindowContexts<DesktopWindowContext>(");
    expect(desktopWindows).toContain("private readonly contexts = new Map<number, T>()");
    expect(desktopMain.indexOf("desktopWindows.register({")).toBeGreaterThan(-1);
    expect(desktopMain.indexOf("desktopWindows.register({")).toBeLessThan(
      desktopMain.indexOf("windowAllClosedQuit.markMainWindowCreated();"),
    );
    expect(desktopMain).toContain("initializeBrowserPreviews");
    expect(desktopMain).toContain("browserPreviewManager: browserPreviewRuntime.manager");
    expect(desktopMain).toContain("getBrowserPreviews: (event)");
    // Closing a window destroys its previews and the preview transport it owns.
    expect(desktopWindows).toContain("closing?.browserPreviewManager.destroyAll()");
    expect(desktopWindows).toContain("closing?.previewTransport.disposeAll()");
    // A connection switch rebuilds the window's previews for the new
    // connection, after use, connect, forget and a command handover alike. (A
    // window never moves to another node; a realm builds its own previews when
    // it opens.) Previews open only on registered services, so the shared
    // per-window partition that legacy URL tabs used is no longer created.
    expect(desktopWindows).toContain("rebindWindowPreviews(context, connections.getConnectionId");
    // Connect, forget and a command handover in main.ts; use in the bookkeeping.
    expect(desktopMain.match(/followWindowConnection\((?:context|current)\);/g)).toHaveLength(3);
    expect(desktopWindows).toContain("this.followConnection(context);");
    expect(desktopMain).toContain("const previews = createWindowBrowserPreviews(");
    expect(desktopMain.indexOf("registerIpc();")).toBeLessThan(
      desktopMain.indexOf("windowRequestGate.markReady()"),
    );
    expect(desktopMain.indexOf("windowRequestGate.markReady()")).toBeLessThan(
      desktopMain.indexOf("await createWindow();"),
    );
    expect(desktopMain).toContain("registerBrowserPreviewWindowActivation");
    expect(desktopMain.indexOf("registerBrowserPreviewWindowActivation({")).toBeGreaterThan(
      desktopMain.indexOf("if (isPrimaryInstance)"),
    );
    expect(desktopMain.indexOf("registerBrowserPreviewWindowActivation({")).toBeLessThan(
      desktopMain.indexOf(".then(startApplication)"),
    );
    expect(desktopMain).toContain("quitReopen.deferReopenWhileQuitting() || !startupComplete");
    expect(desktopMain).toContain("relaunch: () => quitReopen.scheduleRelaunch()");
    expect(desktopMain).toContain("const macOsPermissions = createMacOsPermissionSource(");
    expect(desktopMain).toContain("probe: macOsPermissions.probeForLaunch");
    expect(desktopMain).toContain("shouldProbeMacOsPermissionsBeforeBackend");
    expect(desktopMain).toContain("createMacOsPermissionSplashWindow");
    expect(desktopMain).toContain("peekPersistedActiveConnectionId");
    expect(desktopMain).toContain("runtimeFlavor");
    expectLocalBackendAfterPermissionGate(desktopMain);
    // Ordering of the Local start relative to the startup window and its readiness
    // wait, for the current startup shape (`const localStart = … startLocal()`,
    // which refuses first when another backend owns the data directory).
    const permissionGateSettled = desktopMain.indexOf("await permissionGate?.settled");
    expect(permissionGateSettled).toBeGreaterThan(-1);
    const localStart = desktopMain.indexOf("const localStart = ");
    expect(desktopMain.slice(localStart, desktopMain.indexOf(";", localStart))).toContain(
      "startLocal()",
    );
    const startupWindow = desktopMain.indexOf("const startupWindow = trackStartupWindow(");
    const localReady = desktopMain.indexOf("const client = await localStart");
    expect(localStart).toBeGreaterThan(permissionGateSettled);
    expect(startupWindow).toBeGreaterThan(localStart);
    expect(localReady).toBeGreaterThan(startupWindow);
  });

  test("ignores a comment about starting Local before the permission gate settles", () => {
    expectLocalBackendAfterPermissionGate(`
      async function startApplication() {
        const permissionGate = startMacOsPermissionGate({});
        // Wait for the gate before calling startLocal().
        await permissionGate?.settled;
        const localStart = startLocal();
      }
    `);
  });

  test("rejects starting Local after a commented await but before the actual wait", () => {
    expect(() =>
      expectLocalBackendAfterPermissionGate(`
        async function startApplication() {
          const permissionGate = startMacOsPermissionGate({});
          // await permissionGate?.settled;
          const localStart = startLocal();
          await permissionGate?.settled;
        }
      `),
    ).toThrow("startLocal() must follow the permission gate await");
  });

  test("opts signing and notarization back in only for release packages", async () => {
    const { createReleaseConfig, hasNotarizationCredentials } =
      await import("../../../electron-builder.release.config");
    const notarizationEnvironment = {
      APPLE_API_KEY: "/private/key.p8",
      APPLE_API_KEY_ID: "key-id",
      APPLE_API_ISSUER: "issuer-id",
    };
    const releaseConfig = createReleaseConfig(notarizationEnvironment);

    expect(hasNotarizationCredentials({})).toBe(false);
    expect(hasNotarizationCredentials(notarizationEnvironment)).toBe(true);
    expect(() => createReleaseConfig({})).toThrow(
      "package:release requires Apple notarization credentials",
    );
    expect(releaseConfig.forceCodeSigning).toBe(true);
    expect(releaseConfig.electronFuses).toEqual(SHIPPED_FUSES);
    expect(releaseConfig.mac?.identity).toBeUndefined();
    expect(releaseConfig.mac?.hardenedRuntime).toBe(true);
    expect(releaseConfig.mac?.notarize).toBe(true);
    expect(releaseConfig.mac?.target).toEqual(["dmg", "zip"]);
    expect(releaseConfig.mac?.minimumSystemVersion).toBe("13.0");
    expect(releaseConfig.publish).toEqual([
      expect.objectContaining({
        provider: "github",
        owner: "orkestrator-ai",
        repo: "orkestrator-v2",
        releaseType: "draft",
      }),
    ]);
    expect(releaseConfig.mac?.extendInfo).toEqual({
      NSAppleMusicUsageDescription:
        "Orkestrator checks Music and media-library access at startup so agent searches are not interrupted later.",
      NSDesktopFolderUsageDescription:
        "Orkestrator searches project directories on your behalf so agents can work with files on the Desktop.",
      NSDocumentsFolderUsageDescription:
        "Orkestrator searches project directories on your behalf so agents can work with files in Documents.",
      NSDownloadsFolderUsageDescription:
        "Orkestrator searches project directories on your behalf so agents can work with files in Downloads.",
      NSPhotoLibraryUsageDescription:
        "Orkestrator checks Pictures, Movies, and Photos-library access at startup so agent searches are not interrupted later.",
    });
  });

  test("Linux releases ship the same fuses", async () => {
    const { createLinuxReleaseConfig } =
      await import("../../../electron-builder.release.linux.config");
    expect(createLinuxReleaseConfig("2.23.0").electronFuses).toEqual(SHIPPED_FUSES);
  });

  test("only the packaged spec's own build turns the inspect fuse back on", async () => {
    const { createPackagedTestConfig, PACKAGED_TEST_OUTPUT_DIRECTORY } =
      await import("../../../electron-builder.packaged-test.config");
    const config = createPackagedTestConfig();
    expect(config.electronFuses).toEqual({
      ...SHIPPED_FUSES,
      enableNodeCliInspectArguments: true,
    });
    expect(config.directories?.output).toBe(PACKAGED_TEST_OUTPUT_DIRECTORY);
    expect(PACKAGED_TEST_OUTPUT_DIRECTORY).toBe("release/packaged-test");
    expect(config.publish).toBeUndefined();
    expect(config.mac?.identity).toBe("-");
  });

  test("every package keeps only Chromium's English locales (network-bytes 1011)", async () => {
    // A packaged-test Linux build on 2026-12-12 kept en-GB.pak and en-US.pak
    // of the 55 locale files (8,007,881 B down to 189,808 B) and still started.
    const { createPackagedTestConfig } =
      await import("../../../electron-builder.packaged-test.config");
    const { createLinuxReleaseConfig } =
      await import("../../../electron-builder.release.linux.config");
    expect(createPackagedTestConfig().electronLanguages).toEqual(["en"]);
    expect(createLinuxReleaseConfig("2.23.0").electronLanguages).toEqual(["en"]);
    const { createReleaseConfig } = await import("../../../electron-builder.release.config");
    expect(createReleaseConfig({ APPLE_KEYCHAIN_PROFILE: "profile" }).electronLanguages).toEqual([
      "en",
    ]);
  });

  test("each release writes its own update channel's feed", async () => {
    const { releasePublish } = await import("../../../electron-builder.release.config");
    const { createLinuxReleaseConfig } =
      await import("../../../electron-builder.release.linux.config");
    const channelOf = (publish: unknown) => (publish as Array<{ channel?: string }>)[0]?.channel;
    expect(channelOf(releasePublish("2.23.0"))).toBe("latest");
    expect(channelOf(releasePublish("2.23.0-beta"))).toBe("beta");
    expect(channelOf(releasePublish("2.24.0-alpha.2"))).toBe("alpha");
    expect(channelOf(createLinuxReleaseConfig("2.23.0-beta").publish)).toBe("beta");
    expect(() => releasePublish("2.23.0-rc.1")).toThrow("no update channel ships");
  });

  test("configures complete Linux release targets, package metadata, draft publication, and distinct artifact names", async () => {
    const { createLinuxReleaseConfig } =
      await import("../../../electron-builder.release.linux.config");
    const config = createLinuxReleaseConfig();
    expect(config.linux?.target).toEqual(["AppImage", "pacman"]);
    expect(config.linux?.maintainer).toBe("Orkestrator AI contributors");
    expect(config.extraMetadata?.homepage).toBe("https://github.com/orkestrator-ai/orkestrator-v2");
    expect(config.linux?.executableName).toBe("orkestrator-v2");
    expect(config.linux?.icon).toBe("icons");
    expect(config.toolsets?.appimage).toBe("1.0.3");
    expect(config.publish).toEqual([
      expect.objectContaining({
        provider: "github",
        owner: "orkestrator-ai",
        repo: "orkestrator-v2",
        releaseType: "draft",
      }),
    ]);
    expect(config.artifactName).toBe("orkestrator-v2-${os}-${arch}.${ext}");
    // Each architecture and target must own a different path in the release.
    const names = ["arm64", "x64"].flatMap((arch) =>
      ["AppImage", "pacman"].map((ext) =>
        config
          .artifactName!.replace("${os}", "linux")
          .replace("${arch}", arch)
          .replace("${ext}", ext),
      ),
    );
    expect(new Set(names).size).toBe(4);
  });

  test("uses the Bun-based container image before running the simplified workspace setup", async () => {
    const workspaceConfig = await readJson<{
      setupContainer: string[];
      setupLocal: string[];
      run: string[];
    }>("orkestrator-ai.json");
    const dockerfile = await fs.readFile(path.join(process.cwd(), "docker/Dockerfile"), "utf8");

    expect(workspaceConfig.setupContainer).toEqual(["bun install"]);
    expect(workspaceConfig.setupLocal).toEqual(["mise run setup"]);
    expect(workspaceConfig.run).toEqual(["mise run dev"]);
    expect(dockerfile).toMatch(/^FROM oven\/bun:/m);
  });

  test("keeps valid macOS and Linux icon resources available to electron-builder", async () => {
    const macIcon = await readResource("icon.icns");
    const sourcePng = await readResource("icon.png");
    const linuxIcon = await readResource("icons/512x512.png");

    expect(macIcon.subarray(0, 4).toString("ascii")).toBe("icns");
    expectPngSignature(sourcePng);
    expectPngSignature(linuxIcon);
    expect(sourcePng.equals(linuxIcon)).toBe(true);
  });
});
