import Foundation

/// A saved server. Records written by earlier versions may also hold a
/// `nickname`: decoding ignores it, and the next save leaves it out.
struct RemoteConnection: Codable, Equatable, Identifiable, Sendable {
    let id: UUID
    var address: URL
    var token: String
    var lastConnectedAt: Date

    /// What native screens call the server. The machine's own name is only known
    /// to the page, so it is never stored or shown here.
    var hostname: String {
        address.host(percentEncoded: false) ?? address.absoluteString
    }

    /// Metadata changes must not restart authentication or invalidate in-flight work.
    func hasSameAuthenticationIdentity(as other: RemoteConnection?) -> Bool {
        guard let other else { return false }
        return id == other.id && address == other.address && token == other.token
    }
}

struct ConnectionVault: Codable, Equatable, Sendable {
    var activeConnectionID: UUID?
    var connections: [RemoteConnection]

    static let empty = ConnectionVault(activeConnectionID: nil, connections: [])

    var activeConnection: RemoteConnection? {
        guard let activeConnectionID else { return nil }
        return connections.first { $0.id == activeConnectionID }
    }
}

struct ConnectionListPayload: Encodable, Sendable {
    struct Summary: Encodable, Sendable {
        let id: String
        let name: String
        let address: String
        let kind = "remote"
        let active: Bool
        let requiresToken = false
        let lastConnectedAt: String
    }

    let activeConnectionId: String
    let connections: [Summary]
    let credentialStorage = "secure"
}
