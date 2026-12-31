import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  availableSimulatorNames,
  builtApplicationPath,
  compareRuntimeDescending,
  firstLaunchProblem,
  parseSimulatorArguments,
  runtimeVersion,
  selectFirstAvailableSimulator,
  selectSimulatorDevice,
  type SimulatorDevice,
  type SimulatorList,
} from "../../scripts/run-ios-simulator";

const root = path.resolve(import.meta.dir, "../..");
const read = (relativePath: string) => readFileSync(path.join(root, relativePath), "utf8");

function device(
  name: string,
  udid: string,
  state = "Shutdown",
  isAvailable = true,
): SimulatorDevice {
  return {
    dataPath: "/tmp/data",
    dataPathSize: 0,
    deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone",
    isAvailable,
    logPath: "/tmp/log",
    logPathSize: 0,
    name,
    state,
    udid,
  };
}

function pngDimensions(relativePath: string): [number, number] {
  const data = readFileSync(path.join(root, relativePath));
  expect(data.subarray(1, 4).toString()).toBe("PNG");
  return [data.readUInt32BE(16), data.readUInt32BE(20)];
}

describe("iOS simulator orchestration", () => {
  test("parses device, default, separator, help, and missing-value arguments", () => {
    expect(parseSimulatorArguments([], "Default Phone")).toEqual({
      deviceName: "Default Phone",
      help: false,
    });
    expect(parseSimulatorArguments(["--", "--device", "iPhone 18"])).toEqual({
      deviceName: "iPhone 18",
      help: false,
    });
    expect(parseSimulatorArguments(["--help"])).toEqual({
      deviceName: "iPhone 17 Pro",
      help: true,
    });
    expect(() => parseSimulatorArguments(["--device"])).toThrow("Expected a simulator name");
  });

  test("orders runtimes numerically and selects the newest available exact-name device", () => {
    expect(runtimeVersion("com.apple.CoreSimulator.SimRuntime.iOS-26-1")).toEqual([26, 1]);
    expect(runtimeVersion("unknown")).toEqual([0]);
    expect(
      [
        "com.apple.CoreSimulator.SimRuntime.iOS-18-5",
        "com.apple.CoreSimulator.SimRuntime.iOS-26-1",
        "com.apple.CoreSimulator.SimRuntime.iOS-26-0",
      ].sort(compareRuntimeDescending),
    ).toEqual([
      "com.apple.CoreSimulator.SimRuntime.iOS-26-1",
      "com.apple.CoreSimulator.SimRuntime.iOS-26-0",
      "com.apple.CoreSimulator.SimRuntime.iOS-18-5",
    ]);

    const list: SimulatorList = {
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-18-5": [device("iPhone Pro", "old")],
        "com.apple.CoreSimulator.SimRuntime.iOS-26-1": [device("iPhone Pro", "new")],
        "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
          device("iPhone Pro", "unavailable", "Shutdown", false),
        ],
      },
    };
    expect(selectSimulatorDevice(list, "iPhone Pro")?.udid).toBe("new");
    expect(selectSimulatorDevice(list, "Missing")).toBeUndefined();
    expect(selectFirstAvailableSimulator(list)?.udid).toBe("new");
    expect(selectFirstAvailableSimulator(list, "iPad")).toBeUndefined();
  });

  test("lists unique available names and resolves the built application path", () => {
    const list: SimulatorList = {
      devices: {
        one: [device("Zulu", "1"), device("Alpha", "2")],
        two: [device("Zulu", "3"), device("Hidden", "4", "Shutdown", false)],
      },
    };
    expect(availableSimulatorNames(list)).toEqual(["Alpha", "Zulu"]);
    expect(builtApplicationPath("/tmp/derived")).toBe(
      "/tmp/derived/Build/Products/Debug-iphonesimulator/OrkestratorMobile.app",
    );
  });

  test("names an unfinished Xcode setup and lets a finished one through", () => {
    expect(firstLaunchProblem(() => ({ status: 0, stderr: "" }))).toBeUndefined();

    const unfinished = firstLaunchProblem(() => ({ status: 69, stderr: "needs components\n" }));
    expect(unfinished).toContain("first-launch setup is not complete");
    expect(unfinished).toContain("exited with status 69");
    expect(unfinished).toContain("sudo xcodebuild -runFirstLaunch");
    expect(unfinished).toContain("needs components");

    expect(
      firstLaunchProblem(() => ({ status: null, stderr: "", error: new Error("no xcodebuild") })),
    ).toBe("Could not run xcodebuild: no xcodebuild");
  });

  // `simctl` never returns while that setup is unfinished, so both commands have
  // to stop before their first call to it.
  test.each(["scripts/test-ios.ts", "scripts/run-ios-simulator.ts"])(
    "%s stops before simctl while Xcode's setup is unfinished",
    (script) => {
      const directory = mkdtempSync(path.join(tmpdir(), "ork-ios-setup-"));
      try {
        const bin = path.join(directory, "bin");
        const simctlCalled = path.join(directory, "simctl-called");
        mkdirSync(bin);
        writeFileSync(path.join(bin, "xcodebuild"), "#!/bin/sh\nexit 69\n", { mode: 0o755 });
        writeFileSync(path.join(bin, "xcrun"), '#!/bin/sh\n: > "$SIMCTL_CALLED"\nexit 1\n', {
          mode: 0o755,
        });
        const result = spawnSync(process.execPath, [path.join(root, script)], {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            DEVELOPER_DIR: directory,
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
            SIMCTL_CALLED: simctlCalled,
          },
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          process.platform === "darwin" ? "first-launch setup is not complete" : "requires macOS",
        );
        expect(existsSync(simctlCalled)).toBe(false);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  test("uses argument-array process spawning and fails closed on malformed simulator JSON", () => {
    const source = read("scripts/run-ios-simulator.ts");
    expect(source).toContain("spawnSync(command, args");
    expect(source).toContain('fail("xcrun returned malformed simulator JSON.")');
    expect(source).toContain('"CODE_SIGNING_ALLOWED=NO"');
    expect(source).toContain("if (import.meta.main) main()");

    const testSource = read("scripts/test-ios.ts");
    // Whitespace-insensitive: the assertion is about argument-array spawning,
    // not about how the formatter chose to wrap the call.
    expect(testSource).toMatch(/spawnSync\(\s*"xcodebuild",\s*\[/);
    expect(testSource).toContain("selectFirstAvailableSimulator(simulatorList)");
    expect(testSource).not.toContain("CODE_SIGNING_ALLOWED=NO");
  });
});

describe("iOS project and deployment contracts", () => {
  test("mise exposes the tested Bun simulator command", () => {
    const config = Bun.TOML.parse(read("mise.toml")) as {
      tasks: Record<string, { run?: string }>;
    };
    expect(config.tasks["dev:ios"]?.run).toBe("bun scripts/run-ios-simulator.ts");
  });

  test("project and shared scheme include the app and unit-test targets", () => {
    const project = read("apps/ios/OrkestratorMobile.xcodeproj/project.pbxproj");
    const scheme = read(
      "apps/ios/OrkestratorMobile.xcodeproj/xcshareddata/xcschemes/OrkestratorMobile.xcscheme",
    );
    expect(project).toContain("A50000000000000000000002 /* OrkestratorMobileTests */");
    expect(project).toContain('productType = "com.apple.product-type.bundle.unit-test"');
    expect(project).toContain("OrkestratorMobileTests.swift in Sources");
    expect(scheme).toContain('BlueprintName="OrkestratorMobileTests"');
    expect(scheme).toContain('<TestableReference skipped="NO"');
  });

  test("every native source file belongs to the app or test target", () => {
    const project = read("apps/ios/OrkestratorMobile.xcodeproj/project.pbxproj");
    for (const file of [
      "OrkestratorMobileApp.swift",
      "RemoteConnection.swift",
      "ConnectionModel.swift",
      "KeychainCredentialStore.swift",
      "GatewayConnectionValidator.swift",
      "RootView.swift",
      "ConnectionEditorView.swift",
      "RemoteWebView.swift",
      "OrkestratorMobileTests.swift",
    ]) {
      expect(project).toContain(`${file} in Sources`);
    }
  });

  test("plist keeps HTTPS transport security and required app metadata", () => {
    const plist = read("apps/ios/OrkestratorMobile/Info.plist");
    expect(plist).toContain("<key>NSAllowsArbitraryLoads</key>\n\t\t<false/>");
    expect(plist).toContain("<key>NSLocalNetworkUsageDescription</key>");
    expect(plist).toContain("<key>CFBundleIdentifier</key>");
    expect(plist).toContain("<key>UISupportedInterfaceOrientations~ipad</key>");
  });

  test("asset catalogs reference existing PNGs with matching pixel dimensions", () => {
    const catalogPath = "apps/ios/OrkestratorMobile/Assets.xcassets/AppIcon.appiconset";
    const catalog = JSON.parse(read(`${catalogPath}/Contents.json`)) as {
      images: Array<{ filename?: string; scale: string; size: string }>;
    };
    for (const image of catalog.images) {
      expect(image.filename).toBeTruthy();
      const relativePath = `${catalogPath}/${image.filename}`;
      expect(existsSync(path.join(root, relativePath))).toBe(true);
      const [pointsWidth, pointsHeight] = image.size.split("x");
      const scale = Number(image.scale.replace("x", ""));
      expect(pngDimensions(relativePath)).toEqual([
        Number(pointsWidth) * scale,
        Number(pointsHeight) * scale,
      ]);
    }

    const brand = JSON.parse(
      read("apps/ios/OrkestratorMobile/Assets.xcassets/BrandMark.imageset/Contents.json"),
    ) as { images: Array<{ filename?: string }> };
    const brandFile = brand.images.find((image) => image.filename)?.filename;
    expect(brandFile).toBe("BrandMark.png");
    expect(
      pngDimensions(`apps/ios/OrkestratorMobile/Assets.xcassets/BrandMark.imageset/${brandFile}`),
    ).toEqual([512, 512]);
  });

  test("documentation and ignore policy cover prerequisites, secure storage, and build artifacts", () => {
    const docs = read("apps/ios/README.md");
    expect(docs).toContain("mise run dev:ios");
    expect(docs).toContain("kSecAttrAccessibleWhenUnlockedThisDeviceOnly");
    expect(docs).toContain("Plain HTTP and invalid TLS certificates are intentionally rejected");
    expect(docs).toContain("Switch saved server");

    const ignored = read("apps/ios/.gitignore").trim().split(/\r?\n/);
    expect(ignored).toEqual(["build/", "DerivedData/", "*.xcuserstate", "xcuserdata/"]);
  });
});

describe("iOS UI and WebKit security contracts", () => {
  test("cold launch requires an explicit saved-server choice", () => {
    const model = read("apps/ios/OrkestratorMobile/Models/ConnectionModel.swift");
    const root = read("apps/ios/OrkestratorMobile/Views/RootView.swift");
    expect(model).toContain("requiresLaunchSelection = !vault.connections.isEmpty");
    expect(model).toContain("func selectConnectionForLaunch");
    expect(root).toContain("requiresLaunchSelection: model.requiresLaunchSelection");
    expect(root).toContain("case .launchSelection:");
    expect(root).toContain('Text("Where do you want to work?")');
    expect(root).toContain('Label("Add another server", systemImage: "plus")');
  });

  test("retry renders the secure loading affordance", () => {
    const root = read("apps/ios/OrkestratorMobile/Views/RootView.swift");
    expect(root).toContain("case .loading, .retrying:");
    expect(root).toContain("SecureLoadingView(host: connection.hostname)");
    expect(root).toContain("case .ready:");
    expect(root).not.toContain("case .ready, .retrying:");
  });

  test("failure UI exposes native saved-server recovery", () => {
    const source = read("apps/ios/OrkestratorMobile/Views/RootView.swift");
    expect(source).toContain('Label("Switch saved server", systemImage: "server.rack")');
    expect(source).toContain("try await model.use(connectionID:");
    expect(source).toContain("alternatives: model.vault.connections.filter");
    // Two saved servers can share a hostname, so each entry also shows its address.
    expect(source).toContain("ForEach(alternatives.map(SwitchMenuEntry.init))");
    expect(source).toContain("Button { switchConnection(entry.connection) } label:");
    expect(source).toContain("Text(entry.title)");
    expect(source).toContain("Text(entry.subtitle)");
    expect(source).toContain("var title: String { connection.hostname }");
    expect(source).toContain("var subtitle: String { connection.address.absoluteString }");
  });

  test("connection editor covers secure fields, disabled submission, errors, and cancellation", () => {
    const source = read("apps/ios/OrkestratorMobile/Views/ConnectionEditorView.swift");
    expect(source).toContain("SecureField(");
    expect(source).toContain("model.connectionError");
    expect(source).toContain("model.dismissConnectionEditor()");
    expect(source).toContain(
      ".disabled(model.isConnecting || model.draftAddress.isEmpty || model.draftToken.isEmpty)",
    );
  });

  test("the web view keeps its hashed files only through the store each launch cleans", () => {
    const view = read("apps/ios/OrkestratorMobile/Views/RemoteWebView.swift");
    const cache = read("apps/ios/OrkestratorMobile/Storage/InterfaceCache.swift");
    const app = read("apps/ios/OrkestratorMobile/OrkestratorMobileApp.swift");
    expect(view).toContain(
      "interfaceCache.configure(configuration, savedAddresses: model.readSavedAddresses)",
    );
    expect(view).not.toContain("websiteDataStore =");
    expect(cache).toContain("configuration.websiteDataStore = .nonPersistent()");
    expect(app).toContain("InterfaceCache.shared.cleanForLaunch(");
  });

  test("the app and the page name the limited-connection flag alike", () => {
    const flag = "window.__orkestratorReducedDataUse";
    const view = read("apps/ios/OrkestratorMobile/Views/RemoteWebView.swift");
    expect(view).toContain(`"${flag} = \\(isLimited);"`);
    expect(read("apps/web/src/lib/link-quality.ts")).toContain(`${flag} === true`);
  });

  test("WebKit bridge is origin-scoped and torn down authoritatively", () => {
    const source = read("apps/ios/OrkestratorMobile/Views/RemoteWebView.swift");
    expect(source).toContain("message.frameInfo.isMainFrame");
    expect(source).toContain("message.frameInfo.securityOrigin");
    expect(source).toContain("coordinator.teardown()");
    expect(source).toContain("authenticationTask?.cancel()");
    expect(source).toContain('probe: (connectionId) => call("probe"');
    expect(source).toContain("webViewWebContentProcessDidTerminate");
    expect(source).toContain("Self.sameOrigin(url, requestedConnection.address)");
  });

  test("WebKit readiness waits for the web app to replace its startup frame", () => {
    const source = read("apps/ios/OrkestratorMobile/Views/RemoteWebView.swift");
    expect(source).toContain("const root = document.getElementById('root');");
    expect(source).toMatch(
      /return !!root && root\.childElementCount > 0\s+&& root\.querySelector\('\[data-startup-frame\]'\) === null;/,
    );
    expect(source).toContain("evaluateJavaScript(Self.readinessScript)");
  });

  test("page-initiated changes to saved servers wait for a native answer", () => {
    // The Swift tests that exercise this need a simulator; this pins the shape
    // on every host (docs/architecture/renderer-security.md, iOS app).
    const bridge = read("apps/ios/OrkestratorMobile/Views/RemoteWebView.swift");
    const consent = read("apps/ios/OrkestratorMobile/Views/BridgeConsent.swift");
    expect(bridge).toContain("try await requireConsent(.replaceToken(saved, switches: selects))");
    expect(bridge).toContain(
      "try await requireConsent(.save(address: normalizedAddress, switches: selects))",
    );
    expect(bridge).toContain("try await requireConsent(.switchTo(target))");
    expect(bridge).toContain("if let forgotten { try await requireConsent(.forget(forgotten)) }");
    expect(bridge).toContain(
      "presenter: AlertBridgeConsentPresenter { [weak self] in self?.webView }",
    );
    expect(bridge).toContain('addInNativeEditor: () => call("open-editor")');
    // Consent is asked before the switch flag is raised and before any network check.
    const connect = bridge.slice(bridge.indexOf('case "connect":'), bridge.indexOf('case "use":'));
    expect(connect.indexOf("requireConsent")).toBeLessThan(
      connect.indexOf("isSwitchingThroughBridge = true"),
    );
    expect(connect.indexOf("requireConsent")).toBeLessThan(connect.indexOf("model.connect("));
    // `use` of the server already open answers without `model.use`, so its
    // network check cannot commit after a switch approved meanwhile.
    const use = bridge.slice(bridge.indexOf('case "use":'), bridge.indexOf('case "rename":'));
    const unchanged = use.indexOf("if target.id == model.activeConnection?.id {");
    expect(unchanged).toBeGreaterThan(-1);
    const unchangedReply = use.indexOf("model.connectionListPayload()", unchanged);
    expect(unchangedReply).toBeGreaterThan(unchanged);
    expect(unchangedReply).toBeLessThan(use.indexOf("requireConsent"));
    expect(use.indexOf("requireConsent")).toBeLessThan(
      use.indexOf("isSwitchingThroughBridge = true"),
    );
    expect(use.indexOf("isSwitchingThroughBridge = true")).toBeLessThan(use.indexOf("model.use("));
    // Teardown and a new document withdraw the question; silence refuses.
    expect(bridge.match(/consentGate\.cancelPending\(\)/g)?.length).toBe(2);
    expect(consent).toContain("settle(entry, .timedOut, withdrawPrompt: true)");
    expect(consent).toContain("guard pending == nil else { return .busy }");
    expect(consent).toContain("settle(entry, .declined, withdrawPrompt: false)");
  });

  test("a page saves another machine's token only through the native editor", () => {
    // To-do 8000 (retired). The Swift tests need a simulator; this pins the shape on
    // every host (docs/architecture/renderer-security.md, iOS app).
    const bridge = read("apps/ios/OrkestratorMobile/Views/RemoteWebView.swift");
    const model = read("apps/ios/OrkestratorMobile/Models/ConnectionModel.swift");
    // The page passes an address, never a token.
    const script = bridge.slice(
      bridge.indexOf("connectInNativeEditor: (input) =>"),
      bridge.indexOf('rename: () => call("rename")'),
    );
    expect(script).toContain('call("connect-in-editor"');
    expect(script).not.toContain("token");
    // The page that asked going away (teardown or a new document) refuses it.
    expect(bridge.match(/^\s+withdrawEditorRequest\(\)$/gm)?.length).toBe(2);
    // A page's request keeps the current server open, and every way the editor
    // closes without saving refuses rather than leaving the page waiting.
    expect(model).toContain("select: request == nil");
    expect(model).toContain(
      "if !isShowingConnectionEditor { finishEditorRequest(.failure(EditorRequestError.closed)) }",
    );
    expect(model).toContain("guard let continuation = editorContinuation else { return }");
  });

  test("the app holds no name of its own for a server and still answers older pages", () => {
    const connection = read("apps/ios/OrkestratorMobile/Models/RemoteConnection.swift");
    const model = read("apps/ios/OrkestratorMobile/Models/ConnectionModel.swift");
    const bridge = read("apps/ios/OrkestratorMobile/Views/RemoteWebView.swift");
    const consent = read("apps/ios/OrkestratorMobile/Views/BridgeConsent.swift");
    expect(connection).not.toMatch(/(?:var|let) nickname\b/);
    expect(model).not.toMatch(/nickname/i);
    expect(consent).not.toMatch(/nickname/i);
    expect(model).toContain("name: connection.hostname,");
    // A page from an older backend may still rename: it gets the unchanged list.
    expect(bridge).toContain('rename: () => call("rename")');
    const rename = bridge.slice(
      bridge.indexOf('case "rename":'),
      bridge.indexOf('case "open-editor":'),
    );
    expect(rename).toContain("reply(id: requestID, result: model.connectionListPayload())");
    expect(rename).not.toContain("throw");
    expect(bridge).not.toContain('body["nickname"]');
  });

  test("application entry point provides the shared model and forced dark appearance", () => {
    const source = read("apps/ios/OrkestratorMobile/OrkestratorMobileApp.swift");
    expect(source).toContain("@StateObject private var connectionModel");
    expect(source).toContain(".environmentObject(connectionModel)");
    expect(source).toContain(".preferredColorScheme(.dark)");
  });
});

describe("iOS preview isolation", () => {
  test("preview origins open outside the control WebView that exposes the connection bridge", () => {
    const source = read("apps/ios/OrkestratorMobile/Views/RemoteWebView.swift");
    // New windows (window.open, target=_blank) never load inside the control view.
    expect(source).toContain("guard targetFrameExists else { return .openExternally }");
    // A main-frame navigation to any other origin (such as a private preview
    // host or a one-use preview handoff URL) is handed to Safari.
    expect(source).toContain(
      "return sameOrigin(url, connection.address) ? .allow : .openExternally",
    );
    // The bridge only trusts the connection's own main-frame origin.
    expect(source).toContain("guard isMainFrame, let connection else { return false }");
  });
});
