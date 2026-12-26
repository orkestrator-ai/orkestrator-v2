import UIKit
import WebKit

/// Lets the interface's own hashed files stay on the device between launches,
/// and nothing else.
///
/// The workspace web view uses a persistent WebKit store whose HTTP cache holds
/// only those files (`InterfaceCacheRules`), and each launch deletes everything
/// else from it before WebKit opens it (`InterfaceStoreFiles`). When any part of
/// that is missing or cannot be confirmed, the web view gets the ephemeral store
/// instead. See docs/architecture/renderer-security.md, "iOS app".
@MainActor
final class InterfaceCache: ObservableObject {
    static let shared = InterfaceCache(files: .production(identifier: storeIdentifier))
    static let storeIdentifier = UUID(uuidString: "6F726B65-7374-4261-B46F-722D66696C65")!

    /// A worker shared between pages belongs to no page, so the rules never see
    /// its requests. Neither the interface nor WebKit's private mode needs one.
    static let sharedWorkerScript = "delete globalThis.SharedWorker;"

    /// One web view and what it has opened. A web view keeps the store it was
    /// made with, so whatever must not see that store again needs another one.
    @MainActor
    final class Session {
        /// Whether the web view has the store that stays on the device.
        let isPersistent: Bool
        /// Set by the owner of the web view, never kept alive from here.
        weak var webView: WKWebView?
        fileprivate var isPrepared = false
        /// The server being shown or opened, and all of them since the start.
        fileprivate var origin: String?
        fileprivate var opened: Set<String> = []
        /// Opened, then forgotten: their page storage is still in the store.
        fileprivate var forgotten: Set<String> = []

        fileprivate init(isPersistent: Bool) { self.isPersistent = isPersistent }
    }

    /// Changes when the current web view has to be replaced (`RootView`).
    @Published private(set) var webViewID = 0

    /// False while this process must use the ephemeral store.
    private(set) var isUsable = false
    /// The saved servers could not be read at launch, so nobody could say which
    /// kept files belong to one of them.
    private var awaitsSavedServers = false

    private let files: InterfaceStoreFiles
    private var storedRules: AnyObject?
    private var current: Session?
    /// Earlier sessions whose web view may still be running on the store.
    private var closing: [Session] = []
    /// Everything that changes the rules or the store's data, one at a time.
    private var queue: Task<Void, Never>?

    /// The repeated removals `forget` started, by origin.
    private var removals: [String: Task<Void, Never>] = [:]
    /// WebKit writes what a page loaded some seconds later, so a page closing as
    /// its server is forgotten would put files back.
    var removalInterval = Duration.seconds(3)
    private static let removalCount = 6

    private var limitChecks: Task<Void, Never>?
    var limitCheckInterval = Duration.seconds(60)

    /// WebKit writes a file about a second after loading it, and iOS may suspend
    /// an app, and later end it, as soon as it leaves the screen.
    var writingTime = Duration.seconds(5)
    /// Asks iOS for time in the background and returns how to give it back.
    /// Replaced only by tests.
    var requestBackgroundTime: (_ expired: @escaping @MainActor () -> Void) -> @MainActor () -> Void = { expired in
        let task = UIApplication.shared.beginBackgroundTask(withName: "Interface files") {
            MainActor.assumeIsolated(expired)
        }
        return { if task != .invalid { UIApplication.shared.endBackgroundTask(task) } }
    }
    private var writing: (timer: Task<Void, Never>, end: @MainActor () -> Void)?

    init(files: InterfaceStoreFiles) {
        self.files = files
    }

    @available(iOS 18.4, *)
    var rules: InterfaceCacheRules {
        if let rules = storedRules as? InterfaceCacheRules { return rules }
        let rules = InterfaceCacheRules()
        storedRules = rules
        return rules
    }

    /// Runs before any web view uses the store. `savedAddresses` is nil when the
    /// saved servers could not be read; `configure` then cleans again with them.
    func cleanForLaunch(savedAddresses: [URL]?) {
        guard #available(iOS 18.4, *) else { return }
        let isClean = files.clean(keeping: savedAddresses.map { Set($0.compactMap(InterfaceFile.origin)) })
        awaitsSavedServers = savedAddresses == nil
        isUsable = isClean && !awaitsSavedServers
        if !isClean { WKWebsiteDataStore.remove(forIdentifier: files.identifier) { _ in } }
    }

    /// Gives `configuration` the persistent store if this process may use it, and
    /// starts the session of its web view, which must wait for `prepare` before
    /// it loads anything.
    func configure(_ configuration: WKWebViewConfiguration, savedAddresses: [URL]?) -> Session {
        // No session was persistent before this, so the store is still closed.
        if awaitsSavedServers, let savedAddresses { cleanForLaunch(savedAddresses: savedAddresses) }
        retire()
        guard isUsable, #available(iOS 18.4, *) else {
            configuration.websiteDataStore = .nonPersistent()
            return start(Session(isPersistent: false))
        }
        configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: files.identifier)
        configuration.webExtensionController = rules.controller
        configuration.userContentController.addUserScript(WKUserScript(
            source: Self.sharedWorkerScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        ))
        return start(Session(isPersistent: true))
    }

    private func start(_ session: Session) -> Session {
        current = session
        return session
    }

    /// True once `address` may load in the web view of `session`. False when that
    /// web view is, or is being, replaced.
    ///
    /// From here on the hashed files of `address` are the only ones stored. Load
    /// nothing before a login there has shown that it is still a gateway. The
    /// other saved servers get no exception, because something else, such as a
    /// service preview, may answer at their address by now.
    func prepare(address: URL, for session: Session) async -> Bool {
        guard session === current else { return false }
        let origin = InterfaceFile.origin(of: address)
        if let origin {
            // Its page storage goes only with the web view that wrote it.
            guard !session.forgotten.contains(origin) else {
                replaceWebView()
                return false
            }
            // Before the queue: a later `forget` has to win.
            removals.removeValue(forKey: origin)?.cancel()
            session.opened.insert(origin)
        }
        session.origin = origin
        return await enqueue { [self] in
            guard session === current else { return false }
            guard session.isPersistent, #available(iOS 18.4, *) else { return true }
            let isReady = await open(origin, in: session)
            // Replaced while it waited.
            guard session === current else { return false }
            if !isReady { stopUsingStore() }
            return isReady
        }.value
    }

    @available(iOS 18.4, *)
    private func open(_ origin: String?, in session: Session) async -> Bool {
        if !session.isPrepared {
            guard await earlierWebViewsAreGone() else { return false }
        }
        let origins = Set([origin].compactMap { $0 })
        if rules.origins != origins {
            guard (try? await rules.apply(origins: origins)) != nil else { return false }
        }
        guard !session.isPrepared else { return true }
        // An earlier web view of this process may have used the store.
        await WKWebsiteDataStore(forIdentifier: files.identifier).removeData(
            ofTypes: WKWebsiteDataStore.allWebsiteDataTypes().subtracting([WKWebsiteDataTypeDiskCache]),
            modifiedSince: .distantPast
        )
        // WebKit has made the store's directory by now. If it is not where this
        // app looks, no launch could clean it and a backup would include it.
        guard await poll(for: .seconds(1), until: files.excludeFromBackup) else { return false }
        session.isPrepared = true
        checkLimit()
        return true
    }

    /// A page still running could write to the store after it was cleared.
    private func earlierWebViewsAreGone() async -> Bool {
        let areGone = await poll(for: .seconds(5)) { [self] in closing.allSatisfy { $0.webView == nil } }
        if areGone { closing = [] }
        return areGone
    }

    private func poll(for limit: Duration, until condition: () -> Bool) async -> Bool {
        let clock = ContinuousClock()
        let deadline = clock.now + limit
        while !condition() {
            guard clock.now < deadline else { return false }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return true
    }

    /// Makes the next page wait for `work`, which still needs the store as it is.
    func finish(_ work: Task<Void, Never>) {
        _ = enqueue { await work.value }
    }

    /// Deletes a forgotten server's files, now and until its page has stopped
    /// writing, and stops storing new ones. The next launch checks again.
    func forget(address: URL) {
        guard let origin = InterfaceFile.origin(of: address) else { return }
        if let current, current.opened.contains(origin) {
            let shown = current.webView?.url.flatMap(InterfaceFile.origin)
            if current.origin == origin || shown == origin {
                // Ends the page, and any file it is still loading, with it.
                replaceWebView()
            } else {
                // Another server's page is open: leave it alone, and replace the
                // web view only if this server is opened again.
                current.forgotten.insert(origin)
            }
        }
        if !files.remove(origin: origin), isUsable, #available(iOS 18.4, *) {
            Task {
                await WKWebsiteDataStore(forIdentifier: files.identifier)
                    .removeData(ofTypes: [WKWebsiteDataTypeDiskCache], modifiedSince: .distantPast)
            }
        }
        let revocation = revoke(origin)
        removals.removeValue(forKey: origin)?.cancel()
        removals[origin] = Task { [weak self, removalInterval] in
            await revocation?.value
            for _ in 0..<Self.removalCount {
                try? await Task.sleep(for: removalInterval)
                guard !Task.isCancelled, let self else { return }
                _ = files.remove(origin: origin)
            }
            self?.removals[origin] = nil
        }
    }

    private func revoke(_ origin: String) -> Task<Void, Never>? {
        guard #available(iOS 18.4, *), storedRules != nil else { return nil }
        return enqueue { [self] in
            // A server opened since has replaced the rules, or is this one again.
            guard rules.origins?.contains(origin) == true, current?.origin != origin else { return }
            if (try? await rules.apply(origins: [])) == nil { stopUsingStore() }
        }
    }

    /// Keeps the cache within its limit while the app runs, not only at launch.
    private func checkLimit() {
        guard limitChecks == nil else { return }
        limitChecks = Task { [files, limitCheckInterval] in
            while !Task.isCancelled {
                await Task.detached(priority: .utility) { files.trim() }.value
                try? await Task.sleep(for: limitCheckInterval)
            }
        }
    }

    /// Keeps the app running briefly after it leaves the screen, so the files its
    /// page just loaded reach the disk. Nothing helps an app that is ended within
    /// a second of loading them: the next launch requests those again.
    func appMoved(toBackground isInBackground: Bool) {
        endWriting()
        guard isInBackground, current?.isPrepared == true else { return }
        let end = requestBackgroundTime { [weak self] in self?.endWriting() }
        writing = (Task { [weak self, writingTime] in
            try? await Task.sleep(for: writingTime)
            if !Task.isCancelled { self?.endWriting() }
        }, end)
    }

    private func endWriting() {
        writing?.timer.cancel()
        writing?.end()
        writing = nil
    }

    private func stopUsingStore() {
        isUsable = false
        limitChecks?.cancel()
        limitChecks = nil
        replaceWebView()
    }

    private func replaceWebView() {
        retire()
        webViewID += 1
    }

    private func retire() {
        if let current, current.isPersistent { closing.append(current) }
        current = nil
    }

    /// Ends the work this started that runs on its own. `prepare`, `forget` and
    /// `appMoved` start it again.
    func stop() {
        endWriting()
        limitChecks?.cancel()
        limitChecks = nil
        removals.values.forEach { $0.cancel() }
        removals = [:]
    }

    private func enqueue<Value: Sendable>(
        _ work: @escaping @MainActor () async -> Value
    ) -> Task<Value, Never> {
        let previous = queue
        let task = Task { @MainActor in
            await previous?.value
            return await work()
        }
        queue = Task { _ = await task.value }
        return task
    }
}
