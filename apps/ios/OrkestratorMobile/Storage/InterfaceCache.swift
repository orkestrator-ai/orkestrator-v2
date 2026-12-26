import Foundation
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
    static let shared = InterfaceCache(
        files: .production(identifier: storeIdentifier),
        defaults: .standard
    )
    static let storeIdentifier = UUID(uuidString: "6F726B65-7374-4261-B46F-722D66696C65")!
    static let openedKey = "interfaceCacheStoreOpened"

    /// A worker shared between pages belongs to no page, so the rules never see
    /// its requests. Neither the interface nor WebKit's private mode needs one.
    static let sharedWorkerScript = "delete globalThis.SharedWorker;"

    /// False once this process must use the ephemeral store. A web view created
    /// before that has loaded nothing and has to be replaced.
    @Published private(set) var isUsable = false

    private let files: InterfaceStoreFiles
    private let defaults: UserDefaults
    private var storedRules: AnyObject?
    private var preparation: Task<Bool, Never>?
    /// The repeated removals `forget` started, by origin.
    private var removals: [String: Task<Void, Never>] = [:]
    /// WebKit writes what a page loaded some seconds later, so a page closing as
    /// its server is forgotten would put files back.
    var removalInterval = Duration.seconds(3)
    private static let removalCount = 6

    init(files: InterfaceStoreFiles, defaults: UserDefaults) {
        self.files = files
        self.defaults = defaults
    }

    @available(iOS 18.4, *)
    private var rules: InterfaceCacheRules {
        if let rules = storedRules as? InterfaceCacheRules { return rules }
        let rules = InterfaceCacheRules()
        storedRules = rules
        return rules
    }

    /// Runs once, before any web view exists. `savedAddresses` is nil when the
    /// saved servers could not be read.
    func cleanForLaunch(savedAddresses: [URL]?) {
        guard #available(iOS 18.4, *) else { return }
        // Opened before, yet not where this app knows to clean it.
        let isMisplaced = defaults.bool(forKey: Self.openedKey) && files.directories.isEmpty
        let isClean = files.clean(keeping: savedAddresses.map { Set($0.compactMap(InterfaceFile.origin)) })
        isUsable = isClean && !isMisplaced
        if !isUsable { removeStore() }
    }

    /// Gives `configuration` the persistent store if this process may use it.
    /// Its web view must then wait for `prepare` before it loads anything.
    func configure(_ configuration: WKWebViewConfiguration) -> Bool {
        guard isUsable, #available(iOS 18.4, *) else {
            configuration.websiteDataStore = .nonPersistent()
            return false
        }
        defaults.set(true, forKey: Self.openedKey)
        configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: files.identifier)
        configuration.webExtensionController = rules.controller
        configuration.userContentController.addUserScript(WKUserScript(
            source: Self.sharedWorkerScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        ))
        return true
    }

    /// True once `address` may load in a web view `configure` gave the store.
    /// False turns the cache off and publishes that, so the view is replaced.
    func prepare(address: URL, savedAddresses: [URL], isNewWebView: Bool) async -> Bool {
        let previous = preparation
        let current = Task {
            _ = await previous?.value
            guard isUsable, #available(iOS 18.4, *) else { return false }
            if let origin = InterfaceFile.origin(of: address) {
                removals.removeValue(forKey: origin)?.cancel()
            }
            let needed = Set(([address] + savedAddresses).compactMap(InterfaceFile.origin))
            if !needed.isSubset(of: rules.origins) {
                do {
                    try await rules.apply(origins: needed)
                } catch {
                    isUsable = false
                    return false
                }
            }
            if isNewWebView {
                // An earlier web view of this process may have used the store.
                await WKWebsiteDataStore(forIdentifier: files.identifier).removeData(
                    ofTypes: WKWebsiteDataStore.allWebsiteDataTypes().subtracting([WKWebsiteDataTypeDiskCache]),
                    modifiedSince: .distantPast
                )
                files.excludeFromBackup()
            }
            return true
        }
        preparation = current
        return await current.value
    }

    /// Deletes a forgotten server's files, now and until its page has stopped
    /// writing. The next launch checks again.
    func forget(address: URL) {
        guard let origin = InterfaceFile.origin(of: address) else { return }
        if !files.remove(origin: origin), isUsable, #available(iOS 18.4, *) {
            Task {
                await WKWebsiteDataStore(forIdentifier: files.identifier)
                    .removeData(ofTypes: [WKWebsiteDataTypeDiskCache], modifiedSince: .distantPast)
            }
        }
        removals.removeValue(forKey: origin)?.cancel()
        removals[origin] = Task { [weak self, removalInterval] in
            for _ in 0..<Self.removalCount {
                try? await Task.sleep(for: removalInterval)
                guard !Task.isCancelled, let self else { return }
                _ = files.remove(origin: origin)
            }
            self?.removals[origin] = nil
        }
    }

    @available(iOS 18.4, *)
    private func removeStore() {
        let defaults = defaults
        WKWebsiteDataStore.remove(forIdentifier: files.identifier) { error in
            if error == nil { defaults.removeObject(forKey: Self.openedKey) }
        }
    }
}
