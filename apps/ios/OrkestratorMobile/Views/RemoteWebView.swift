import Combine
import SwiftUI
import UIKit
import WebKit

/// WebKit asks the owning web view for the Previous / Next / Done bar.
private final class WorkspaceWebView: WKWebView {
    override var inputAccessoryView: UIView? { nil }
}

struct RemoteWebView: UIViewRepresentable {
    @EnvironmentObject private var model: ConnectionModel
    let connection: RemoteConnection
    @Binding var state: WebViewState
    var interfaceCache: InterfaceCache = .shared
    var configureCoordinator: ((Coordinator) -> Void)?

    func makeCoordinator() -> Coordinator {
        let coordinator = Coordinator(model: model, state: $state)
        configureCoordinator?(coordinator)
        return coordinator
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        let session = interfaceCache.configure(configuration, savedAddresses: model.readSavedAddresses)
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.userContentController.add(context.coordinator, name: Coordinator.messageHandlerName)
        for script in Coordinator.userScripts(for: UIDevice.current.userInterfaceIdiom) {
            configuration.userContentController.addUserScript(script)
        }

        let webView = Self.makeWorkspaceWebView(configuration: configuration)
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 0.04, green: 0.045, blue: 0.055, alpha: 1)
        webView.scrollView.backgroundColor = webView.backgroundColor
        webView.allowsBackForwardNavigationGestures = true
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        context.coordinator.webView = webView
        session.webView = webView
        context.coordinator.interfaceCache = (interfaceCache, session)
        context.coordinator.authenticate(connection)
        return webView
    }

    /// Blurs the focused field after a short, still tap outside it. Kept as
    /// its own constant so `tests/unit/ios-keyboard-dismissal.test.ts` can run
    /// it in a DOM on every platform; the XCTest covers it inside WebKit.
    static let keyboardDismissalScript = #"""
        (() => {
          // A widget that keeps focus in a hidden helper (xterm.js and Monaco
          // focus an offscreen textarea) draws its visible surface beside that
          // helper. A tap on the surface moves the caret or refocuses the
          // helper, so it is inside the field, not outside it. Pages mark any
          // other such widget with data-keyboard-owner.
          const ownerOf = field =>
            field.closest("[data-keyboard-owner]") ?? field.closest(".xterm, .monaco-editor") ?? field;
          let tap;
          const cancel = () => { tap = undefined; };
          document.addEventListener("pointerdown", event => {
            cancel();
            if (event.pointerType !== "touch" || !event.isPrimary) return;
            const field = document.activeElement;
            if (!field || !(field.isContentEditable || field.matches("input, textarea"))) return;
            const target = event.target;
            if (!(target instanceof Element) || ownerOf(field).contains(target)) return;
            if (target.closest("input, textarea, select, label, [contenteditable], button, a, [role=button], [role=option], [role=menuitem]")) return;
            tap = { field, id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp };
          }, true);
          document.addEventListener("pointercancel", cancel, true);
          document.addEventListener("pointerup", event => {
            const start = tap;
            cancel();
            if (!start || start.id !== event.pointerId || document.activeElement !== start.field) return;
            // Leave scrolling, text selection and long presses to WebKit.
            if (event.timeStamp - start.time < 500 &&
                Math.hypot(event.clientX - start.x, event.clientY - start.y) < 10) {
              start.field.blur();
            }
          }, true);
        })();
        """#

    static func makeWorkspaceWebView(configuration: WKWebViewConfiguration) -> WKWebView {
        // The workspace scrolls inside nested panes. Give users a way to
        // dismiss the keyboard even when the outer scroll view cannot drag.
        configuration.userContentController.addUserScript(WKUserScript(
            source: keyboardDismissalScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true,
            in: .defaultClient
        ))
        let webView = WorkspaceWebView(frame: .zero, configuration: configuration)
        webView.scrollView.keyboardDismissMode = .interactive
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.state = $state
        context.coordinator.synchronizeAuthentication(with: connection)
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.teardown()
        webView.stopLoading()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: Coordinator.messageHandlerName)
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        static let messageHandlerName = "orkestratorConnections"

        static func clientPlatform(for idiom: UIUserInterfaceIdiom) -> String {
            switch idiom {
            case .pad:
                return "ipad-wkwebview"
            case .phone:
                return "iphone-wkwebview"
            default:
                return "ios-wkwebview"
            }
        }

        static func quotedJavaScriptString(_ value: String) -> String {
            guard let data = try? JSONEncoder().encode(value),
                  let json = String(data: data, encoding: .utf8) else {
                return "\"\""
            }
            return json
        }

        static func userScripts(for idiom: UIUserInterfaceIdiom) -> [WKUserScript] {
            [
                WKUserScript(
                    source: "window.__orkestratorClientPlatform = \(quotedJavaScriptString(clientPlatform(for: idiom)));",
                    injectionTime: .atDocumentStart,
                    forMainFrameOnly: true
                ),
                WKUserScript(
                    source: connectionBridgeScript,
                    injectionTime: .atDocumentStart,
                    forMainFrameOnly: true
                ),
            ]
        }

        static let connectionBridgeScript = #"""
        (() => {
          const pending = new Map();
          const call = (action, payload = {}) => new Promise((resolve, reject) => {
            const id = (globalThis.crypto && crypto.randomUUID) ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
            pending.set(id, { resolve, reject });
            window.webkit.messageHandlers.orkestratorConnections.postMessage({ id, action, ...payload });
          });
          const connections = {
            list: () => call("list"),
            probe: (connectionId) => call("probe", { connectionId }),
            connect: (input) => call("connect", input || {}),
            // Opens the app's own editor, so a token is never typed into a page.
            addInNativeEditor: () => call("open-editor"),
            // Saves a server through the app's own editor without leaving this
            // one; resolves with the saved list once the user saves there.
            connectInNativeEditor: (input) => call("connect-in-editor", {
              address: input && input.address,
            }),
            // Kept for pages from older backends; the app changes nothing.
            rename: () => call("rename"),
            use: (connectionId) => call("use", { connectionId }),
            forget: (connectionId) => call("forget", { connectionId }),
          };
          // Safari's Web Inspector, only while the page's renderer debug logging
          // is on (Settings → Debug); the shell turns it off on every navigation.
          window.orkestratorNativeShell = Object.freeze({
            setWebInspectable: (enabled) => call("set-inspectable", { enabled: enabled === true }),
          });
          window.__orkestratorNativeConnectionReply = (id, ok, value) => {
            const callback = pending.get(id);
            if (!callback) return;
            pending.delete(id);
            ok ? callback.resolve(value) : callback.reject(new Error(value));
          };
          let gateway;
          Object.defineProperty(window, "orkestrator", {
            configurable: true,
            get: () => gateway,
            set: (value) => {
              gateway = value;
              if (gateway) gateway.connections = connections;
            },
          });
        })();
        """#

        private let model: ConnectionModel
        var state: Binding<WebViewState>
        weak var webView: WKWebView?
        var authenticatedConnection: RemoteConnection?
        var isSwitchingThroughBridge = false
        private(set) var requestedConnection: RemoteConnection?
        var authenticationTask: Task<Void, Never>?
        var readinessTask: Task<Void, Never>?
        private(set) var sessionEndTask: Task<Void, Never>?
        var logoutSender: any GatewayLogoutSending = GatewayLogoutClient()
        private(set) var handledRetryID: UUID?
        private var readinessGeneration = UUID()
        private var authenticationGeneration = UUID()
        private var cookieMutationTask: Task<Void, Never>?
        // Only native login establishes an issuer. Saved servers and the current
        // page cannot establish who issued a cookie (cookies have no port).
        private struct IssuedCookie {
            let cookie: HTTPCookie
            let address: URL
        }
        private var issuedCookies: [String: IssuedCookie] = [:]
        /// Tests can delay a real WK insertion while a forget or switch arrives.
        var cookieWriter: ((HTTPCookie, WKHTTPCookieStore) async -> Void)?
        var readinessCheckLimit = 100
        var readinessCheckDelay: Duration = .milliseconds(100)
        var javaScriptEvaluator: ((String) async throws -> Any?)?
        var authenticationStarter: ((RemoteConnection) -> Void)?
        var requestLoader: ((WKWebView, URLRequest) -> Void)?
        /// Injected only by tests so the login exchange can be stubbed without
        /// reaching the network. Nil in production.
        var loginProtocolClasses: [AnyClass]?

        /// The web app's lifecycle maps this event to its memory-pressure path
        /// (plan item 4002, `apps/web/src/lib/node-scope/lifecycle.ts`): hidden
        /// node scopes drop their heavy data and suspend, and scopes already
        /// suspended are disposed. The shown node is never touched.
        static let memoryWarningScript =
            #"window.dispatchEvent(new Event("orkestrator:memory-warning"));"#

        /// What must be prepared before the web view loads a page. Nil only in
        /// tests that make their own web view.
        var interfaceCache: (cache: InterfaceCache, session: InterfaceCache.Session)?

        private let networkPath: NetworkPathMonitor
        private var memoryWarningObserver: NSObjectProtocol?
        private var networkPathObserver: AnyCancellable?
        /// The editor request this page is waiting on (`connect-in-editor`).
        private var editorRequestID: UUID?

        /// Asks the user before a page adds, replaces, switches to or forgets a
        /// saved server (docs/architecture/renderer-security.md, iOS app). Tests
        /// replace its presenter.
        lazy var consentGate = BridgeConsentGate(
            presenter: AlertBridgeConsentPresenter { [weak self] in self?.webView }
        )

        init(model: ConnectionModel, state: Binding<WebViewState>, networkPath: NetworkPathMonitor? = nil) {
            self.model = model
            self.state = state
            self.networkPath = networkPath ?? .shared
            super.init()
            memoryWarningObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.didReceiveMemoryWarningNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor in self?.forwardMemoryWarning() }
            }
            networkPathObserver = self.networkPath.$isLimited.dropFirst().removeDuplicates()
                .sink { [weak self] isLimited in self?.reportNetworkPath(isLimited: isLimited) }
        }

        /// Tells the page to leave code it may never need unfetched
        /// (`prefersReducedDataUse`, `apps/web/src/lib/idle-preload.ts`): WebKit
        /// has no `navigator.connection` to ask. The flag's name is pinned on both
        /// sides by `tests/unit/ios-mobile-contracts.test.ts`.
        func reportNetworkPath(isLimited: Bool) {
            guard javaScriptEvaluator != nil || webView != nil else { return }
            Task { @MainActor [weak self] in
                _ = try? await self?.evaluateJavaScript(Self.networkPathScript(isLimited: isLimited))
            }
        }

        static func networkPathScript(isLimited: Bool) -> String {
            "window.__orkestratorReducedDataUse = \(isLimited);"
        }

        /// Tells the page the app received a memory warning. Content free: the
        /// script carries no data, and a page that does not listen ignores it.
        func forwardMemoryWarning() {
            guard javaScriptEvaluator != nil || webView != nil else { return }
            Task { @MainActor [weak self] in
                _ = try? await self?.evaluateJavaScript(Self.memoryWarningScript)
            }
        }

        /// The body of `updateUIView`, kept on the coordinator because a
        /// `UIViewRepresentableContext` cannot be constructed outside SwiftUI.
        /// `state` has already been rebound by the caller.
        func synchronizeAuthentication(with connection: RemoteConnection) {
            // Saving the active connection is an explicit recovery action. A
            // metadata-only update must still preserve the current WebView.
            let previousConnection = requestedConnection ?? authenticatedConnection
            let wasReconnected = previousConnection.map {
                connection.hasSameAuthenticationIdentity(as: $0)
                    && connection.lastConnectedAt != $0.lastConnectedAt
            } ?? false
            if case .failed = state.wrappedValue, wasReconnected, !isSwitchingThroughBridge {
                authenticate(connection)
                return
            }
            if connection.hasSameAuthenticationIdentity(as: requestedConnection) {
                requestedConnection = connection
            }
            if connection.hasSameAuthenticationIdentity(as: authenticatedConnection) {
                authenticatedConnection = connection
            }
            if case .retrying = state.wrappedValue {
                authenticate(connection)
                return
            }
            // Publishing a login failure also triggers updateUIView. Keep it
            // visible until the user retries, re-saves, or changes connection.
            if case .failed = state.wrappedValue,
               connection.hasSameAuthenticationIdentity(as: requestedConnection) {
                return
            }
            guard !connection.hasSameAuthenticationIdentity(as: authenticatedConnection),
                  !isSwitchingThroughBridge else { return }
            authenticate(connection)
        }

        func authenticate(_ connection: RemoteConnection) {
            if case .retrying(let retryID) = state.wrappedValue {
                guard handledRetryID != retryID || !connection.hasSameAuthenticationIdentity(as: requestedConnection) else { return }
                handledRetryID = retryID
            } else {
                handledRetryID = nil
            }
            guard !connection.hasSameAuthenticationIdentity(as: requestedConnection) || state.wrappedValue != .loading else { return }
            authenticationTask?.cancel()
            invalidateReadiness()
            beginAuthenticationState(for: connection)
            let generation = authenticationGeneration
            authenticationTask = Task { [weak self, weak webView] in
                guard let self, let webView else { return }
                do {
                    // When false, `RootView` is replacing this web view, and the
                    // next one signs in. Asked before the login, which would
                    // otherwise leave a session at the gateway that nobody uses.
                    if let (cache, session) = self.interfaceCache {
                        guard await cache.prepare(address: connection.address, for: session) else { return }
                    }
                    try Task.checkCancellation()
                    let cookie = try await self.loginCookie(for: connection)
                    try Task.checkCancellation()
                    guard connection.hasSameAuthenticationIdentity(as: self.requestedConnection) else { return }
                    await self.installLoginCookie(cookie, for: connection, in: webView, generation: generation)
                    try Task.checkCancellation()
                    guard connection.hasSameAuthenticationIdentity(as: self.requestedConnection) else { return }

                    let request = Self.pageRequest(for: connection.address, usesCache: self.interfaceCache?.session.isPersistent == true)
                    if let requestLoader = self.requestLoader {
                        requestLoader(webView, request)
                    } else {
                        webView.load(request)
                    }
                } catch is CancellationError {
                    return
                } catch {
                    guard connection.hasSameAuthenticationIdentity(as: self.requestedConnection) else { return }
                    self.state.wrappedValue = Self.loginFailureState(for: error)
                }
            }
        }

        /// The page itself is always fetched and never stored (`no-store`). A
        /// policy that ignores the cache would pass on to the page's own files.
        static func pageRequest(for address: URL, usesCache: Bool) -> URLRequest {
            var request = URLRequest(
                url: address,
                cachePolicy: usesCache ? .useProtocolCachePolicy : .reloadIgnoringLocalAndRemoteCacheData,
                timeoutInterval: 20
            )
            request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
            return request
        }

        /// A login error's failure screen. One the app itself is likely too old
        /// to understand gets its own title instead of "Remote machine unavailable".
        static func loginFailureState(for error: Error) -> WebViewState {
            let message = error.localizedDescription
            if let title = (error as? NativeGatewayLoginError)?.failureTitle {
                return .failed(message, title: title)
            }
            return .failed(message)
        }

        func beginAuthenticationState(for connection: RemoteConnection) {
            authenticationGeneration = UUID()
            requestedConnection = connection
            authenticatedConnection = nil
            // `makeUIView` and `updateUIView` both reach this method. Publishing
            // a redundant binding write while SwiftUI is evaluating either
            // callback triggers its undefined-behaviour runtime warning.
            // RootView already moves ordinary connection changes to `.loading`;
            // a retry keeps its unique token until this attempt settles.
            switch state.wrappedValue {
            case .loading, .retrying:
                break
            case .ready, .failed:
                state.wrappedValue = .loading
            }
        }

        func teardown() {
            if let memoryWarningObserver {
                NotificationCenter.default.removeObserver(memoryWarningObserver)
            }
            memoryWarningObserver = nil
            networkPathObserver = nil
            consentGate.cancelPending()
            withdrawEditorRequest()
            authenticationGeneration = UUID()
            authenticationTask?.cancel()
            invalidateReadiness()
            authenticationTask = nil
            handledRetryID = nil
            requestedConnection = nil
            authenticatedConnection = nil
            isSwitchingThroughBridge = false
            javaScriptEvaluator = nil
            authenticationStarter = nil
            requestLoader = nil
            webView = nil
        }

        func loginCookie(for connection: RemoteConnection) async throws -> HTTPCookie {
            let loginURL = connection.address.appending(path: "__orkestrator/login")

            var request = URLRequest(
                url: loginURL,
                cachePolicy: .reloadIgnoringLocalAndRemoteCacheData,
                timeoutInterval: 20
            )
            // Native URLSession requests have no browser-supplied Origin. Supply
            // ours so TLS terminators without X-Forwarded-Proto still issue the
            // HTTPS-only session cookie. Keep paths and credentials out of it.
            var origin = URLComponents()
            origin.scheme = connection.address.scheme
            origin.host = connection.address.host
            origin.port = connection.address.port
            request.setValue(origin.string, forHTTPHeaderField: "Origin")
            request.httpMethod = "POST"
            request.httpBody = Self.loginFormBody(token: connection.token)
            request.setValue("application/x-www-form-urlencoded; charset=utf-8", forHTTPHeaderField: "Content-Type")
            request.setValue("no-store", forHTTPHeaderField: "Cache-Control")

            let configuration = URLSessionConfiguration.ephemeral
            configuration.httpCookieStorage = nil
            configuration.httpShouldSetCookies = false
            configuration.timeoutIntervalForRequest = 20
            if let loginProtocolClasses { configuration.protocolClasses = loginProtocolClasses }
            let redirectBlocker = GatewayRedirectBlocker()
            let session = URLSession(configuration: configuration, delegate: redirectBlocker, delegateQueue: nil)
            defer { session.finishTasksAndInvalidate() }

            let response: URLResponse
            do {
                (_, response) = try await session.data(for: request)
            } catch let error as URLError {
                throw Self.loginTransportError(for: error, taskIsCancelled: Task.isCancelled)
            }

            return try Self.loginCookie(from: response, loginURL: loginURL)
        }

        /// `URLComponents` leaves `+` as it is, which a form parser reads as a space,
        /// so a token the status check accepts would then be refused at login.
        static func loginFormBody(token: String) -> Data? {
            let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~")
            return token.addingPercentEncoding(withAllowedCharacters: unreserved).map { Data("token=\($0)".utf8) }
        }

        static func loginTransportError(for error: URLError, taskIsCancelled: Bool) -> Error {
            switch error.code {
            case .cancelled where taskIsCancelled:
                return CancellationError()
            case .timedOut:
                return NativeGatewayLoginError.timedOut
            case .serverCertificateUntrusted, .serverCertificateHasBadDate,
                 .serverCertificateHasUnknownRoot:
                return NativeGatewayLoginError.untrustedConnection
            case .secureConnectionFailed:
                return NativeGatewayLoginError.secureConnectionFailed
            default:
                return NativeGatewayLoginError.unreachable
            }
        }

        static func loginCookie(from response: URLResponse, loginURL: URL) throws -> HTTPCookie {
            guard let httpResponse = response as? HTTPURLResponse else {
                throw NativeGatewayLoginError.invalidResponse
            }
            if httpResponse.statusCode == 401 { throw NativeGatewayLoginError.rejectedToken }
            if httpResponse.statusCode == 403 { throw NativeGatewayLoginError.originRejected }
            guard httpResponse.statusCode == 303 else {
                throw NativeGatewayLoginError.httpFailure(httpResponse.statusCode)
            }

            let headers = httpResponse.allHeaderFields.reduce(into: [String: String]()) { result, field in
                guard let name = field.key as? String else { return }
                result[name] = String(describing: field.value)
            }
            // The cookie holds an opaque gateway session. Over HTTPS the gateway
            // issues and reads only the `__Host-` name. A 303 means the token was
            // accepted, so a session under no name this app knows (or none at
            // all) is a server newer than the app: builds from before
            // 2026-11-03 looked for the unprefixed name and failed here.
            let cookies = HTTPCookie.cookies(withResponseHeaderFields: headers, for: loginURL)
            guard let cookie = cookies.first(where: { $0.name == GatewayLogoutClient.sessionCookieName }) else {
                throw NativeGatewayLoginError.unrecognizedSession
            }
            return cookie
        }

        private static func cookieKey(_ cookie: HTTPCookie) -> String {
            "\(cookie.domain.lowercased())|\(cookie.path)|\(cookie.name)"
        }

        /// Shares a mutation queue with forget. A forget waits for any insertion
        /// already in WebKit; a later sign-in waits for deletion, but not logout.
        func installLoginCookie(
            _ cookie: HTTPCookie,
            for connection: RemoteConnection,
            in webView: WKWebView,
            generation: UUID? = nil
        ) async {
            let expectedGeneration = generation ?? authenticationGeneration
            let previous = cookieMutationTask
            let cookieStore = webView.configuration.websiteDataStore.httpCookieStore
            let operation = Task {
                await previous?.value
                guard self.authenticationGeneration == expectedGeneration,
                      connection.hasSameAuthenticationIdentity(as: self.requestedConnection) else { return }
                if let cookieWriter = self.cookieWriter {
                    await cookieWriter(cookie, cookieStore)
                } else {
                    await cookieStore.setCookie(cookie)
                }
                // Record even if cancelled during setCookie: the queued forget
                // must know the issuer of the cookie that WebKit just installed.
                self.issuedCookies[Self.cookieKey(cookie)] = IssuedCookie(cookie: cookie, address: connection.address)
            }
            cookieMutationTask = operation
            await operation.value
        }

        /// Lets Safari's Web Inspector on a connected Mac attach to this web view.
        /// Only the trusted main frame asks (`userContentController`), and only
        /// while its renderer debug logging is on; the page reports it at every
        /// start, so a reload with it off takes inspection away again.
        func setInspectable(_ enabled: Bool) {
            webView?.isInspectable = enabled
        }

        /// A new document has not asked for inspection, whatever the last one did.
        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            navigationDidCommit()
        }

        func navigationDidCommit() {
            setInspectable(false)
            // The document that asked is gone, so its question is withdrawn.
            consentGate.cancelPending()
            withdrawEditorRequest()
            // A new document starts unlimited, so only the other case is news to it.
            if networkPath.isLimited { reportNetworkPath(isLimited: true) }
        }

        private func withdrawEditorRequest() {
            guard let editorRequestID else { return }
            self.editorRequestID = nil
            model.cancelEditorRequest(editorRequestID)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            navigationDidFinish(at: webView.url)
        }

        func navigationDidFinish(at url: URL?) {
            guard let requestedConnection, let url,
                  Self.sameOrigin(url, requestedConnection.address) else { return }
            authenticatedConnection = requestedConnection
            invalidateReadiness()
            let generation = UUID()
            readinessGeneration = generation
            readinessTask = Task { [weak self] in
                guard let self else { return }
                var consecutiveReadyChecks = 0
                for _ in 0..<self.readinessCheckLimit {
                    guard self.isCurrentReadinessAttempt(
                        generation,
                        connection: requestedConnection
                    ) else { return }
                    do {
                        let result = try await self.evaluateJavaScript(Self.readinessScript)
                        guard self.isCurrentReadinessAttempt(
                            generation,
                            connection: requestedConnection
                        ) else { return }
                        if Self.javaScriptBoolean(result) {
                            consecutiveReadyChecks += 1
                            if consecutiveReadyChecks == 2 {
                                self.state.wrappedValue = .ready
                                return
                            }
                        } else {
                            consecutiveReadyChecks = 0
                        }
                    } catch is CancellationError {
                        return
                    } catch {
                        guard self.isCurrentReadinessAttempt(
                            generation,
                            connection: requestedConnection
                        ) else { return }
                        consecutiveReadyChecks = 0
                    }
                    try? await Task.sleep(for: self.readinessCheckDelay)
                }
                guard self.isCurrentReadinessAttempt(
                    generation,
                    connection: requestedConnection
                ) else { return }
                self.state.wrappedValue = .failed(
                    "The remote app opened but did not finish starting. Try again."
                )
            }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            invalidateReadiness()
            state.wrappedValue = .failed("The remote app stopped unexpectedly. Try again.")
        }

        /// True once the web app has rendered into `#root`. `apps/web/index.html`
        /// ships a static startup frame there (`[data-startup-frame]`, the web's
        /// `STARTUP_FRAME_SELECTOR`), so a non-empty root alone is not readiness:
        /// the frame has to have been replaced by the app's own content.
        static let readinessScript = """
            (() => {
              const root = document.getElementById('root');
              return !!root && root.childElementCount > 0
                && root.querySelector('[data-startup-frame]') === null;
            })()
            """

        private func invalidateReadiness() {
            readinessTask?.cancel()
            readinessTask = nil
            readinessGeneration = UUID()
        }

        private func isCurrentReadinessAttempt(
            _ generation: UUID,
            connection: RemoteConnection
        ) -> Bool {
            !Task.isCancelled
                && readinessGeneration == generation
                && connection.hasSameAuthenticationIdentity(as: requestedConnection)
        }

        static func javaScriptBoolean(_ value: Any?) -> Bool {
            if let value = value as? Bool { return value }
            if let value = value as? NSNumber { return value.boolValue }
            return false
        }

        enum NavigationResponseDisposition: Equatable {
            case allow
            case rejectToken
        }

        static func navigationResponseDisposition(
            statusCode: Int?,
            isMainFrame: Bool
        ) -> NavigationResponseDisposition {
            statusCode == 401 && isMainFrame ? .rejectToken : .allow
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationResponse: WKNavigationResponse,
            decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
        ) {
            let statusCode = (navigationResponse.response as? HTTPURLResponse)?.statusCode
            decisionHandler(navigationResponsePolicy(
                statusCode: statusCode,
                isMainFrame: navigationResponse.isForMainFrame
            ))
        }

        func navigationResponsePolicy(
            statusCode: Int?,
            isMainFrame: Bool
        ) -> WKNavigationResponsePolicy {
            if Self.navigationResponseDisposition(
                statusCode: statusCode,
                isMainFrame: isMainFrame
            ) == .rejectToken {
                invalidateReadiness()
                state.wrappedValue = .failed("The saved gateway token was rejected.")
                return .cancel
            }
            return .allow
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            switch Self.navigationDisposition(
                for: url,
                targetFrameExists: navigationAction.targetFrame != nil,
                targetFrameIsMain: navigationAction.targetFrame?.isMainFrame == true,
                connection: requestedConnection
            ) {
            case .allow:
                decisionHandler(.allow)
            case .openExternally:
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
            case .cancel:
                decisionHandler(.cancel)
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            handleNavigationError(error)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            handleNavigationError(error)
        }

        func handleNavigationError(_ error: Error) {
            guard let message = Self.navigationFailureMessage(for: error) else { return }
            invalidateReadiness()
            state.wrappedValue = .failed(message)
        }

        static func navigationFailureMessage(for error: Error) -> String? {
            let nsError = error as NSError
            guard nsError.domain != NSURLErrorDomain || nsError.code != NSURLErrorCancelled else {
                return nil
            }
            return "The remote app could not be loaded. Check Tailscale and try again."
        }

        static func sameOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
            func effectivePort(_ url: URL) -> Int? {
                if let port = url.port { return port }
                if url.scheme?.lowercased() == "https" { return 443 }
                if url.scheme?.lowercased() == "http" { return 80 }
                return nil
            }
            return lhs.scheme?.lowercased() == rhs.scheme?.lowercased()
                && lhs.host?.lowercased() == rhs.host?.lowercased()
                && effectivePort(lhs) == effectivePort(rhs)
        }

        enum NavigationDisposition: Equatable {
            case allow
            case openExternally
            case cancel
        }

        static func navigationDisposition(
            for url: URL,
            targetFrameExists: Bool,
            targetFrameIsMain: Bool,
            connection: RemoteConnection?
        ) -> NavigationDisposition {
            guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
                return .cancel
            }
            guard targetFrameExists else { return .openExternally }
            guard targetFrameIsMain else { return .allow }
            guard let connection else { return .cancel }
            return sameOrigin(url, connection.address) ? .allow : .openExternally
        }

        static func isTrustedBridgeOrigin(
            isMainFrame: Bool,
            scheme: String,
            host: String,
            port: Int,
            connection: RemoteConnection?
        ) -> Bool {
            guard isMainFrame, let connection else { return false }
            // A sandboxed document reports an empty origin, and assigning an empty
            // scheme to `URLComponents` raises and ends the app rather than giving
            // a nil URL.
            guard !scheme.isEmpty, !host.isEmpty else { return false }
            var components = URLComponents()
            components.scheme = scheme
            components.host = host
            components.port = port > 0 ? port : nil
            guard let source = components.url else { return false }
            return sameOrigin(source, connection.address)
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if let url = navigationAction.request.url,
               Self.navigationDisposition(
                for: url,
                targetFrameExists: false,
                targetFrameIsMain: false,
                connection: requestedConnection
               ) == .openExternally {
                UIApplication.shared.open(url)
            }
            return nil
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == Self.messageHandlerName,
                  Self.isTrustedBridgeOrigin(
                    isMainFrame: message.frameInfo.isMainFrame,
                    scheme: message.frameInfo.securityOrigin.protocol,
                    host: message.frameInfo.securityOrigin.host,
                    port: message.frameInfo.securityOrigin.port,
                    connection: requestedConnection
                  ),
                  let body = message.body as? [String: Any],
                  let requestID = body["id"] as? String,
                  let action = body["action"] as? String else { return }

            Task { @MainActor in
                await handleBridgeRequest(id: requestID, action: action, body: body)
            }
        }

        func handleBridgeRequest(id requestID: String, action: String, body: [String: Any]) async {
            do {
                switch action {
                case "list":
                    try await reply(id: requestID, result: model.connectionListPayload())
                case "probe":
                    guard let connectionID = body["connectionId"] as? String else {
                        throw ConnectionBridgeError.invalidInput
                    }
                    let available = try await model.probe(connectionID: connectionID)
                    try await reply(id: requestID, result: available)
                case "connect":
                    guard let address = body["address"] as? String,
                          let token = body["token"] as? String else {
                        throw ConnectionBridgeError.invalidInput
                    }
                    let select = body["select"]
                    guard select == nil || select is Bool else {
                        throw ConnectionBridgeError.invalidInput
                    }
                    // `select: false` saves the machine without switching the command node.
                    let selects = (select as? Bool) ?? true
                    let normalizedAddress = try model.normalizedConnectAddress(
                        address: address,
                        token: token
                    )
                    if let saved = model.vault.connections.first(where: { $0.address == normalizedAddress }) {
                        try await requireConsent(.replaceToken(saved, switches: selects))
                    } else {
                        try await requireConsent(.save(address: normalizedAddress, switches: selects))
                    }
                    if selects { isSwitchingThroughBridge = true }
                    let result = try await model.connect(
                        address: address,
                        token: token,
                        select: selects
                    )
                    defer { if selects { finishBridgeSwitch() } }
                    try await reply(id: requestID, result: result)
                case "use":
                    guard let connectionID = body["connectionId"] as? String else {
                        throw ConnectionBridgeError.invalidInput
                    }
                    let target = try model.savedConnection(connectionID: connectionID)
                    if target.id == model.activeConnection?.id {
                        // The server already open needs no question because
                        // nothing changes: answer without calling `model.use`.
                        // Its network check would let this unprompted request
                        // commit after a switch the user approved meanwhile,
                        // and quietly switch back.
                        try await reply(id: requestID, result: model.connectionListPayload())
                        return
                    }
                    try await requireConsent(.switchTo(target))
                    isSwitchingThroughBridge = true
                    let result = try await model.use(connectionID: connectionID)
                    defer { finishBridgeSwitch() }
                    try await reply(id: requestID, result: result)
                case "rename":
                    // A machine has only its own name, stored on the machine.
                    // Pages from older backends may still ask to rename a saved
                    // server or send a `nickname` with `connect` and
                    // `connect-in-editor`: the nickname is ignored, never an error.
                    try await reply(id: requestID, result: model.connectionListPayload())
                case "open-editor":
                    // The user types the address and token into the native editor,
                    // which saves and opens the server itself; the page only asks.
                    if !model.isShowingConnectionEditor { model.showConnectionEditor() }
                    try await reply(id: requestID, result: true)
                case "connect-in-editor":
                    // The page names the address; the user types the token
                    // natively and the app saves it, keeping this server open.
                    // Saving there is the user's answer, so no separate
                    // question is asked.
                    let address = body["address"]
                    guard address == nil || address is NSNull || address is String else {
                        throw ConnectionBridgeError.invalidInput
                    }
                    guard !consentGate.isAsking else { throw ConnectionBridgeError.consentBusy }
                    var shownID: UUID?
                    let outcome: Result<ConnectionListPayload, Error>
                    do {
                        outcome = .success(try await model.requestConnectionInEditor(
                            address: (address as? String).flatMap { $0.isEmpty ? nil : $0 },
                            requestedBy: requestedConnection?.hostname ?? "",
                            onShow: { [weak self] id in
                                shownID = id
                                self?.editorRequestID = id
                            }
                        ))
                    } catch {
                        outcome = .failure(error)
                    }
                    // Only this call's own request: a refused second request
                    // must not forget the one still waiting.
                    if let shownID, editorRequestID == shownID { editorRequestID = nil }
                    try await reply(id: requestID, result: outcome.get())
                case "set-inspectable":
                    guard let enabled = body["enabled"] as? Bool else {
                        throw ConnectionBridgeError.invalidInput
                    }
                    setInspectable(enabled)
                    try await reply(id: requestID, result: enabled)
                case "forget":
                    guard let connectionID = body["connectionId"] as? String else {
                        throw ConnectionBridgeError.invalidInput
                    }
                    let forgotten = try? model.savedConnection(connectionID: connectionID)
                    if let forgotten { try await requireConsent(.forget(forgotten)) }
                    let result = try model.forget(connectionID: connectionID)
                    if let forgotten { endSession(of: forgotten) }
                    try await reply(id: requestID, result: result)
                default:
                    throw ConnectionBridgeError.unsupportedAction
                }
            } catch {
                isSwitchingThroughBridge = false
                await reply(id: requestID, error: error.localizedDescription)
            }
        }

        private func requireConsent(_ request: BridgeConsentRequest) async throws {
            switch await consentGate.ask(request) {
            case .approved: return
            case .declined: throw ConnectionBridgeError.declined
            case .timedOut: throw ConnectionBridgeError.consentTimedOut
            case .busy: throw ConnectionBridgeError.consentBusy
            }
        }

        /// Runs once a server is already forgotten, and nothing waits for it, so a
        /// slow or failed logout cannot hold up or change that. It also outlives
        /// `teardown`, because forgetting the last server dismantles this web view.
        private func endSession(of connection: RemoteConnection) {
            if connection.id == requestedConnection?.id {
                authenticationTask?.cancel()
                authenticationGeneration = UUID()
                requestedConnection = nil
            }
            guard let dataStore = webView?.configuration.websiteDataStore else { return }
            let previous = cookieMutationTask
            let logoutSender = self.logoutSender
            let hasSibling = model.vault.connections.contains {
                $0.hostname.lowercased() == connection.hostname.lowercased()
            }
            var logoutCookies: [HTTPCookie] = []
            let deletion = Task {
                // WKHTTPCookieStore alone does not retain its nonpersistent jar
                // when SwiftUI releases the last WKWebView.
                defer { withExtendedLifetime(dataStore) {} }
                let cookieStore = dataStore.httpCookieStore
                await previous?.value
                let cookies = await cookieStore.allCookies().filter {
                    Self.cookie($0, belongsToHostOf: connection.address)
                }
                for cookie in cookies {
                    let key = Self.cookieKey(cookie)
                    let issuer = self.issuedCookies[key]
                    let knownIssuer = issuer.map { $0.cookie.value == cookie.value } == true
                    let belongsToForgotten = knownIssuer && issuer.map {
                        Self.sameOrigin($0.address, connection.address)
                    } == true
                    // Preserve a known sibling's cookie, even after it was removed
                    // from the saved list. Unknown cookies may be removed only
                    // when no saved sibling needs them, and are never sent out.
                    guard belongsToForgotten || (!knownIssuer && !hasSibling) else { continue }
                    await cookieStore.deleteCookie(cookie)
                    self.issuedCookies.removeValue(forKey: key)
                    if belongsToForgotten && cookie.name == GatewayLogoutClient.sessionCookieName {
                        logoutCookies.append(cookie)
                    }
                }
            }
            cookieMutationTask = deletion
            // The next web view clears and signs in to the same store.
            interfaceCache?.cache.finish(deletion)
            sessionEndTask = Task {
                await deletion.value
                for cookie in logoutCookies {
                    await logoutSender.logOut(address: connection.address, sessionCookie: cookie)
                }
            }
        }

        static func cookie(_ cookie: HTTPCookie, belongsToHostOf address: URL) -> Bool {
            guard let host = address.host(percentEncoded: false)?.lowercased() else { return false }
            let domain = cookie.domain.lowercased()
            return (domain.hasPrefix(".") ? String(domain.dropFirst()) : domain) == host
        }

        private func finishBridgeSwitch() {
            isSwitchingThroughBridge = false
            if let activeConnection = model.activeConnection {
                if let authenticationStarter {
                    authenticationStarter(activeConnection)
                } else {
                    authenticate(activeConnection)
                }
            }
        }

        private func reply<T: Encodable>(id: String, result: T) async throws {
            let value = try jsonLiteral(result)
            let idLiteral = try jsonLiteral(id)
            _ = try await evaluateJavaScript(
                "window.__orkestratorNativeConnectionReply(\(idLiteral), true, \(value))"
            )
        }

        private func reply(id: String, error: String) async {
            guard let idLiteral = try? jsonLiteral(id),
                  let errorLiteral = try? jsonLiteral(error) else { return }
            _ = try? await evaluateJavaScript(
                "window.__orkestratorNativeConnectionReply(\(idLiteral), false, \(errorLiteral))"
            )
        }

        private func evaluateJavaScript(_ script: String) async throws -> Any? {
            if let javaScriptEvaluator {
                return try await javaScriptEvaluator(script)
            }
            return try await webView?.evaluateJavaScript(script)
        }

        func jsonLiteral<T: Encodable>(_ value: T) throws -> String {
            let data: Data
            do {
                data = try JSONEncoder().encode(value)
            } catch {
                throw ConnectionBridgeError.encodingFailed
            }
            guard let json = String(data: data, encoding: .utf8) else {
                throw ConnectionBridgeError.encodingFailed
            }
            return json
        }
    }
}

enum NativeGatewayLoginError: LocalizedError, Equatable {
    case timedOut
    case untrustedConnection
    case secureConnectionFailed
    case unreachable
    case rejectedToken
    case originRejected
    case invalidResponse
    /// The login was accepted (303) but set no session cookie this app knows.
    case unrecognizedSession
    case httpFailure(Int)

    /// The failure screen's title when it should not read "Remote machine unavailable".
    var failureTitle: String? {
        switch self {
        case .unrecognizedSession: return "Update this app"
        default: return nil
        }
    }

    var errorDescription: String? {
        switch self {
        case .timedOut: return "The remote machine did not respond within 20 seconds."
        case .untrustedConnection: return "The server’s HTTPS certificate could not be trusted."
        case .secureConnectionFailed: return "A secure connection could not be established. Check that Tailscale is connected and Tailscale DNS is enabled on this device."
        case .unreachable: return "The remote machine could not be reached. Check Tailscale and try again."
        case .rejectedToken: return "The saved gateway token was rejected."
        case .originRejected: return "The remote machine rejected the native login request."
        case .invalidResponse: return "The remote machine returned an invalid login response."
        case .unrecognizedSession: return "This app is likely out of date for this server: the server accepted the sign-in but answered with a web session this version does not recognise. Update the app and try again."
        case .httpFailure(let status): return "The secure login failed with HTTP \(status)."
        }
    }
}

enum ConnectionBridgeError: LocalizedError {
    case invalidInput
    case unsupportedAction
    case encodingFailed
    case declined
    case consentTimedOut
    case consentBusy

    var errorDescription: String? {
        switch self {
        case .invalidInput: return "The connection details were incomplete."
        case .unsupportedAction: return "That connection action is not supported."
        case .encodingFailed: return "The saved connections could not be encoded."
        case .declined: return "Nothing was changed: the request was declined in the app."
        case .consentTimedOut: return "Nothing was changed: the request was not answered in the app in time."
        case .consentBusy: return "Another request is waiting for an answer in the app."
        }
    }
}
