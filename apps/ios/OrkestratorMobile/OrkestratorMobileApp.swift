import SwiftUI

@main
struct OrkestratorMobileApp: App {
    @StateObject private var connectionModel: ConnectionModel

    init() {
        let model = ConnectionModel()
        // Before any web view exists, so no process has the store's files open.
        InterfaceCache.shared.cleanForLaunch(savedAddresses: model.readSavedAddresses)
        _connectionModel = StateObject(wrappedValue: model)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(connectionModel)
                .preferredColorScheme(.dark)
        }
    }
}
