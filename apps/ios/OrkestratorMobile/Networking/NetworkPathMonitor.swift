import Foundation
import Network

/// Whether the device is on cellular, a personal hotspot or Low Data Mode, where
/// the page should not fetch code ahead of use.
@MainActor
final class NetworkPathMonitor: ObservableObject {
    static let shared = NetworkPathMonitor()

    @Published private(set) var isLimited = false
    private let monitor = NWPathMonitor()

    private init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let isLimited = path.isExpensive || path.isConstrained
            Task { @MainActor in
                guard let self, self.isLimited != isLimited else { return }
                self.isLimited = isLimited
            }
        }
        monitor.start(queue: DispatchQueue(label: "dev.orkestrator.mobile.network-path"))
    }
}
