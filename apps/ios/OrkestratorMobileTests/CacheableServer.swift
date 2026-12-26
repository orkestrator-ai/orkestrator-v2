import Foundation
import Network
import Security
import WebKit
import XCTest
@testable import OrkestratorMobile

/// An HTTPS server on loopback for `InterfaceCacheTests`. Every answer is
/// cacheable, so only the rules can keep one out of WebKit's cache.
final class CacheableServer: @unchecked Sendable {
    static let requestLimit = 65_536

    private let listener: NWListener
    private let queue = DispatchQueue(label: "dev.orkestrator.mobile.tests.cacheable-server")
    private var bodies: [String: (type: String, body: String)] = [:]
    private var received: [(path: String, isNoStore: Bool)] = []
    private var rejected = 0

    init(port: NWEndpoint.Port = .any) throws {
        let tls = NWProtocolTLS.Options()
        sec_protocol_options_set_local_identity(tls.securityProtocolOptions, try Self.identity())
        listener = try NWListener(using: NWParameters(tls: tls), on: port)
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            connection.start(queue: queue)
            receive(from: connection, after: Data())
        }
    }

    /// TCP may split a request anywhere, so it is read up to its blank line.
    private func receive(from connection: NWConnection, after earlier: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: Self.requestLimit) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            let request = earlier + (data ?? Data())
            if let end = request.firstRange(of: Data("\r\n\r\n".utf8)) {
                answer(String(decoding: request[..<end.lowerBound], as: UTF8.self), on: connection)
            } else if isComplete || error != nil || request.count >= Self.requestLimit {
                // A connection opened ahead of use and closed unused asked nothing.
                if !request.isEmpty { rejected += 1 }
                connection.cancel()
            } else {
                receive(from: connection, after: request)
            }
        }
    }

    private func answer(_ request: String, on connection: NWConnection) {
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

    /// The server's origin, once it listens. Throws when it cannot, or has not
    /// within `limit`.
    func start(limit: Duration = .seconds(10)) async throws -> String {
        let listener = listener
        let ready = AsyncThrowingStream<UInt16, Error> { continuation in
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if let port = listener.port?.rawValue { continuation.yield(port) }
                    continuation.finish()
                // `waiting` too: a test cannot wait for a port to become free.
                case .failed(let error), .waiting(let error):
                    continuation.finish(throwing: error)
                case .cancelled:
                    continuation.finish(throwing: CancellationError())
                default:
                    break
                }
            }
            listener.start(queue: queue)
        }
        let timeout = Task {
            try await Task.sleep(for: limit)
            listener.cancel()
        }
        defer { timeout.cancel() }
        do {
            for try await port in ready { return "https://127.0.0.1:\(port)" }
        } catch {
            stop()
            throw error
        }
        throw TestFailure.expected
    }

    func serve(_ path: String, type: String, _ body: String) {
        queue.sync { bodies[path] = (type, body) }
    }

    /// Each requested path, and whether every request for it said `no-store`.
    var noStoreByPath: [String: Bool] {
        queue.sync { received.reduce(into: [:]) { $0[$1.path] = ($0[$1.path] ?? true) && $1.isNoStore } }
    }

    /// Requests that ended, or grew too long, before their blank line.
    var rejectedRequests: Int { queue.sync { rejected } }

    func count(of path: String) -> Int { queue.sync { received.filter { $0.path == path }.count } }

    func stop() { queue.sync { listener.newConnectionHandler = nil; listener.cancel() } }

    /// A self-signed certificate for 127.0.0.1, made for this file. Nothing else
    /// uses or trusts it.
    private static func identity() throws -> sec_identity_t {
        let archive = """
        MIIDWgIBAzCCAyAGCSqGSIb3DQEHAaCCAxEEggMNMIIDCTCCAf8GCSqGSIb3DQEHBqCCAfAwggHsAgEAMIIB5QYJKoZIhvcNAQcB
        MBwGCiqGSIb3DQEMAQYwDgQI4T6yNLfZUeUCAggAgIIBuFOPlPY79dYko6i+ou/2DhFlKCs7IFa8WEkAI9W5d9CxrOF8o53k+UhN
        kkJ8wifolwbcKoKVPZFrWeOiJURhLovi9RGgMdUPsa6AFJY/SJ0m+7jksKAXEYuTi7s9gbfDZggEnVAqN7H83OMhD2lLwzr83lWI
        vIlfJ28jdJPx3AI5p3+JpOJzX0ZTcSj1P6dXbhF2Cgm2NhwFWhT0HP6w1INiMwipj47/IozoGQI7lTkWF1XoHhnsnk/UBQYEhmM0
        XuTz4gJFV7o4T8RhEVDeVZjhtFMopoH3PPonI6fStRMfdcsQQCgiVKNis8FwibDyJel9bZ0qKTlp5n47HBl0YDo2BHwo5qF+sr9j
        7sgSu5St32ndX/58Vycq9RqbIeKVmtirJivoDKK3VqGqPxLzReO9SrykX22hFycTiEHluDMJOpnVlZBiO3Z70zVSu2ZRZN9Nmb/i
        IKkDAK4ozeTAIfV7tHMmGIEzT48C9IH7M1HAx05ke/61bKHeqmpZ1FddlCeYFpkodUay8CdWgGN6Ob4fIq4an8QH/pESV5H6lagg
        5DySV+ppmioVTwYhmmf/6E5VkAoekZKaMIIBAgYJKoZIhvcNAQcBoIH0BIHxMIHuMIHrBgsqhkiG9w0BDAoBAqCBtDCBsTAcBgoq
        hkiG9w0BDAEDMA4ECKwFzI/2EP/UAgIIAASBkG+2ypk4yuGrsZ/bVGdvzSrw7EACOEKVUTKPHRT1NjF/EyRPGj3k3iZ/3wnNzvug
        W0t4ipR+a9Mu1ntSv5+oU8xAAM1P/7wrUlFpJO2rj7giVCvLCfIjKHGA79hto/Uv78hdNjYCG3ykj0+vqaaVgJmXUy4oEATHt2GC
        Ie6kZv7TUC8xiPpVOWw3lXCuWEs0qzElMCMGCSqGSIb3DQEJFTEWBBSAiX4vZBGxRHBFB/oTV3n3EPMwNzAxMCEwCQYFKw4DAhoF
        AAQUO6E6kRqs2qW2eDBaefpilYaDX3kECEyIzFouf8Y7AgIIAA==
        """
        let data = try XCTUnwrap(Data(base64Encoded: archive, options: .ignoreUnknownCharacters))
        var items: CFArray?
        let status = SecPKCS12Import(
            data as CFData, [kSecImportExportPassphrase as String: "test"] as CFDictionary, &items
        )
        guard status == errSecSuccess,
              let item = (items as? [[String: Any]])?.first,
              let identity = item[kSecImportItemIdentity as String] else { throw TestFailure.expected }
        // The key's value is always a SecIdentity.
        return try XCTUnwrap(sec_identity_create(identity as! SecIdentity))
    }
}

/// Accepts the certificate of a `CacheableServer`, and of nothing off loopback.
final class LoopbackTrust: NSObject, WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.host == "127.0.0.1",
              let trust = challenge.protectionSpace.serverTrust else {
            return completionHandler(.performDefaultHandling, nil)
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
}

final class CacheableServerTests: XCTestCase {
    func testAServerThatCannotListenFailsRatherThanWaiting() async throws {
        let first = try CacheableServer()
        defer { first.stop() }
        let origin = try await first.start()
        let port = try XCTUnwrap(URL(string: origin)?.port.flatMap { NWEndpoint.Port(rawValue: UInt16($0)) })
        let second = try CacheableServer(port: port)
        let started = ContinuousClock.now
        do {
            _ = try await second.start()
            XCTFail("The port is taken")
        } catch {}
        XCTAssertLessThan(ContinuousClock.now - started, .seconds(5))
    }

    func testARequestSentInPiecesIsReadWhole() async throws {
        let server = try CacheableServer()
        defer { server.stop() }
        let origin = try await server.start()
        let address = try XCTUnwrap(URL(string: origin))
        let whole = try connect(to: address)
        try await send("GET /assets/app-", on: whole)
        try await Task.sleep(for: .milliseconds(100))
        try await send("12345678.js HTTP/1.1\r\nHost: x\r\n", on: whole)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(server.noStoreByPath, [:])
        try await send("Cache-Control: no-store\r\n\r\n", on: whole)
        for _ in 0..<100 where server.noStoreByPath.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(server.noStoreByPath, ["/assets/app-12345678.js": true])
        XCTAssertEqual(server.count(of: "/assets/app-12345678.js"), 1)
        whole.cancel()

        let cut = try connect(to: address)
        try await send("GET /cut HTTP/1.1\r\n", on: cut)
        try await Task.sleep(for: .milliseconds(100))
        cut.cancel()
        for _ in 0..<100 where server.rejectedRequests == 0 { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(server.rejectedRequests, 1)
        XCTAssertEqual(server.count(of: "/cut"), 0)
    }

    private func connect(to address: URL) throws -> NWConnection {
        let tls = NWProtocolTLS.Options()
        sec_protocol_options_set_verify_block(tls.securityProtocolOptions, { _, _, accept in accept(true) }, .main)
        let port = try XCTUnwrap(address.port.flatMap { NWEndpoint.Port(rawValue: UInt16($0)) })
        let connection = NWConnection(host: "127.0.0.1", port: port, using: NWParameters(tls: tls))
        connection.start(queue: .main)
        return connection
    }

    private func send(_ text: String, on connection: NWConnection) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.send(content: Data(text.utf8), completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            })
        }
    }
}
