import Foundation

/// Which URLs are the app's own hashed interface files, the only web content
/// that may stay on the device between launches. The gateway's rule is
/// `isImmutableHashedAsset`: under `/assets/`, with a content hash in the name.
enum InterfaceFile {
    private static let nameCharacter = "[A-Za-z0-9_.-]"
    private static let hashCharacter = "[A-Za-z0-9_-]"

    /// The path after an origin. WebKit's rule compiler has no `{8,}`, so the
    /// eight hash characters are written out.
    static let pathPattern = "/assets/" + nameCharacter + "*-"
        + String(repeating: hashCharacter, count: 8) + hashCharacter + "*\\.[a-z0-9]+"

    /// `scheme://host[:port]` as WebKit writes it in a URL: lower case, without
    /// the default port. Nil for anything but HTTPS.
    static func origin(of url: URL) -> String? {
        guard url.scheme?.lowercased() == "https",
              let host = url.host(percentEncoded: true)?.lowercased(), !host.isEmpty else { return nil }
        let name = host.contains(":") ? "[\(host)]" : host
        guard let port = url.port, port != 443 else { return "https://\(name)" }
        return "https://\(name):\(port)"
    }

    /// The origin of `url` when it names a hashed interface file, else nil. A
    /// query, a fragment or another path is not one.
    static func origin(ofFile url: String) -> String? {
        guard url.range(of: "^https://[^/?#]+\(pathPattern)$", options: .regularExpression) != nil,
              let parsed = URL(string: url) else { return nil }
        return origin(of: parsed)
    }

    /// `text` for use in a rule's pattern. Only what an origin can hold.
    static func escapedForPattern(_ text: String) -> String {
        text.replacingOccurrences(of: ".", with: "\\.")
            .replacingOccurrences(of: "[", with: "\\[")
            .replacingOccurrences(of: "]", with: "\\]")
    }
}
