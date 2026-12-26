import Network
import WebKit
import XCTest
@testable import OrkestratorMobile

/// A page, its API and a service preview on two loopback ports. Every answer is
/// cacheable, so only the rules can keep one out of WebKit's cache.
private final class CacheableServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "dev.orkestrator.mobile.tests.cacheable-server")
    private var bodies: [String: (type: String, body: String)] = [:]
    private var received: [(path: String, isNoStore: Bool)] = []

    init() throws {
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            connection.start(queue: queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, _, _ in
                guard let self, let data else { return }
                let request = String(decoding: data, as: UTF8.self)
                let path = String(request.split(separator: " ").dropFirst().first ?? "")
                received.append((path, request.lowercased().contains("cache-control: no-store")))
                let answer = bodies[path]
                let head = """
                    HTTP/1.1 \(answer == nil ? "404 Not Found" : "200 OK")\r
                    Content-Type: \(answer?.type ?? "text/plain")\r
                    Content-Length: \(answer?.body.utf8.count ?? 0)\r
                    Cache-Control: public, max-age=31536000, immutable\r
                    Access-Control-Allow-Origin: *\r
                    Connection: close\r\n\r\n
                    """
                connection.send(content: Data((head + (answer?.body ?? "")).utf8), completion: .contentProcessed { _ in
                    connection.cancel()
                })
            }
        }
    }

    func start() async throws -> String {
        let listener = listener
        let ready = AsyncStream<UInt16> { continuation in
            listener.stateUpdateHandler = { state in
                if case .ready = state, let port = listener.port?.rawValue {
                    continuation.yield(port)
                    continuation.finish()
                }
            }
            listener.start(queue: queue)
        }
        for await port in ready { return "http://127.0.0.1:\(port)" }
        throw TestFailure.expected
    }

    func serve(_ path: String, type: String, _ body: String) {
        queue.sync { bodies[path] = (type, body) }
    }

    /// Each requested path, and whether every request for it said `no-store`.
    var noStoreByPath: [String: Bool] {
        queue.sync { received.reduce(into: [:]) { $0[$1.path] = ($0[$1.path] ?? true) && $1.isNoStore } }
    }

    func count(of path: String) -> Int { queue.sync { received.filter { $0.path == path }.count } }

    func stop() { queue.sync { listener.newConnectionHandler = nil; listener.cancel() } }
}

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

    func testACacheOverItsLimitIsEmptied() throws {
        files.sizeLimit = 1000
        try write(records + "FILE", Self.recordData("https://desk.example/assets/a-12345678.js") + Data(count: 1000))
        XCTAssertTrue(files.clean(keeping: ["https://desk.example"]))
        XCTAssertEqual(remaining, [])
    }

    func testAMissingStoreIsClean() throws {
        try FileManager.default.removeItem(at: store)
        XCTAssertTrue(files.clean(keeping: []))
        XCTAssertTrue(files.remove(origin: "https://desk.example"))
    }
}

@MainActor
final class InterfaceCacheTests: XCTestCase {
    private var defaults: UserDefaults!
    private var files: InterfaceStoreFiles!

    override func setUp() async throws {
        guard #available(iOS 18.4, *) else { throw XCTSkip("The cache needs iOS 18.4") }
        defaults = try XCTUnwrap(UserDefaults(suiteName: "interface-cache-tests"))
        defaults.removePersistentDomain(forName: "interface-cache-tests")
        files = .production(identifier: UUID())
    }

    override func tearDown() async throws {
        defaults?.removePersistentDomain(forName: "interface-cache-tests")
        // WebKit never answers a removal of a store that was not created.
        guard let files, !files.directories.isEmpty else { return }
        for _ in 0..<40 {
            if (try? await WKWebsiteDataStore.remove(forIdentifier: files.identifier)) != nil { return }
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    func testTheEphemeralStoreIsUsedUntilTheLaunchCleanHasRun() {
        let cache = InterfaceCache(files: files, defaults: defaults)
        let configuration = WKWebViewConfiguration()
        XCTAssertFalse(cache.configure(configuration))
        XCTAssertFalse(configuration.websiteDataStore.isPersistent)
    }

    func testAStoreMissingFromWhereItIsCleanedIsNotUsed() {
        defaults.set(true, forKey: InterfaceCache.openedKey)
        let cache = InterfaceCache(files: files, defaults: defaults)
        cache.cleanForLaunch(savedAddresses: [])
        XCTAssertFalse(cache.isUsable)
    }

    func testAPreparedCacheLoadsAndCanTakeAnotherServer() async throws {
        let cache = InterfaceCache(files: files, defaults: defaults)
        cache.cleanForLaunch(savedAddresses: [])
        let configuration = WKWebViewConfiguration()
        XCTAssertTrue(cache.configure(configuration))
        XCTAssertEqual(configuration.websiteDataStore.identifier, files.identifier)
        for (host, isNew) in [("one", true), ("two", false)] {
            let isReady = await cache.prepare(
                address: URL(string: "https://\(host).example")!, savedAddresses: [], isNewWebView: isNew
            )
            XCTAssertTrue(isReady)
        }
        XCTAssertTrue(cache.isUsable)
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
        let root = URL.temporaryDirectory.appending(path: "interface-cache-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let identifier = UUID()
        let records = root.appending(path: "\(identifier.uuidString)/NetworkCache/Version 17/Records/p/Resource")
        try FileManager.default.createDirectory(at: records, withIntermediateDirectories: true)
        let cache = InterfaceCache(files: InterfaceStoreFiles(identifier: identifier, storeRoots: [root]), defaults: defaults)
        cache.removalInterval = .milliseconds(20)

        cache.forget(address: URL(string: "https://old.example")!)
        let late = records.appending(path: "LATE"), other = records.appending(path: "OTHER")
        try InterfaceStoreFilesTests.recordData("https://old.example/assets/a-12345678.js").write(to: late)
        try InterfaceStoreFilesTests.recordData("https://desk.example/assets/a-12345678.js").write(to: other)
        for _ in 0..<100 where FileManager.default.fileExists(atPath: late.path) {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: late.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: other.path))
    }

    func testAPageLoadedThroughTheCacheIsItselfNeverStored() {
        let address = URL(string: "https://desk.example")!
        let cached = RemoteWebView.Coordinator.pageRequest(for: address, usesCache: true)
        XCTAssertEqual(cached.cachePolicy, .useProtocolCachePolicy)
        XCTAssertEqual(cached.value(forHTTPHeaderField: "Cache-Control"), "no-store")
        let ephemeral = RemoteWebView.Coordinator.pageRequest(for: address, usesCache: false)
        XCTAssertEqual(ephemeral.cachePolicy, .reloadIgnoringLocalAndRemoteCacheData)
    }

    /// The whole claim, in WebKit: a page, its API and a preview that all allow
    /// caching leave only the hashed interface file on disk, and a second web
    /// view gets that file without a request.
    func testWebKitStoresOnlyTheHashedInterfaceFile() async throws {
        guard #available(iOS 18.4, *) else { return }
        let gateway = try CacheableServer(), preview = try CacheableServer()
        defer { gateway.stop(); preview.stop() }
        let origin = try await gateway.start(), previewOrigin = try await preview.start()
        let file = "/assets/app-12345678.js"
        gateway.serve("/", type: "text/html", """
            <script type="module" src="\(file)"></script><iframe src="\(previewOrigin)/"></iframe>
            """)
        gateway.serve(file, type: "text/javascript", """
            await fetch("/api"); await fetch("\(previewOrigin)/cross");
            window.sharedWorker = typeof SharedWorker; window.done = true;
            """)
        gateway.serve("/api", type: "application/json", "{}")
        gateway.serve("/assets/plain.js", type: "text/javascript", "")
        preview.serve("/", type: "text/html", """
            <script src="\(file)"></script><img src="/image">
            <script>new Worker("/worker.js"); fetch("/fetch"); new SharedWorker("/shared.js")</script>
            """)
        preview.serve(file, type: "text/javascript", "")
        preview.serve("/worker.js", type: "text/javascript", "fetch('/from-worker')")
        for path in ["/cross", "/image", "/fetch", "/from-worker", "/shared.js"] {
            preview.serve(path, type: "text/plain", "private")
        }

        let rules = InterfaceCacheRules()
        try await rules.apply(origins: [origin])
        let store = WKWebsiteDataStore(forIdentifier: files.identifier)

        func open() async throws {
            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = store
            configuration.webExtensionController = rules.controller
            configuration.userContentController.addUserScript(WKUserScript(
                source: InterfaceCache.sharedWorkerScript, injectionTime: .atDocumentStart, forMainFrameOnly: false
            ))
            let webView = WKWebView(frame: .zero, configuration: configuration)
            let workerFetches = preview.count(of: "/from-worker")
            webView.load(RemoteWebView.Coordinator.pageRequest(for: URL(string: origin)!, usesCache: true))
            for _ in 0..<200 {
                let isDone = try? await webView.evaluateJavaScript("window.done === true") as? Bool
                if isDone == true, preview.count(of: "/from-worker") > workerFetches { break }
                try await Task.sleep(for: .milliseconds(50))
            }
            let sharedWorker = try await webView.evaluateJavaScript("window.sharedWorker") as? String
            XCTAssertEqual(sharedWorker, "undefined")
        }

        try await open()
        func storedURLs() -> Set<String> {
            Set(files.directories.flatMap { directory -> [String] in
                let enumerator = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: nil)
                return (enumerator?.allObjects as? [URL] ?? []).compactMap(InterfaceStoreFiles.recordURL)
            })
        }
        for _ in 0..<100 where storedURLs().isEmpty { try await Task.sleep(for: .milliseconds(50)) }
        // Time for anything else to be written before concluding it was not.
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(storedURLs(), [origin + file])

        try await open()
        XCTAssertEqual(gateway.count(of: file), 1)
        XCTAssertEqual(gateway.count(of: "/"), 2)
        XCTAssertEqual(gateway.noStoreByPath.filter { $0.key.hasPrefix("/assets") || $0.key == "/api" || $0.key == "/" },
                       ["/": true, "/api": true, file: false])
        let previewRequests = preview.noStoreByPath
        for path in ["/", file, "/cross", "/image", "/fetch", "/worker.js", "/from-worker"] {
            XCTAssertEqual(previewRequests[path], true, path)
        }
        XCTAssertNil(previewRequests["/shared.js"])
    }
}
