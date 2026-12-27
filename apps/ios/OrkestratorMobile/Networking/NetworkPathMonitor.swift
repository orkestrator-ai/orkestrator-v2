import Foundation
import Network

/// Whether the device is on cellular, a personal hotspot or Low Data Mode, where
/// the page should not fetch code ahead of use.
@MainActor
final class NetworkPathMonitor: ObservableObject {
    static let shared = NetworkPathMonitor()

    @Published private(set) var isLimited: Bool
    private let monitor: NWPathMonitor?

    private init() {
        let monitor = NWPathMonitor()
        isLimited = false
        self.monitor = monitor
        monitor.pathUpdateHandler = { [weak self] path in
            let isLimited = path.isExpensive || path.isConstrained
            Task { @MainActor in self?.update(isLimited: isLimited) }
        }
        monitor.start(queue: DispatchQueue(label: "dev.orkestrator.mobile.network-path"))
    }

    /// A path that changes only through `update`, for tests.
    init(isLimited: Bool) {
        self.isLimited = isLimited
        monitor = nil
    }

    func update(isLimited: Bool) {
        guard self.isLimited != isLimited else { return }
        self.isLimited = isLimited
    }
}
