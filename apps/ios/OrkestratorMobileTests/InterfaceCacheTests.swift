import SwiftUI
import WebKit
import XCTest
@testable import OrkestratorMobile

final class InterfaceFileTests: XCTestCase {
    func testOnlyHashedFilesUnderAssetsAreInterfaceFiles() {
        for file in ["startup-app-D7tbXaEe.js", "ts.worker---vL18uk.js", "FiraCodeNerdFont-Icons-eXn0T_UM.woff2"] {
            XCTAssertEqual(InterfaceFile.origin(ofFile: "https://desk.example/assets/\(file)"), "https://desk.example")
        }
        XCTAssertEqual(
            InterfaceFile.origin(ofFile: "https://desk.example:8443/assets/a-12345678.js"),
            "https://desk.example:8443"
        )
        for url in [
            "http://desk.example/assets/a-12345678.js",
            "https://desk.example/",
            "https://desk.example/assets/a.js",
            "https://desk.example/assets/a-1234567.js",
            "https://desk.example/assets/a-12345678.js?token=1",
            "https://desk.example/assets/sub/a-12345678.js",
            "https://desk.example/__orkestrator/proxy/loopback/3000/assets/a-12345678.js",
            "https://desk.example/x?/assets/a-12345678.js",
        ] {
            XCTAssertNil(InterfaceFile.origin(ofFile: url), url)
        }
    }

    func testOriginsAreWrittenTheWayWebKitWritesThem() throws {
        let origins = [
            "https://Desk.Example": "https://desk.example",
            "https://desk.example:443/path": "https://desk.example",
            "https://desk.example:8443": "https://desk.example:8443",
            "https://[fd7a::1]:8443": "https://[fd7a::1]:8443",
        ]
        for (address, origin) in origins {
            XCTAssertEqual(InterfaceFile.origin(of: try XCTUnwrap(URL(string: address))), origin)
        }
        XCTAssertNil(InterfaceFile.origin(of: try XCTUnwrap(URL(string: "http://desk.example"))))
    }
}

final class InterfaceStoreFilesTests: XCTestCase {
    private var root: URL!
    private var store: URL!
    private var files: InterfaceStoreFiles!

    override func setUpWithError() throws {
        root = URL.temporaryDirectory.appending(path: "interface-store-\(UUID().uuidString)")
        let identifier = UUID()
        store = root.appending(path: identifier.uuidString)
        files = InterfaceStoreFiles(identifier: identifier, storeRoots: [root, root.appending(path: "absent")])
        try FileManager.default.createDirectory(at: store, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func write(_ path: String, _ data: Data = Data("private".utf8)) throws {
        let file = store.appending(path: path)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: file)
    }

    static func recordData(_ url: String, type: String = "Resource") -> Data {
        var data = Data([17, 0, 0, 0])
        for text in ["example", type, url] {
            withUnsafeBytes(of: UInt32(text.utf8.count).littleEndian) { data.append(contentsOf: $0) }
            data.append(1)
            data.append(Data(text.utf8))
        }
        return data + Data([255, 255, 255, 255])
    }

    private let records = "NetworkCache/Version 17/Records/partition/Resource/"

    private var remaining: Set<String> {
        let base = store.resolvingSymlinksInPath().path + "/"
        let enumerator = FileManager.default.enumerator(at: store, includingPropertiesForKeys: [.isRegularFileKey])
        return Set((enumerator?.allObjects as? [URL] ?? [])
            .filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true }
            .map { $0.resolvingSymlinksInPath().path.replacingOccurrences(of: base, with: "") })
    }

    func testALaunchKeepsOnlyHashedFilesOfSavedServers() throws {
        try write("Cookies/Cookies.binarycookies")
        try write("Origins/a/b/LocalStorage/localstorage.sqlite3")
        try write("MediaCache/CachedMedia-1")
        try write("SomethingNew")
        try write("NetworkCache/Version 17/salt")
        try write("NetworkCache/Version 17/Unknown/file")
        try write("NetworkCache/notes")
        try write(records + "KEPT", Self.recordData("https://desk.example/assets/a-12345678.js"))
        try write(records + "KEPT-blob")
        try write(records + "FORGOTTEN", Self.recordData("https://old.example/assets/a-12345678.js"))
        try write(records + "FORGOTTEN-blob")
        try write(records + "API", Self.recordData("https://desk.example/__orkestrator/invoke"))
        try write(records + "PREVIEW", Self.recordData("https://desk.example:3000/assets/a-12345678.js"))
        try write(records + "OTHERTYPE", Self.recordData("https://desk.example/assets/a-12345678.js", type: "SubResources"))
        try write(records + "UNREADABLE", Data("https://desk.example/assets/a-12345678.js".utf8))
        try write(records + "TRUNCATED", Self.recordData("https://desk.example/assets/a-12345678.js").prefix(40))

        XCTAssertTrue(files.clean(keeping: ["https://desk.example"]))

        XCTAssertEqual(remaining, [records + "KEPT", records + "KEPT-blob", "NetworkCache/Version 17/salt"])
        XCTAssertEqual(try store.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    }

    func testAnUnreadServerListStillRemovesEverythingPrivate() throws {
        try write("Cookies/Cookies.binarycookies")
        try write(records + "FILE", Self.recordData("https://any.example/assets/a-12345678.js"))
        try write(records + "API", Self.recordData("https://any.example/api"))
        XCTAssertTrue(files.clean(keeping: nil))
        XCTAssertEqual(remaining, [records + "FILE"])
    }

    func testForgettingAServerRemovesItsFilesAndTheirBodies() throws {
        let blobs = "NetworkCache/Version 17/Blobs/"
        for (name, host) in [("GONE", "old.example"), ("KEPT", "desk.example")] {
            try write(records + name, Self.recordData("https://\(host)/assets/a-12345678.js"))
            try write(blobs + name)
            try FileManager.default.linkItem(
                at: store.appending(path: blobs + name),
                to: store.appending(path: records + name + "-blob")
            )
        }
        XCTAssertTrue(files.remove(origin: "https://old.example"))
        XCTAssertEqual(remaining, [records + "KEPT", records + "KEPT-blob", blobs + "KEPT"])
    }

    /// `name` last used `hours` ago, with a body of its own.
    private func writeUsed(_ name: String, hours: Double, host: String = "desk.example") throws {
        let blobs = "NetworkCache/Version 17/Blobs/"
        try write(records + name, Self.recordData("https://\(host)/assets/\(name)-12345678.js"))
        try write(blobs + name, Data(count: 1000))
        try FileManager.default.linkItem(
            at: store.appending(path: blobs + name), to: store.appending(path: records + name + "-blob")
        )
        try FileManager.default.setAttributes(
            [.modificationDate: Date(timeIntervalSinceNow: -hours * 3600)],
            ofItemAtPath: store.appending(path: records + name).path
        )
    }

    func testACacheOverItsLimitLosesItsLeastRecentlyUsedFiles() throws {
        files.sizeLimit = 2500
        // Written first, used last: age on disk is not what counts.
        try writeUsed("CURRENT", hours: 0)
        try writeUsed("OLDEST", hours: 48)
        try writeUsed("RECENT", hours: 1)
        let kept: Set = ["CURRENT", "RECENT"]
        let expected = Set(kept.flatMap {
            [records + $0, records + $0 + "-blob", "NetworkCache/Version 17/Blobs/" + $0]
        })
        XCTAssertTrue(files.clean(keeping: ["https://desk.example"]))
        XCTAssertEqual(remaining, expected)
        files.trim()
        XCTAssertEqual(remaining, expected, "Within its limit nothing more is removed")
    }

    func testAStoreMustBeFoundAndMarkedAsLeftOutOfBackups() throws {
        XCTAssertTrue(files.excludeFromBackup())
        var failing = files!
        failing.setExcludedFromBackup = { _ in throw CocoaError(.fileWriteNoPermission) }
        XCTAssertFalse(failing.excludeFromBackup())
        // A write that is accepted and does nothing.
        try FileManager.default.removeItem(at: store)
        try FileManager.default.createDirectory(at: store, withIntermediateDirectories: true)
        failing.setExcludedFromBackup = { _ in }
        XCTAssertFalse(failing.excludeFromBackup())
        // At launch such a store is deleted rather than kept.
        try write(records + "FILE", Self.recordData("https://desk.example/assets/a-12345678.js"))
        XCTAssertTrue(failing.clean(keeping: ["https://desk.example"]))
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.path))
        XCTAssertFalse(files.excludeFromBackup())
    }

    func testAMissingStoreIsClean() throws {
        try FileManager.default.removeItem(at: store)
        XCTAssertTrue(files.clean(keeping: []))
        XCTAssertTrue(files.remove(origin: "https://desk.example"))
    }
}

private struct WeakWebView {
    weak var view: WKWebView?
    weak var store: WKWebsiteDataStore?

    @MainActor
    init(view: WKWebView?) {
        self.view = view
        store = view?.configuration.websiteDataStore
    }
}

@MainActor
final class InterfaceCacheTests: XCTestCase {
    private var files: InterfaceStoreFiles!
    private var root: URL!
    private var caches: [InterfaceCache] = []
    private let desk = URL(string: "https://desk.example")!
    private let other = URL(string: "https://other.example")!

    override func setUp() async throws {
        guard #available(iOS 18.4, *) else { throw XCTSkip("The cache needs iOS 18.4") }
        files = .production(identifier: UUID())
        root = URL.temporaryDirectory.appending(path: "interface-cache-\(UUID().uuidString)")
    }

    override func tearDown() async throws {
        caches.forEach { $0.stop() }
        caches = []
        SessionLoginProtocol.onStart = nil
        if let root { try? FileManager.default.removeItem(at: root) }
        // WebKit never answers a removal of a store that was not created.
        guard let files, !files.directories.isEmpty else { return }
        for _ in 0..<40 {
            if (try? await WKWebsiteDataStore.remove(forIdentifier: files.identifier)) != nil { return }
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    private func makeCache(_ files: InterfaceStoreFiles? = nil, launchedWith addresses: [URL]? = []) -> InterfaceCache {
        let cache = InterfaceCache(files: files ?? self.files)
        caches.append(cache)
        cache.cleanForLaunch(savedAddresses: addresses)
        return cache
    }

    /// A store directory this test writes itself, which WebKit never opens.
    private func syntheticFiles() throws -> (files: InterfaceStoreFiles, records: URL) {
        let identifier = UUID()
        let records = root.appending(path: "\(identifier.uuidString)/NetworkCache/Version 17/Records/p/Resource")
        try FileManager.default.createDirectory(at: records, withIntermediateDirectories: true)
        return (InterfaceStoreFiles(identifier: identifier, storeRoots: [root]), records)
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        for _ in 0..<200 where !condition() { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(condition())
    }

    func testTheEphemeralStoreIsUsedUntilTheLaunchCleanHasRun() {
        let configuration = WKWebViewConfiguration()
        let session = InterfaceCache(files: files).configure(configuration, savedAddresses: [])
        XCTAssertFalse(session.isPersistent)
        XCTAssertFalse(configuration.websiteDataStore.isPersistent)
    }

    /// What a restored device, or an app killed while it first set up, starts with.
    func testAStoreThatDoesNotExistNeverStopsALaterLaunch() async throws {
        for _ in 0..<2 {
            let cache = makeCache()
            XCTAssertTrue(cache.isUsable)
            // Ends here: the store is opened, and its directory never made.
            XCTAssertTrue(cache.configure(WKWebViewConfiguration(), savedAddresses: []).isPersistent)
        }
        let cache = makeCache()
        let session = cache.configure(WKWebViewConfiguration(), savedAddresses: [])
        let isReady = await cache.prepare(address: desk, for: session)
        XCTAssertTrue(isReady)
        // Restored without the store, which backups leave out.
        for directory in files.directories { try FileManager.default.removeItem(at: directory) }
        XCTAssertTrue(makeCache().isUsable)
    }

    func testNothingLoadsFromAStoreThatIsNotFoundOrNotLeftOutOfBackups() async throws {
        let elsewhere = InterfaceStoreFiles(identifier: files.identifier, storeRoots: [root])
        var refused = files!
        refused.setExcludedFromBackup = { _ in throw CocoaError(.fileWriteNoPermission) }
        for files in [elsewhere, refused] {
            // Not cleaned with the failing files, which would delete the store.
            let cache = makeCache(files)
            let session = cache.configure(WKWebViewConfiguration(), savedAddresses: [])
            XCTAssertTrue(session.isPersistent)
            let isReady = await cache.prepare(address: desk, for: session)
            XCTAssertFalse(isReady)
            XCTAssertFalse(cache.isUsable)
            XCTAssertEqual(cache.webViewID, 1, "The web view is replaced")
            XCTAssertFalse(cache.configure(WKWebViewConfiguration(), savedAddresses: []).isPersistent)
        }
    }

    func testOnlyTheServerBeingOpenedMayStoreFiles() async throws {
        guard #available(iOS 18.4, *) else { return }
        let cache = makeCache(launchedWith: [desk, other])
        let configuration = WKWebViewConfiguration()
        let session = cache.configure(configuration, savedAddresses: [desk, other])
        XCTAssertEqual(configuration.websiteDataStore.identifier, files.identifier)
        for (address, origin) in [(desk, "https://desk.example"), (other, "https://other.example")] {
            let isReady = await cache.prepare(address: address, for: session)
            XCTAssertTrue(isReady)
            XCTAssertEqual(cache.rules.origins, [origin])
        }
        XCTAssertEqual(cache.webViewID, 0)
    }

    func testAnotherWebViewStartsWithoutTheFirstOnesData() async throws {
        let cache = makeCache()
        let storage = """
            const found = localStorage.length + (await indexedDB.databases()).length;
            localStorage.setItem("draft", "private");
            await new Promise(resolve => { indexedDB.open("private").onsuccess = resolve; });
            return found;
            """
        /// Opens a page that finds what is stored and then stores more.
        func open(_ configuration: WKWebViewConfiguration, _ session: InterfaceCache.Session) async throws -> Int? {
            let webView = WKWebView(frame: .zero, configuration: configuration)
            session.webView = webView
            webView.loadHTMLString("<p>Page</p>", baseURL: desk)
            try await waitUntil { webView.url == desk.appending(path: "/") && !webView.isLoading }
            return try await webView.callAsyncJavaScript(storage, contentWorld: .page) as? Int
        }
        let configuration = WKWebViewConfiguration()
        let first = cache.configure(configuration, savedAddresses: [])
        let isFirstReady = await cache.prepare(address: desk, for: first)
        XCTAssertTrue(isFirstReady)
        let firstFound = try await open(configuration, first)
        XCTAssertEqual(firstFound, 0)
        let cookies = configuration.websiteDataStore.httpCookieStore
        await cookies.setCookie(try XCTUnwrap(HTTPCookie(properties: [
            .name: "session", .value: "first", .domain: "desk.example", .path: "/", .secure: "TRUE",
        ])))
        let isStillReady = await cache.prepare(address: desk, for: first)
        XCTAssertTrue(isStillReady)
        let kept = await cookies.allCookies()
        XCTAssertEqual(kept.map(\.value), ["first"], "The same web view keeps its session")

        let nextConfiguration = WKWebViewConfiguration()
        let second = cache.configure(nextConfiguration, savedAddresses: [])
        let isFirstStillCurrent = await cache.prepare(address: desk, for: first)
        XCTAssertFalse(isFirstStillCurrent)
        let isSecondReady = await cache.prepare(address: desk, for: second)
        XCTAssertTrue(isSecondReady)
        let left = await cookies.allCookies()
        XCTAssertEqual(left, [])
        let secondFound = try await open(nextConfiguration, second)
        XCTAssertEqual(secondFound, 0, "Local storage and databases are gone")
    }

    func testAnAppLeavingTheScreenKeepsRunningUntilItsFilesAreWritten() async throws {
        let cache = makeCache()
        cache.writingTime = .milliseconds(50)
        var running = 0, requests = 0
        var expire: (@MainActor () -> Void)?
        cache.requestBackgroundTime = { expired in
            running += 1
            requests += 1
            expire = expired
            return { running -= 1 }
        }
        cache.appMoved(toBackground: true)
        XCTAssertEqual(requests, 0, "No page has loaded anything")
        let session = cache.configure(WKWebViewConfiguration(), savedAddresses: [])
        let isReady = await cache.prepare(address: desk, for: session)
        XCTAssertTrue(isReady)

        cache.appMoved(toBackground: true)
        XCTAssertEqual(running, 1)
        try await waitUntil { running == 0 }

        cache.writingTime = .seconds(60)
        cache.appMoved(toBackground: true)
        cache.appMoved(toBackground: false)
        XCTAssertEqual(running, 0, "Back on the screen")
        cache.appMoved(toBackground: true)
        expire?()
        XCTAssertEqual(running, 0, "iOS wants the time back")
        cache.appMoved(toBackground: true)
        cache.stop()
        XCTAssertEqual(running, 0)
        XCTAssertEqual(requests, 4)
    }

    func testAnUnreadServerListKeepsTheStoreClosedUntilItIsRead() throws {
        let (files, records) = try syntheticFiles()
        let forgotten = records.appending(path: "FORGOTTEN"), kept = records.appending(path: "KEPT")
        try InterfaceStoreFilesTests.recordData("https://old.example/assets/a-12345678.js").write(to: forgotten)
        try InterfaceStoreFilesTests.recordData("https://desk.example/assets/a-12345678.js").write(to: kept)

        let cache = makeCache(files, launchedWith: nil)
        XCTAssertFalse(cache.isUsable)
        XCTAssertFalse(cache.configure(WKWebViewConfiguration(), savedAddresses: nil).isPersistent)
        XCTAssertTrue(FileManager.default.fileExists(atPath: kept.path))

        XCTAssertTrue(cache.configure(WKWebViewConfiguration(), savedAddresses: [desk]).isPersistent)
        XCTAssertFalse(FileManager.default.fileExists(atPath: forgotten.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: kept.path))
    }

    func testForgettingTheOpenServerReplacesItsWebViewAndStopsStoringItsFiles() async throws {
        guard #available(iOS 18.4, *) else { return }
        let cache = makeCache(launchedWith: [desk, other])
        let session = cache.configure(WKWebViewConfiguration(), savedAddresses: [desk, other])
        let isReady = await cache.prepare(address: desk, for: session)
        XCTAssertTrue(isReady)

        cache.forget(address: desk)
        XCTAssertEqual(cache.webViewID, 1)
        let mayStillLoad = await cache.prepare(address: desk, for: session)
        XCTAssertFalse(mayStillLoad)
        try await waitUntil { cache.rules.origins == [] }
        XCTAssertTrue(cache.isUsable)

        // Added again: a new web view, which waits for the old one to be gone.
        var old: WKWebView? = WKWebView()
        session.webView = old
        let next = cache.configure(WKWebViewConfiguration(), savedAddresses: [desk])
        let opening = Task { await cache.prepare(address: desk, for: next) }
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(cache.rules.origins, [])
        old = nil
        XCTAssertNil(old)
        let isOpen = await opening.value
        XCTAssertTrue(isOpen)
        XCTAssertEqual(cache.rules.origins, ["https://desk.example"])
    }

    /// The app's own views: the page of a forgotten server goes with its web view,
    /// and the next server opens in another one that still keeps its files.
    func testTheAppOpensTheNextServerInANewWebViewAfterAForget() async throws {
        let servers = [connection(address: desk.absoluteString), connection(address: other.absoluteString)]
        let cache = makeCache(launchedWith: servers.map(\.address))
        let model = ConnectionModel(
            credentialStore: MemoryCredentialStore(
                vault: ConnectionVault(activeConnectionID: servers[0].id, connections: servers)
            ),
            validator: MockValidator(),
            forgetInterfaceFiles: { cache.forget(address: $0) }
        )
        await model.selectConnectionForLaunch(servers[0])
        SessionLoginProtocol.onStart = { $0.respond() }
        var pages: [(address: URL?, page: WeakWebView, isPersistent: Bool)] = []
        let root = RootView(interfaceCache: cache, configureWebView: { coordinator in
            coordinator.loginProtocolClasses = [SessionLoginProtocol.self]
            coordinator.requestLoader = { [weak coordinator] webView, request in
                pages.append((
                    request.url, WeakWebView(view: webView), coordinator?.interfaceCache?.session.isPersistent == true
                ))
                webView.loadHTMLString("<div id='root'><span>Page</span></div>", baseURL: request.url)
            }
        })
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: root.environmentObject(model))
        window.isHidden = false
        defer { window.isHidden = true }
        try await waitUntil { pages.count == 1 }
        XCTAssertEqual(pages.first?.address, desk)

        try model.forget(connectionID: servers[0].id.uuidString)
        try await waitUntil { pages.count == 2 }
        XCTAssertEqual(pages.map(\.address), [desk, other])
        XCTAssertEqual(pages.map(\.isPersistent), [true, true])
        XCTAssertNil(pages[0].page.view)
        XCTAssertTrue(cache.isUsable)
    }

    func testAForgottenServerThatIsOpenedAgainGetsANewWebView() async throws {
        let cache = makeCache()
        let session = cache.configure(WKWebViewConfiguration(), savedAddresses: [])
        for address in [desk, other] {
            let isReady = await cache.prepare(address: address, for: session)
            XCTAssertTrue(isReady)
        }
        cache.forget(address: desk)
        XCTAssertEqual(cache.webViewID, 0, "The other server's page stays open")
        let isOtherReady = await cache.prepare(address: other, for: session)
        XCTAssertTrue(isOtherReady)
        let isDeskReady = await cache.prepare(address: desk, for: session)
        XCTAssertFalse(isDeskReady)
        XCTAssertEqual(cache.webViewID, 1)
    }

    func testForgettingAServerRemovesItsInterfaceFiles() throws {
        let saved = connection(address: "https://desk.example")
        var forgotten: [URL] = []
        let model = ConnectionModel(
            credentialStore: MemoryCredentialStore(
                vault: ConnectionVault(activeConnectionID: saved.id, connections: [saved])
            ),
            validator: MockValidator(),
            forgetInterfaceFiles: { forgotten.append($0) }
        )
        XCTAssertEqual(model.readSavedAddresses, [saved.address])
        try model.forget(connectionID: saved.id.uuidString)
        XCTAssertEqual(forgotten, [saved.address])
    }

    /// Seen in WebKit: the closing page's files are written after the first removal.
    func testAFileWrittenAfterItsServerWasForgottenIsRemovedToo() async throws {
        let (files, records) = try syntheticFiles()
        let cache = makeCache(files, launchedWith: [desk])
        cache.removalInterval = .milliseconds(20)

        cache.forget(address: URL(string: "https://old.example")!)
        let late = records.appending(path: "LATE"), kept = records.appending(path: "OTHER")
        try InterfaceStoreFilesTests.recordData("https://old.example/assets/a-12345678.js").write(to: late)
        try InterfaceStoreFilesTests.recordData("https://desk.example/assets/a-12345678.js").write(to: kept)
        try await waitUntil { !FileManager.default.fileExists(atPath: late.path) }
        XCTAssertTrue(FileManager.default.fileExists(atPath: kept.path))
    }

    func testTheLimitHoldsWhileTheAppRuns() async throws {
        var limited = files!
        limited.sizeLimit = 1500
        let cache = makeCache(limited, launchedWith: [desk])
        cache.limitCheckInterval = .milliseconds(20)
        let session = cache.configure(WKWebViewConfiguration(), savedAddresses: [desk])
        let isReady = await cache.prepare(address: desk, for: session)
        XCTAssertTrue(isReady)
        let store = try XCTUnwrap(files.directories.first)
        let records = store.appending(path: "NetworkCache/Version 1/Records/p/Resource")
        try FileManager.default.createDirectory(at: records, withIntermediateDirectories: true)
        // Three releases, one after another, in one session.
        for (index, name) in ["ONE", "TWO", "THREE"].enumerated() {
            let file = records.appending(path: name)
            let record = InterfaceStoreFilesTests.recordData("https://desk.example/assets/\(name)-12345678.js")
            try (record + Data(count: 1000)).write(to: file)
            try FileManager.default.setAttributes(
                [.modificationDate: Date(timeIntervalSinceNow: Double(index - 3))], ofItemAtPath: file.path
            )
            try await waitUntil {
                (try? FileManager.default.contentsOfDirectory(atPath: records.path)) == [name]
            }
        }
    }

    func testRulesThatNeverBecomeActiveAreGivenUpOnWithinTheLimit() async throws {
        guard #available(iOS 18.4, *) else { return }
        let rules = InterfaceCacheRules()
        rules.activationLimit = .milliseconds(300)
        var attempts = 0
        // A load that neither fails nor finishes uses all the time it is given.
        rules.isBlocked = { _, _, limit in
            attempts += 1
            XCTAssertLessThanOrEqual(limit, .milliseconds(300))
            try? await Task.sleep(for: limit)
            return false
        }
        let started = ContinuousClock.now
        do {
            try await rules.apply(origins: ["https://desk.example"])
            XCTFail("The rules were not confirmed")
        } catch InterfaceCacheRules.Failure.notActive {}
        XCTAssertLessThan(ContinuousClock.now - started, .seconds(3))
        XCTAssertEqual(attempts, 1)
        XCTAssertNil(rules.origins)
    }

    func testFallingBackToTheEphemeralStoreSignsInOnce() async throws {
        guard #available(iOS 18.4, *) else { return }
        let cache = makeCache(launchedWith: [desk])
        cache.rules.activationLimit = .milliseconds(200)
        cache.rules.isBlocked = { _, _, limit in
            try? await Task.sleep(for: limit)
            return false
        }
        var logins = 0
        SessionLoginProtocol.onStart = { logins += 1; $0.respond() }
        let saved = connection(address: desk.absoluteString)
        let model = ConnectionModel(credentialStore: MemoryCredentialStore(), validator: MockValidator())
        var loads: [Bool] = []
        for _ in 0..<2 {
            let configuration = WKWebViewConfiguration()
            let session = cache.configure(configuration, savedAddresses: [desk])
            let webView = WKWebView(frame: .zero, configuration: configuration)
            session.webView = webView
            let coordinator = RemoteWebView.Coordinator(model: model, state: .constant(.loading))
            coordinator.webView = webView
            coordinator.interfaceCache = (cache, session)
            coordinator.loginProtocolClasses = [SessionLoginProtocol.self]
            coordinator.requestLoader = { _, _ in loads.append(session.isPersistent) }
            coordinator.authenticate(saved)
            await coordinator.authenticationTask?.value
            coordinator.teardown()
        }
        XCTAssertEqual(logins, 1)
        XCTAssertEqual(loads, [false], "Only the ephemeral web view loads the page")
    }

    func testAPageLoadedThroughTheCacheIsItselfNeverStored() {
        let cached = RemoteWebView.Coordinator.pageRequest(for: desk, usesCache: true)
        XCTAssertEqual(cached.cachePolicy, .useProtocolCachePolicy)
        XCTAssertEqual(cached.value(forHTTPHeaderField: "Cache-Control"), "no-store")
        let ephemeral = RemoteWebView.Coordinator.pageRequest(for: desk, usesCache: false)
        XCTAssertEqual(ephemeral.cachePolicy, .reloadIgnoringLocalAndRemoteCacheData)
    }

    func testEveryPageHearsThatTheConnectionIsLimited() async throws {
        let path = NetworkPathMonitor(isLimited: true)
        let model = ConnectionModel(credentialStore: MemoryCredentialStore(), validator: MockValidator())
        let coordinator = RemoteWebView.Coordinator(model: model, state: .constant(.loading), networkPath: path)
        defer { coordinator.teardown() }
        let limited = "window.__orkestratorReducedDataUse = true;"
        var scripts: [String] = []
        coordinator.javaScriptEvaluator = { scripts.append($0); return nil }

        // Limited since before the page: nothing changes to announce it.
        coordinator.navigationDidCommit()
        try await waitUntil { scripts == [limited] }
        // The next document knows nothing of the last one's flag.
        coordinator.navigationDidCommit()
        try await waitUntil { scripts == [limited, limited] }
        path.update(isLimited: false)
        try await waitUntil { scripts.last == "window.__orkestratorReducedDataUse = false;" }
        coordinator.navigationDidCommit()
        path.update(isLimited: true)
        try await waitUntil { scripts.count == 4 }
        XCTAssertEqual(scripts.last, limited)
    }

    /// The whole claim, through the steps the app takes and in WebKit: a page, its
    /// API and a preview that all allow caching leave only the hashed interface
    /// file on disk, the next launch gets that file without a request, and
    /// nothing else of the first session is there. The preview answers at a
    /// saved server's address and names its files as the interface does.
    func testALaterLaunchHasTheInterfaceFileAndNothingElse() async throws {
        guard #available(iOS 18.4, *) else { return }
        let gateway = try CacheableServer(), preview = try CacheableServer()
        defer { gateway.stop(); preview.stop() }
        let origin = try await gateway.start(), previewOrigin = try await preview.start()
        let address = try XCTUnwrap(URL(string: origin)), previewAddress = try XCTUnwrap(URL(string: previewOrigin))
        let file = "/assets/app-12345678.js"
        gateway.serve("/", type: "text/html", """
            <script type="module" src="\(file)"></script><iframe src="\(previewOrigin)/"></iframe>
            """)
        gateway.serve(file, type: "text/javascript", """
            window.found = [document.cookie, localStorage.length, (await indexedDB.databases()).length].join("|");
            document.cookie = "kept=1; max-age=86400; path=/; secure";
            localStorage.setItem("draft", "private");
            await new Promise(resolve => {
              const open = indexedDB.open("private");
              open.onupgradeneeded = () => open.result.createObjectStore("rows");
              open.onsuccess = resolve;
            });
            await fetch("/api"); await fetch("\(previewOrigin)/cross");
            window.sharedWorker = typeof SharedWorker; window.done = true;
            """)
        gateway.serve("/api", type: "application/json", "{}")
        preview.serve("/", type: "text/html", """
            <script src="\(file)"></script><img src="/image">
            <script>new Worker("/worker.js"); fetch("/fetch"); new SharedWorker("/shared.js")</script>
            """)
        preview.serve(file, type: "text/javascript", "")
        preview.serve("/worker.js", type: "text/javascript", "fetch('/from-worker')")
        for path in ["/cross", "/image", "/fetch", "/from-worker", "/shared.js"] {
            preview.serve(path, type: "text/plain", "private")
        }

        let trust = LoopbackTrust()
        /// Launches, opens the page and returns what it found and its web view.
        func launch() async throws -> (found: String?, webView: WKWebView) {
            let cache = makeCache(launchedWith: [address, previewAddress])
            XCTAssertTrue(cache.isUsable)
            let configuration = WKWebViewConfiguration()
            let session = cache.configure(configuration, savedAddresses: [address, previewAddress])
            XCTAssertTrue(session.isPersistent)
            let webView = WKWebView(frame: .zero, configuration: configuration)
            webView.navigationDelegate = trust
            session.webView = webView
            let isReady = await cache.prepare(address: address, for: session)
            XCTAssertTrue(isReady)
            let workerFetches = preview.count(of: "/from-worker")
            webView.load(RemoteWebView.Coordinator.pageRequest(for: address, usesCache: true))
            for _ in 0..<200 {
                let isDone = try? await webView.evaluateJavaScript("window.done === true") as? Bool
                if isDone == true, preview.count(of: "/from-worker") > workerFetches { break }
                try await Task.sleep(for: .milliseconds(50))
            }
            let sharedWorker = try await webView.evaluateJavaScript("window.sharedWorker") as? String
            XCTAssertEqual(sharedWorker, "undefined")
            return (try await webView.evaluateJavaScript("window.found") as? String, webView)
        }
        func storedURLs() -> Set<String> {
            Set(files.directories.flatMap { directory -> [String] in
                let enumerator = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: nil)
                return (enumerator?.allObjects as? [URL] ?? []).compactMap(InterfaceStoreFiles.recordURL)
            })
        }

        var first: (found: String?, webView: WKWebView)? = try await launch()
        XCTAssertEqual(first?.found, "|0|0")
        try await waitUntil { !storedURLs().isEmpty }
        // Time for anything else to be written before concluding it was not.
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(storedURLs(), [origin + file])
        // The app ends: WebKit closes the store, and the next launch cleans it.
        let closed = WeakWebView(view: first?.webView)
        first = nil
        try await waitUntil { closed.view == nil && closed.store == nil }
        try await Task.sleep(for: .seconds(1))

        let second = try await launch()
        XCTAssertEqual(second.found, "|0|0", "Cookies, local storage and databases are gone")
        XCTAssertEqual(gateway.count(of: file), 1, "The kept file is not requested again")
        XCTAssertEqual(gateway.count(of: "/"), 2)
        XCTAssertEqual(gateway.noStoreByPath, ["/": true, "/api": true, file: false])
        let previewRequests = preview.noStoreByPath
        for path in ["/", file, "/cross", "/image", "/fetch", "/worker.js", "/from-worker"] {
            XCTAssertEqual(previewRequests[path], true, path)
        }
        XCTAssertNil(previewRequests["/shared.js"])
        XCTAssertEqual(storedURLs(), [origin + file])
    }
}
