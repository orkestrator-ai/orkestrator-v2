import Foundation

/// The files of the persistent web store, cleaned before WebKit opens them.
///
/// WebKit can clear cookies and page storage by type, but keeps some data (a
/// media cache, tracking statistics) with the HTTP cache or under no public
/// type. So this works from an allowlist instead: everything except the HTTP
/// cache is deleted, and inside it every record that is not a hashed interface
/// file. WebKit does not document this layout, so whatever is not recognised is
/// deleted, and a store that cannot be cleaned is not used.
struct InterfaceStoreFiles {
    /// About four complete interface builds.
    static let sizeLimit = 96 * 1024 * 1024
    private static let cacheDirectory = "NetworkCache"

    let identifier: UUID
    /// Every directory WebKit may keep identified stores in. A device's container
    /// omits the bundle identifier that the simulator's path has.
    let storeRoots: [URL]
    var sizeLimit = Self.sizeLimit

    static func production(identifier: UUID) -> InterfaceStoreFiles {
        let webKit = URL.libraryDirectory.appending(path: "WebKit")
        return InterfaceStoreFiles(
            identifier: identifier,
            storeRoots: [webKit, webKit.appending(path: Bundle.main.bundleIdentifier ?? "none")]
                .map { $0.appending(path: "WebsiteDataStore") }
        )
    }

    private var fileManager: FileManager { .default }

    /// Existing directories of this store.
    var directories: [URL] {
        storeRoots.flatMap { root in
            ((try? children(of: root)) ?? []).filter {
                $0.lastPathComponent.caseInsensitiveCompare(identifier.uuidString) == .orderedSame
            }
        }
    }

    /// Leaves only hashed interface files of `origins` (of any HTTPS origin when
    /// nil, because the saved servers could not be read). Call it only while no
    /// web view uses the store. False when private data may be left behind.
    func clean(keeping origins: Set<String>?) -> Bool {
        directories.allSatisfy { directory in
            do {
                for child in try children(of: directory)
                where child.lastPathComponent != Self.cacheDirectory {
                    try fileManager.removeItem(at: child)
                }
                try cleanCache(in: directory) { origins?.contains($0) ?? true }
                let cache = directory.appending(path: Self.cacheDirectory)
                if size(of: cache) > sizeLimit { try fileManager.removeItem(at: cache) }
                excludeFromBackup(directory)
                return true
            } catch {
                try? fileManager.removeItem(at: directory)
                return !fileManager.fileExists(atPath: directory.path)
            }
        }
    }

    /// Deletes one server's files. Safe while WebKit is running: its cache
    /// treats a missing record as a miss. False when they may still be there.
    func remove(origin: String) -> Bool {
        directories.allSatisfy { directory in
            (try? cleanCache(in: directory) { $0 != origin }) != nil
        }
    }

    /// The store holds page storage while the app runs, which must not reach a
    /// device backup.
    func excludeFromBackup() {
        directories.forEach(excludeFromBackup)
    }

    private func excludeFromBackup(_ directory: URL) {
        var directory = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? directory.setResourceValues(values)
    }

    /// `NetworkCache/Version N/{Records/<partition>/<type>/<hash>[-blob], Blobs, salt}`.
    private func cleanCache(in directory: URL, keep: (String) -> Bool) throws {
        let cache = directory.appending(path: Self.cacheDirectory)
        guard fileManager.fileExists(atPath: cache.path) else { return }
        for version in try children(of: cache) {
            guard version.lastPathComponent.hasPrefix("Version "), isDirectory(version) else {
                try removeIfPresent(version)
                continue
            }
            for item in try children(of: version) {
                switch item.lastPathComponent {
                case "salt", "Blobs": continue
                case "Records": try cleanRecords(in: item, keep: keep)
                default: try removeIfPresent(item)
                }
            }
            // A blob's body is linked from its record; one link left is an orphan.
            let blobs = version.appending(path: "Blobs")
            guard fileManager.fileExists(atPath: blobs.path) else { continue }
            for blob in try children(of: blobs) where linkCount(of: blob) < 2 {
                try removeIfPresent(blob)
            }
        }
    }

    private func cleanRecords(in records: URL, keep: (String) -> Bool) throws {
        for partition in try children(of: records) {
            guard isDirectory(partition) else {
                try removeIfPresent(partition)
                continue
            }
            for type in try children(of: partition) {
                guard isDirectory(type) else {
                    try removeIfPresent(type)
                    continue
                }
                let files = try children(of: type)
                var kept = Set<String>()
                for file in files where !file.lastPathComponent.hasSuffix("-blob") {
                    if let url = Self.recordURL(at: file),
                       let origin = InterfaceFile.origin(ofFile: url), keep(origin) {
                        kept.insert(file.lastPathComponent)
                    } else {
                        try removeIfPresent(file)
                    }
                }
                for file in files where file.lastPathComponent.hasSuffix("-blob") {
                    if !kept.contains(String(file.lastPathComponent.dropLast("-blob".count))) {
                        try removeIfPresent(file)
                    }
                }
            }
        }
    }

    /// The URL a cache record was stored under, or nil when the file is not a
    /// `Resource` record this app can read. A record starts with its version and
    /// then its key: the partition, the type and the URL, each a byte count, a
    /// flag for one-byte characters and the characters.
    static func recordURL(at file: URL) -> String? {
        guard let handle = try? FileHandle(forReadingFrom: file) else { return nil }
        defer { try? handle.close() }
        guard let header = try? handle.read(upToCount: 4096) else { return nil }
        var offset = 4
        func string() -> String? {
            guard header.count >= offset + 5 else { return nil }
            let bytes = [UInt8](header[offset..<(offset + 5)])
            let count = bytes[0..<4].reversed().reduce(0) { $0 << 8 | Int($1) }
            guard bytes[4] == 1, count <= header.count - offset - 5 else { return nil }
            defer { offset += 5 + count }
            return String(data: header[(offset + 5)..<(offset + 5 + count)], encoding: .ascii)
        }
        guard string() != nil, string() == "Resource" else { return nil }
        return string()
    }

    private func children(of directory: URL) throws -> [URL] {
        guard fileManager.fileExists(atPath: directory.path) else { return [] }
        return try fileManager.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
    }

    private func isDirectory(_ url: URL) -> Bool {
        (try? url.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory == true
    }

    /// WebKit may delete a file itself while `remove(origin:)` runs.
    private func removeIfPresent(_ url: URL) throws {
        do {
            try fileManager.removeItem(at: url)
        } catch CocoaError.fileNoSuchFile {}
    }

    private func linkCount(of url: URL) -> Int {
        let attributes = try? fileManager.attributesOfItem(atPath: url.path)
        return (attributes?[.referenceCount] as? NSNumber)?.intValue ?? 0
    }

    /// Bytes on disk; a blob and its record are two links to one file.
    private func size(of directory: URL) -> Int {
        let enumerator = fileManager.enumerator(at: directory, includingPropertiesForKeys: nil)
        var total = 0
        while let file = enumerator?.nextObject() as? URL {
            guard !file.lastPathComponent.hasSuffix("-blob") else { continue }
            total += (try? file.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
        }
        return total
    }
}
