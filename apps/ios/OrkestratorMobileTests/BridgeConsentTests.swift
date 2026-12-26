import SwiftUI
import WebKit
import XCTest
@testable import OrkestratorMobile

/// Stands in for the native alert. `.wait` holds the question until the test
/// answers it, or until the gate withdraws it.
@MainActor
final class ScriptedConsentPresenter: BridgeConsentPresenting {
    enum Behaviour {
        case approve
        case decline
        case cannotShow
        case wait
    }

    var behaviour: Behaviour
    private(set) var requests: [BridgeConsentRequest] = []
    private(set) var withdrawals = 0
    private var heldAnswer: (@MainActor (Bool) -> Void)?

    init(_ behaviour: Behaviour) {
        self.behaviour = behaviour
    }

    var isShowing: Bool { heldAnswer != nil }

    func present(
        _ request: BridgeConsentRequest,
        answer: @escaping @MainActor (Bool) -> Void
    ) -> (() -> Void)? {
        requests.append(request)
        switch behaviour {
        case .approve:
            answer(true)
            return {}
        case .decline:
            answer(false)
            return {}
        case .cannotShow:
            return nil
        case .wait:
            heldAnswer = answer
            return { [weak self] in
                self?.withdrawals += 1
                self?.heldAnswer = nil
            }
        }
    }

    /// Answers as the user would; does nothing once the question is gone.
    func answer(_ approved: Bool) {
        let answer = heldAnswer
        heldAnswer = nil
        answer?(approved)
    }
}

/// To-do 5600 (retired): a page changes the saved servers only after the user agrees
/// natively, and a token for another server is typed into the native editor.
@MainActor
final class BridgeConsentTests: XCTestCase {
    private let first = connection(address: "https://desk.example", token: "gateway-token-first-1")
    private let second = connection(address: "https://studio.example", token: "gateway-token-second-2")

    private struct Harness {
        let coordinator: RemoteWebView.Coordinator
        let model: ConnectionModel
        let store: MemoryCredentialStore
        let validator: MockValidator
        let presenter: ScriptedConsentPresenter
        let scripts: () -> [String]
    }

    private func makeHarness(_ behaviour: ScriptedConsentPresenter.Behaviour) -> Harness {
        let store = MemoryCredentialStore(
            vault: ConnectionVault(activeConnectionID: first.id, connections: [first, second])
        )
        let validator = MockValidator()
        let model = ConnectionModel(credentialStore: store, validator: validator)
        let coordinator = RemoteWebView.Coordinator(
            model: model,
            state: Binding(get: { .ready }, set: { _ in })
        )
        let presenter = ScriptedConsentPresenter(behaviour)
        coordinator.consentGate.presenter = presenter
        coordinator.authenticationStarter = { [weak coordinator] connection in
            coordinator?.beginAuthenticationState(for: connection)
        }
        coordinator.beginAuthenticationState(for: first)
        var scripts: [String] = []
        coordinator.javaScriptEvaluator = {
            scripts.append($0)
            return nil
        }
        return Harness(
            coordinator: coordinator,
            model: model,
            store: store,
            validator: validator,
            presenter: presenter,
            scripts: { scripts }
        )
    }

    private func refusal(_ id: String, _ error: ConnectionBridgeError) -> String {
        "window.__orkestratorNativeConnectionReply(\"\(id)\", false, \"\(error.errorDescription!)\")"
    }

    // MARK: The gate

    func testTheGateReturnsTheUsersAnswer() async {
        let approving = BridgeConsentGate(presenter: ScriptedConsentPresenter(.approve))
        let approved = await approving.ask(.forget(first))
        XCTAssertEqual(approved, .approved)

        let declining = BridgeConsentGate(presenter: ScriptedConsentPresenter(.decline))
        let declined = await declining.ask(.forget(first))
        XCTAssertEqual(declined, .declined)
        XCTAssertFalse(declining.isAsking)
    }

    func testAPromptThatCannotBeShownRefuses() async {
        let presenter = ScriptedConsentPresenter(.cannotShow)
        let gate = BridgeConsentGate(presenter: presenter)
        let outcome = await gate.ask(.switchTo(second))
        XCTAssertEqual(outcome, .declined)
        XCTAssertEqual(presenter.requests, [.switchTo(second)])
        XCTAssertFalse(gate.isAsking)
    }

    func testAnUnansweredPromptTimesOutAsARefusalAndIsWithdrawn() async {
        let presenter = ScriptedConsentPresenter(.wait)
        let gate = BridgeConsentGate(presenter: presenter, timeout: .milliseconds(50))
        let outcome = await gate.ask(.forget(first))
        XCTAssertEqual(outcome, .timedOut)
        XCTAssertEqual(presenter.withdrawals, 1)
        XCTAssertFalse(presenter.isShowing)
        XCTAssertFalse(gate.isAsking)
        // A tap that lands after the timeout changes nothing.
        presenter.answer(true)
        XCTAssertFalse(gate.isAsking)
    }

    func testASecondRequestIsRefusedWhileOneIsWaiting() async {
        let presenter = ScriptedConsentPresenter(.wait)
        let gate = BridgeConsentGate(presenter: presenter)
        let waiting = Task { await gate.ask(.forget(first)) }
        while !presenter.isShowing { await Task.yield() }

        let secondOutcome = await gate.ask(.forget(second))
        XCTAssertEqual(secondOutcome, .busy)
        XCTAssertEqual(presenter.requests, [.forget(first)])

        presenter.answer(true)
        let firstOutcome = await waiting.value
        XCTAssertEqual(firstOutcome, .approved)
        XCTAssertFalse(gate.isAsking)
    }

    func testCancellingRefusesAndWithdrawsTheWaitingPrompt() async {
        let presenter = ScriptedConsentPresenter(.wait)
        let gate = BridgeConsentGate(presenter: presenter)
        let waiting = Task { await gate.ask(.save(address: URL(string: "https://new.example")!, switches: true)) }
        while !presenter.isShowing { await Task.yield() }

        gate.cancelPending()
        let outcome = await waiting.value
        XCTAssertEqual(outcome, .declined)
        XCTAssertEqual(presenter.withdrawals, 1)
        gate.cancelPending()
        XCTAssertEqual(presenter.withdrawals, 1)
    }

    func testThePromptNamesTheAddressAndMarksOnlyForgetAsDestructive() {
        let forget = BridgeConsentRequest.forget(second)
        XCTAssertTrue(forget.message.contains("remove https://studio.example and its token"))
        XCTAssertEqual(forget.confirmTitle, "Forget")
        XCTAssertTrue(forget.isDestructive)

        let save = BridgeConsentRequest.save(address: URL(string: "https://new.example")!, switches: false)
        XCTAssertTrue(save.message.contains("save https://new.example."))
        XCTAssertEqual(save.confirmTitle, "Save")
        XCTAssertFalse(save.isDestructive)

        let replace = BridgeConsentRequest.replaceToken(first, switches: true)
        XCTAssertTrue(replace.message.contains("https://desk.example, and open it"))
        XCTAssertFalse(replace.isDestructive)
        XCTAssertFalse(BridgeConsentRequest.switchTo(second).isDestructive)
    }

    // MARK: The bridge

    func testADeclinedConnectSavesNothingAndContactsNoServer() async {
        let harness = makeHarness(.decline)
        await harness.coordinator.handleBridgeRequest(
            id: "connect-id",
            action: "connect",
            body: ["address": "NEW.example", "token": "gateway-token-new-123"]
        )
        XCTAssertEqual(
            harness.presenter.requests,
            [.save(address: URL(string: "https://new.example")!, switches: true)]
        )
        XCTAssertTrue(harness.validator.checks.isEmpty)
        XCTAssertTrue(harness.store.savedVaults.isEmpty)
        XCTAssertEqual(harness.model.vault.connections, [first, second])
        XCTAssertFalse(harness.coordinator.isSwitchingThroughBridge)
        XCTAssertEqual(harness.scripts().last, refusal("connect-id", .declined))
    }

    func testConnectToASavedAddressAsksToReplaceItsToken() async {
        let harness = makeHarness(.approve)
        await harness.coordinator.handleBridgeRequest(
            id: "connect-id",
            action: "connect",
            body: ["address": "https://studio.example", "token": "gateway-token-new-123", "select": false]
        )
        XCTAssertEqual(harness.presenter.requests, [.replaceToken(second, switches: false)])
        XCTAssertEqual(
            harness.model.vault.connections.first { $0.id == second.id }?.token,
            "gateway-token-new-123"
        )
        XCTAssertEqual(harness.model.activeConnection?.id, first.id)
        XCTAssertTrue(try XCTUnwrap(harness.scripts().last).contains(#""connect-id", true"#))
    }

    func testAMalformedConnectIsRefusedWithoutAsking() async {
        let harness = makeHarness(.approve)
        await harness.coordinator.handleBridgeRequest(
            id: "short-id",
            action: "connect",
            body: ["address": "https://new.example", "token": "short"]
        )
        await harness.coordinator.handleBridgeRequest(
            id: "http-id",
            action: "connect",
            body: ["address": "http://new.example", "token": "gateway-token-new-123"]
        )
        XCTAssertTrue(harness.presenter.requests.isEmpty)
        XCTAssertTrue(try XCTUnwrap(harness.scripts().first).contains(#""short-id", false"#))
        XCTAssertTrue(try XCTUnwrap(harness.scripts().last).contains(#""http-id", false"#))
    }

    func testADeclinedSwitchKeepsTheCurrentServer() async {
        let harness = makeHarness(.decline)
        await harness.coordinator.handleBridgeRequest(
            id: "use-id",
            action: "use",
            body: ["connectionId": second.id.uuidString]
        )
        XCTAssertEqual(harness.presenter.requests, [.switchTo(second)])
        XCTAssertEqual(harness.model.activeConnection?.id, first.id)
        XCTAssertEqual(harness.coordinator.requestedConnection?.id, first.id)
        XCTAssertTrue(harness.validator.checks.isEmpty)
        XCTAssertFalse(harness.coordinator.isSwitchingThroughBridge)
        XCTAssertEqual(harness.scripts().last, refusal("use-id", .declined))
    }

    func testUsingTheServerAlreadyOpenDoesNotAsk() async {
        let harness = makeHarness(.decline)
        await harness.coordinator.handleBridgeRequest(
            id: "use-id",
            action: "use",
            body: ["connectionId": first.id.uuidString]
        )
        XCTAssertTrue(harness.presenter.requests.isEmpty)
        // Nothing changes, so nothing is checked, saved or reloaded.
        XCTAssertTrue(harness.validator.checks.isEmpty)
        XCTAssertTrue(harness.store.savedVaults.isEmpty)
        XCTAssertEqual(harness.model.activeConnection?.id, first.id)
        XCTAssertFalse(harness.coordinator.isSwitchingThroughBridge)
        XCTAssertTrue(try XCTUnwrap(harness.scripts().last).contains(#""use-id", true"#))
    }

    func testUsingTheServerAlreadyOpenCannotUndoASwitchApprovedMeanwhile() async throws {
        let harness = makeHarness(.approve)
        // Hold whichever request reaches the network check first.
        var held: CheckedContinuation<Void, Never>?
        harness.validator.checkHandler = { _, _ in
            await withCheckedContinuation { held = $0 }
        }
        let stayOnFirst = Task {
            await harness.coordinator.handleBridgeRequest(
                id: "stay-id",
                action: "use",
                body: ["connectionId": first.id.uuidString]
            )
        }
        let switchToSecond = Task {
            await harness.coordinator.handleBridgeRequest(
                id: "switch-id",
                action: "use",
                body: ["connectionId": second.id.uuidString]
            )
        }
        // Release the held check only once one request has answered, so the
        // order is fixed: either the open server answered without a check, or
        // (the defect) the switch finished while the first request was held.
        while held == nil || !harness.scripts().contains(where: { $0.contains(", true, ") }) {
            await Task.yield()
        }
        held?.resume()
        await stayOnFirst.value
        await switchToSecond.value

        // Only the approved switch reached the network, and it is the one kept.
        XCTAssertEqual(harness.presenter.requests, [.switchTo(second)])
        XCTAssertEqual(harness.validator.checks.map { $0.0 }, [second.address])
        XCTAssertEqual(harness.model.activeConnection?.id, second.id)
        XCTAssertEqual(harness.store.savedVaults.last?.activeConnectionID, second.id)
        XCTAssertEqual(harness.coordinator.requestedConnection?.id, second.id)
        XCTAssertTrue(harness.scripts().contains { $0.contains(#""stay-id", true"#) })
        XCTAssertTrue(harness.scripts().contains { $0.contains(#""switch-id", true"#) })
    }

    func testAnApprovedConnectSavesTheNewServerAndOpensIt() async throws {
        let harness = makeHarness(.approve)
        await harness.coordinator.handleBridgeRequest(
            id: "connect-id",
            action: "connect",
            body: ["address": "NEW.example", "token": "gateway-token-new-123"]
        )
        let saved = try XCTUnwrap(
            harness.model.vault.connections.first { $0.address == URL(string: "https://new.example")! }
        )
        XCTAssertEqual(
            harness.presenter.requests,
            [.save(address: URL(string: "https://new.example")!, switches: true)]
        )
        XCTAssertEqual(harness.validator.checks.map { $0.0 }, [saved.address])
        XCTAssertEqual(saved.token, "gateway-token-new-123")
        XCTAssertEqual(harness.model.activeConnection?.id, saved.id)
        XCTAssertEqual(harness.coordinator.requestedConnection?.id, saved.id)
        XCTAssertFalse(harness.coordinator.isSwitchingThroughBridge)
        let reply = try XCTUnwrap(harness.scripts().last)
        XCTAssertTrue(reply.contains(#""connect-id", true"#))
        XCTAssertFalse(reply.contains("gateway-token-new-123"))
    }

    func testADeclinedForgetKeepsTheServerAndItsSession() async {
        let harness = makeHarness(.decline)
        await harness.coordinator.handleBridgeRequest(
            id: "forget-id",
            action: "forget",
            body: ["connectionId": second.id.uuidString]
        )
        XCTAssertEqual(harness.presenter.requests, [.forget(second)])
        XCTAssertEqual(harness.model.vault.connections, [first, second])
        XCTAssertTrue(harness.store.savedVaults.isEmpty)
        XCTAssertNil(harness.coordinator.sessionEndTask)
        XCTAssertEqual(harness.scripts().last, refusal("forget-id", .declined))
    }

    func testAnApprovedSwitchOpensTheChosenServer() async {
        let harness = makeHarness(.approve)
        await harness.coordinator.handleBridgeRequest(
            id: "use-id",
            action: "use",
            body: ["connectionId": second.id.uuidString]
        )
        XCTAssertEqual(harness.model.activeConnection?.id, second.id)
        XCTAssertEqual(harness.coordinator.requestedConnection?.id, second.id)
        XCTAssertFalse(harness.coordinator.isSwitchingThroughBridge)
    }

    func testReadingAndRenamingNeverAsk() async {
        let harness = makeHarness(.decline)
        await harness.coordinator.handleBridgeRequest(id: "list-id", action: "list", body: [:])
        await harness.coordinator.handleBridgeRequest(
            id: "probe-id",
            action: "probe",
            body: ["connectionId": second.id.uuidString]
        )
        await harness.coordinator.handleBridgeRequest(
            id: "rename-id",
            action: "rename",
            body: ["connectionId": second.id.uuidString, "nickname": "Studio"]
        )
        XCTAssertTrue(harness.presenter.requests.isEmpty)
        XCTAssertEqual(harness.scripts().filter { $0.contains(", true, ") }.count, 3)
    }

    func testAnOlderPagesNicknameIsIgnoredByConnect() async throws {
        let harness = makeHarness(.approve)
        for (id, nickname) in [("short-id", "Workbench"), ("long-id", String(repeating: "x", count: 200))] {
            await harness.coordinator.handleBridgeRequest(
                id: id,
                action: "connect",
                body: [
                    "address": "https://lab.example",
                    "token": "gateway-token-lab-3",
                    "nickname": nickname,
                    "select": false,
                ]
            )
            let reply = try XCTUnwrap(harness.scripts().last)
            XCTAssertTrue(reply.contains("\"\(id)\", true"))
            XCTAssertTrue(reply.contains(#""name":"lab.example""#))
            XCTAssertFalse(reply.contains(nickname))
            XCTAssertFalse(try XCTUnwrap(harness.presenter.requests.last).message.contains(nickname))
        }
        XCTAssertEqual(harness.presenter.requests.count, 2)
        XCTAssertEqual(harness.model.vault.connections.count, 3)
    }

    func testANavigationWithdrawsTheQuestionAndRefusesTheRequest() async {
        let harness = makeHarness(.wait)
        let request = Task {
            await harness.coordinator.handleBridgeRequest(
                id: "forget-id",
                action: "forget",
                body: ["connectionId": second.id.uuidString]
            )
        }
        while !harness.presenter.isShowing { await Task.yield() }
        harness.coordinator.navigationDidCommit()
        await request.value

        XCTAssertEqual(harness.presenter.withdrawals, 1)
        XCTAssertEqual(harness.model.vault.connections, [first, second])
        XCTAssertEqual(harness.scripts().last, refusal("forget-id", .declined))
    }

    func testTeardownRefusesTheWaitingRequest() async {
        let harness = makeHarness(.wait)
        let request = Task {
            await harness.coordinator.handleBridgeRequest(
                id: "use-id",
                action: "use",
                body: ["connectionId": second.id.uuidString]
            )
        }
        while !harness.presenter.isShowing { await Task.yield() }
        harness.coordinator.teardown()
        await request.value

        XCTAssertEqual(harness.presenter.withdrawals, 1)
        XCTAssertEqual(harness.model.activeConnection?.id, first.id)
    }

    func testOnlyOneQuestionIsShownAtATime() async {
        let harness = makeHarness(.wait)
        let waiting = Task {
            await harness.coordinator.handleBridgeRequest(
                id: "forget-id",
                action: "forget",
                body: ["connectionId": second.id.uuidString]
            )
        }
        while !harness.presenter.isShowing { await Task.yield() }
        await harness.coordinator.handleBridgeRequest(
            id: "use-id",
            action: "use",
            body: ["connectionId": second.id.uuidString]
        )
        XCTAssertEqual(harness.scripts().last, refusal("use-id", .consentBusy))

        harness.presenter.answer(false)
        await waiting.value
        XCTAssertEqual(harness.presenter.requests, [.forget(second)])
    }

    // MARK: Native token entry

    func testThePageOpensTheNativeEditorWithoutSeeingAToken() async {
        let harness = makeHarness(.decline)
        await harness.coordinator.handleBridgeRequest(id: "editor-id", action: "open-editor", body: [:])
        XCTAssertTrue(harness.model.isShowingConnectionEditor)
        XCTAssertEqual(harness.model.draftAddress, "")
        XCTAssertEqual(harness.model.draftToken, "")
        XCTAssertTrue(harness.presenter.requests.isEmpty)
        XCTAssertEqual(
            harness.scripts().last,
            #"window.__orkestratorNativeConnectionReply("editor-id", true, true)"#
        )
    }

    func testOpeningTheEditorAgainKeepsWhatTheUserTyped() async {
        let harness = makeHarness(.decline)
        await harness.coordinator.handleBridgeRequest(id: "editor-1", action: "open-editor", body: [:])
        harness.model.draftAddress = "https://typed.example"
        harness.model.draftToken = "gateway-token-typed-1"
        await harness.coordinator.handleBridgeRequest(id: "editor-2", action: "open-editor", body: [:])
        XCTAssertEqual(harness.model.draftAddress, "https://typed.example")
        XCTAssertEqual(harness.model.draftToken, "gateway-token-typed-1")
    }

    func testTheBridgeScriptOffersTheNativeEditor() {
        let script = RemoteWebView.Coordinator.connectionBridgeScript
        XCTAssertTrue(script.contains(#"addInNativeEditor: () => call("open-editor")"#))
        XCTAssertTrue(script.contains(#"connectInNativeEditor: (input) => call("connect-in-editor""#))
    }

    // MARK: Saving through the native editor (to-do 8000, retired)

    private func editorReply(_ id: String, _ error: EditorRequestError) -> String {
        "window.__orkestratorNativeConnectionReply(\"\(id)\", false, \"\(error.errorDescription!)\")"
    }

    /// Starts a `connect-in-editor` request and waits until the editor shows it.
    private func openEditorRequest(
        _ harness: Harness,
        id: String = "save-id",
        body: [String: Any] = ["address": "https://lab.example/", "nickname": "Lab"]
    ) async -> Task<Void, Never> {
        let request = Task {
            await harness.coordinator.handleBridgeRequest(id: id, action: "connect-in-editor", body: body)
        }
        while harness.model.editorRequest == nil { await Task.yield() }
        return request
    }

    func testTheEditorSavesWithoutTheTokenPassingThroughThePage() async throws {
        let harness = makeHarness(.decline)
        let request = await openEditorRequest(harness)

        XCTAssertTrue(harness.model.isShowingConnectionEditor)
        XCTAssertEqual(harness.model.draftAddress, "https://lab.example")
        XCTAssertEqual(harness.model.draftToken, "")
        XCTAssertEqual(harness.model.editorRequest?.requestedBy, "desk.example")
        XCTAssertTrue(harness.scripts().isEmpty, "the page is answered only once the user saves")

        harness.model.draftToken = "gateway-token-lab-3"
        await harness.model.connectDraft()
        await request.value

        let saved = try XCTUnwrap(harness.model.vault.connections.first { $0.address.host == "lab.example" })
        XCTAssertEqual(saved.token, "gateway-token-lab-3")
        // The server being shown stays open.
        XCTAssertEqual(harness.model.activeConnection?.id, first.id)
        XCTAssertFalse(harness.model.isShowingConnectionEditor)
        XCTAssertNil(harness.model.editorRequest)
        // Saving natively is the user's answer: no second question.
        XCTAssertTrue(harness.presenter.requests.isEmpty)
        let reply = try XCTUnwrap(harness.scripts().last)
        XCTAssertTrue(reply.hasPrefix(#"window.__orkestratorNativeConnectionReply("save-id", true, {"#))
        XCTAssertTrue(reply.contains("lab.example"))
        // An older page's nickname is accepted, and neither stored nor repeated.
        XCTAssertFalse(reply.contains("nickname"))
        XCTAssertFalse(reply.contains("Lab"))
        XCTAssertFalse(reply.contains("gateway-token-lab-3"))
        XCTAssertEqual(harness.scripts().count, 1)
    }

    func testAFailedCheckKeepsTheRequestOpenForAnotherTry() async throws {
        let harness = makeHarness(.decline)
        let request = await openEditorRequest(harness)
        harness.validator.checkError = TestFailure.expected
        harness.model.draftToken = "gateway-token-wrong-4"
        await harness.model.connectDraft()

        XCTAssertTrue(harness.model.isShowingConnectionEditor)
        XCTAssertNotNil(harness.model.connectionError)
        XCTAssertNotNil(harness.model.editorRequest)
        XCTAssertTrue(harness.scripts().isEmpty)

        harness.validator.checkError = nil
        harness.model.draftToken = "gateway-token-lab-3"
        await harness.model.connectDraft()
        await request.value
        XCTAssertEqual(harness.model.activeConnection?.id, first.id)
        XCTAssertTrue(try XCTUnwrap(harness.scripts().last).contains(#""save-id", true"#))
    }

    func testCancellingTheEditorRefusesAndSavesNothing() async {
        let harness = makeHarness(.decline)
        let request = await openEditorRequest(harness)
        harness.model.draftToken = "gateway-token-lab-3"
        harness.model.dismissConnectionEditor()
        await request.value

        XCTAssertEqual(harness.model.vault.connections, [first, second])
        XCTAssertTrue(harness.store.savedVaults.isEmpty)
        XCTAssertEqual(harness.scripts(), [editorReply("save-id", .closed)])
    }

    func testSwipingTheEditorAwayRefuses() async {
        let harness = makeHarness(.decline)
        let request = await openEditorRequest(harness)
        // What the sheet's binding does when the user drags it down.
        harness.model.isShowingConnectionEditor = false
        await request.value
        XCTAssertNil(harness.model.editorRequest)
        XCTAssertEqual(harness.scripts(), [editorReply("save-id", .closed)])
    }

    func testTeardownWithdrawsTheRequestAndClosesTheEditor() async {
        let harness = makeHarness(.decline)
        let request = await openEditorRequest(harness)
        harness.model.draftToken = "gateway-token-lab-3"
        // Teardown clears the evaluator, so capture the reply through the
        // request's outcome: it must not be a save.
        harness.coordinator.teardown()
        await request.value

        XCTAssertFalse(harness.model.isShowingConnectionEditor)
        XCTAssertNil(harness.model.editorRequest)
        XCTAssertEqual(harness.model.draftToken, "")
        XCTAssertTrue(harness.store.savedVaults.isEmpty)
    }

    func testANewDocumentWithdrawsTheRequest() async {
        let harness = makeHarness(.decline)
        let request = await openEditorRequest(harness)
        harness.coordinator.navigationDidCommit()
        await request.value

        XCTAssertFalse(harness.model.isShowingConnectionEditor)
        XCTAssertEqual(harness.scripts(), [editorReply("save-id", .withdrawn)])
    }

    func testAWithdrawnRequestThatFailsItsCheckClosesRatherThanSwitching() async {
        let harness = makeHarness(.decline)
        let request = await openEditorRequest(harness)
        harness.model.draftToken = "gateway-token-lab-3"
        harness.validator.checkHandler = { [weak coordinator = harness.coordinator] _, _ in
            coordinator?.navigationDidCommit()
            throw TestFailure.expected
        }
        await harness.model.connectDraft()
        await request.value

        XCTAssertFalse(harness.model.isShowingConnectionEditor)
        XCTAssertEqual(harness.model.activeConnection?.id, first.id)
        XCTAssertEqual(harness.model.vault.connections, [first, second])
    }

    func testAWithdrawnRequestWhoseCheckSucceedsSavesWithoutSwitchingOrAnsweringAgain() async throws {
        let harness = makeHarness(.decline)
        let request = await openEditorRequest(harness)
        harness.model.draftToken = "gateway-token-lab-3"
        var completeCheck: CheckedContinuation<Void, Never>?
        let checkStarted = expectation(description: "validation is suspended")
        harness.validator.checkHandler = { _, _ in
            await withCheckedContinuation { continuation in
                completeCheck = continuation
                checkStarted.fulfill()
            }
        }
        let save = Task { await harness.model.connectDraft() }
        await fulfillment(of: [checkStarted], timeout: 2)
        defer { completeCheck?.resume() }

        XCTAssertTrue(harness.model.isConnecting)
        XCTAssertTrue(harness.store.savedVaults.isEmpty)
        harness.coordinator.navigationDidCommit()
        await request.value
        XCTAssertEqual(harness.scripts(), [editorReply("save-id", .withdrawn)])
        XCTAssertNil(harness.model.editorRequest)
        XCTAssertTrue(harness.model.isShowingConnectionEditor)

        let continuation = try XCTUnwrap(completeCheck)
        completeCheck = nil
        continuation.resume()
        await save.value

        let persisted = try XCTUnwrap(harness.store.savedVaults.last)
        let saved = try XCTUnwrap(persisted.connections.first { $0.address.host == "lab.example" })
        XCTAssertEqual(harness.store.savedVaults.count, 1)
        XCTAssertEqual(saved.token, "gateway-token-lab-3")
        XCTAssertEqual(persisted.activeConnectionID, first.id)
        XCTAssertEqual(harness.model.activeConnection?.id, first.id)
        XCTAssertEqual(harness.model.vault.connections, persisted.connections)
        XCTAssertFalse(harness.model.isShowingConnectionEditor)
        XCTAssertFalse(harness.model.isConnecting)
        XCTAssertNil(harness.model.editorRequest)
        XCTAssertEqual(harness.model.draftToken, "")
        XCTAssertEqual(harness.scripts(), [editorReply("save-id", .withdrawn)])
    }

    func testTheEditorAnswersOnlyOneRequestAtATime() async {
        let harness = makeHarness(.decline)
        let request = await openEditorRequest(harness)
        await harness.coordinator.handleBridgeRequest(
            id: "second-id",
            action: "connect-in-editor",
            body: ["address": "https://other.example"]
        )
        XCTAssertEqual(harness.scripts(), [editorReply("second-id", .busy)])
        XCTAssertEqual(harness.model.draftAddress, "https://lab.example")

        // The refused request must not have forgotten the one still waiting.
        harness.coordinator.navigationDidCommit()
        await request.value
        XCTAssertEqual(harness.scripts().last, editorReply("save-id", .withdrawn))
    }

    func testAnEditorTheUserOpenedIsNotTakenOver() async {
        let harness = makeHarness(.decline)
        harness.model.showConnectionEditor()
        harness.model.draftAddress = "https://typed.example"
        await harness.coordinator.handleBridgeRequest(
            id: "save-id",
            action: "connect-in-editor",
            body: ["address": "https://lab.example"]
        )
        XCTAssertEqual(harness.scripts(), [editorReply("save-id", .busy)])
        XCTAssertEqual(harness.model.draftAddress, "https://typed.example")
        XCTAssertNil(harness.model.editorRequest)
    }

    func testMalformedEditorRequestsAreRefusedBeforeTheEditorOpens() async {
        let harness = makeHarness(.decline)
        await harness.coordinator.handleBridgeRequest(
            id: "bad-address",
            action: "connect-in-editor",
            body: ["address": 42]
        )
        XCTAssertEqual(harness.scripts().last, refusal("bad-address", .invalidInput))
        await harness.coordinator.handleBridgeRequest(
            id: "not-an-address",
            action: "connect-in-editor",
            body: ["address": "ftp://lab.example"]
        )
        XCTAssertTrue(try XCTUnwrap(harness.scripts().last).contains(#""not-an-address", false"#))
        XCTAssertFalse(harness.model.isShowingConnectionEditor)
    }

    func testAnEditorRequestWithoutAnAddressOpensAnEmptyEditor() async {
        let harness = makeHarness(.decline)
        let request = await openEditorRequest(harness, body: [:])
        XCTAssertEqual(harness.model.draftAddress, "")
        harness.model.dismissConnectionEditor()
        await request.value
    }

    func testTheEditorNamesWhoAskedAndWhatTheSaveDoes() {
        let request = ConnectionModel.EditorRequest(id: UUID(), requestedBy: "desk.example")
        XCTAssertEqual(ConnectionEditorView.requestTitle(request), "Requested by desk.example")
        XCTAssertTrue(ConnectionEditorView.requestDetail.contains("the server you are viewing stays open."))
        XCTAssertEqual(ConnectionEditorView.submitTitle(isConnecting: false, request: request), "Save securely")
        XCTAssertEqual(ConnectionEditorView.submitTitle(isConnecting: false, request: nil), "Connect securely")
    }
}
