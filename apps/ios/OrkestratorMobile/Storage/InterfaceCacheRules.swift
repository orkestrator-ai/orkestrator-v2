import Foundation
import WebKit

/// Keeps everything but the hashed interface files out of WebKit's HTTP cache.
///
/// WebKit does not store the answer to a request that carries
/// `Cache-Control: no-store`. Declarative rules, loaded as an extension this app
/// writes itself, set that header on every request the web view's pages make
/// (documents, preview frames, API calls, media, workers), except one for a
/// hashed file of the server being opened. The extension has no script.
@available(iOS 18.4, *)
@MainActor
final class InterfaceCacheRules {
    enum Failure: Error { case notActive }

    let controller = WKWebExtensionController(configuration: .nonPersistent())
    /// The servers whose hashed files may be stored. Nil until rules are loaded.
    private(set) var origins: Set<String>?
    private var context: WKWebExtensionContext?
    private var generation = 0
    /// Rules take well under a second. A probe that hangs, as on a network with
    /// stalled DNS, must not hold up the first page.
    var activationLimit = Duration.seconds(5)
    /// Loads an address that active rules refuse, for at most the given time.
    /// Replaced only by tests.
    var isBlocked: (URLRequest, WKWebView, Duration) async -> Bool = { request, webView, limit in
        await BlockedLoadProbe().isBlocked(request, in: webView, limit: limit)
    }

    static let manifest: [String: Any] = [
        "manifest_version": 3,
        "name": "Interface cache rules",
        "description": "Stores only the interface's own files.",
        "version": "1",
        "permissions": ["declarativeNetRequest", "declarativeNetRequestWithHostAccess"],
        "host_permissions": ["<all_urls>"],
        "declarative_net_request": [
            "rule_resources": [["id": "rules", "enabled": true, "path": "rules.json"]],
        ],
    ]

    static func rules(origins: Set<String>, checkHost: String) -> [[String: Any]] {
        let noStore: [String: Any] = [
            "type": "modifyHeaders",
            "requestHeaders": [["header": "Cache-Control", "operation": "set", "value": "no-store"]],
        ]
        var rules: [[String: Any]] = [
            // Without `resourceTypes` a rule covers everything but documents.
            ["id": 1, "priority": 1, "action": noStore, "condition": ["urlFilter": "http"]],
            ["id": 2, "priority": 1, "action": noStore, "condition": [
                "urlFilter": "http", "resourceTypes": ["main_frame", "sub_frame"],
            ]],
            // All rules take effect together, so once this address is refused
            // the others apply too (`waitUntilActive`).
            ["id": 3, "priority": 3, "action": ["type": "block"], "condition": [
                "urlFilter": "||\(checkHost)^", "resourceTypes": ["main_frame"],
            ]],
        ]
        for (index, origin) in origins.sorted().enumerated() {
            let pattern = "^\(InterfaceFile.escapedForPattern(origin))\(InterfaceFile.pathPattern)$"
            rules.append([
                "id": 10 + index, "priority": 2, "action": ["type": "allow"],
                "condition": ["regexFilter": pattern],
            ])
        }
        return rules
    }

    /// Returns once the rules for `origins` are in force; throws when they could
    /// not be confirmed. The previous rules stay loaded until then, so there is
    /// no moment without any.
    func apply(origins: Set<String>) async throws {
        generation += 1
        let checkHost = "interface-cache-\(generation).invalid"
        let directory = URL.temporaryDirectory.appending(path: "interface-cache-rules-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try JSONSerialization.data(withJSONObject: Self.manifest)
            .write(to: directory.appending(path: "manifest.json"))
        try JSONSerialization.data(withJSONObject: Self.rules(origins: origins, checkHost: checkHost))
            .write(to: directory.appending(path: "rules.json"))

        let webExtension = try await WKWebExtension(resourceBaseURL: directory)
        let next = WKWebExtensionContext(for: webExtension)
        // `waitUntilActive` checks from a view with a private store.
        next.hasAccessToPrivateData = true
        for permission in webExtension.requestedPermissions {
            next.setPermissionStatus(.grantedExplicitly, for: permission)
        }
        for pattern in webExtension.allRequestedMatchPatterns {
            next.setPermissionStatus(.grantedExplicitly, for: pattern)
        }
        try controller.load(next)
        do {
            try await waitUntilActive(checkHost: checkHost)
        } catch {
            try? controller.unload(next)
            throw error
        }
        if let context { try? controller.unload(context) }
        context = next
        self.origins = origins
    }

    /// WebKit compiles the rules after `load` returns and does not say when it is
    /// done, so ask for an address they block. `.invalid` never resolves.
    private func waitUntilActive(checkHost: String) async throws {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.webExtensionController = controller
        let webView = WKWebView(frame: .zero, configuration: configuration)
        let request = URLRequest(url: URL(string: "https://\(checkHost)/")!)
        let clock = ContinuousClock()
        let deadline = clock.now + activationLimit
        while clock.now < deadline {
            try Task.checkCancellation()
            let limit = min(.seconds(1), clock.now.duration(to: deadline))
            if await isBlocked(request, webView, limit) { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw Failure.notActive
    }
}

/// Loads an address and says whether a content rule refused it.
@MainActor
private final class BlockedLoadProbe: NSObject, WKNavigationDelegate {
    private var continuation: CheckedContinuation<Bool, Never>?

    func isBlocked(_ request: URLRequest, in webView: WKWebView, limit: Duration) async -> Bool {
        webView.navigationDelegate = self
        let timeout = Task { [weak self, weak webView] in
            try await Task.sleep(for: limit)
            self?.finish(false)
            webView?.stopLoading()
        }
        defer { timeout.cancel() }
        return await withCheckedContinuation { continuation in
            self.continuation = continuation
            webView.load(request)
        }
    }

    private func finish(_ blocked: Bool) {
        continuation?.resume(returning: blocked)
        continuation = nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finish(false)
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        // "The URL was blocked by a content blocker"; WebKit exports no constant.
        let error = error as NSError
        finish(error.domain == "WebKitErrorDomain" && error.code == 104)
    }
}
