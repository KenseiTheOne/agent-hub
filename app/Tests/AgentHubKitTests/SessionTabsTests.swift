import Foundation
import Testing
@testable import AgentHubKit

/// The open sessions list under the popover's "Sessions" row.
@Suite(.hubLang(.en)) struct SessionTabsTests {
    @MainActor private func store(bridge: Bool = true, estop: Bool = false) throws -> HubStore {
        let cmux = #"{"adapter":"cmux","label":"cmux","capabilities":["focus"],"focusable":true,"via":"bridge"}"#
        let json = """
        {"primitives":[{"name":"session.focus","level":"immediate"}],"peer":{"class":"app"},"bridge":{"online":\(bridge)},"estop":\(estop),
         "sessions":[
           {"sessionId":"i2","status":"idle","name":"beta","terminal":"cmux","focusable":true,"terminalInfo":\(cmux)},
           {"sessionId":"i1","status":"idle","name":"alpha","terminal":"cmux","focusable":true,"terminalInfo":\(cmux)},
           {"sessionId":"b","status":"busy","name":"zeta","terminal":"cmux","focusable":true,"terminalInfo":\(cmux)},
           {"sessionId":"n","status":"idle","name":"no tab","focusable":false},
           {"sessionId":"w","status":"waiting","name":"omega","terminal":"cmux","focusable":true,"terminalInfo":\(cmux)}],
         "externalSessions":[{"sessionId":"x","agent":"Codex","name":"other","focusable":true},{"sessionId":"y","agent":"Codex","name":"lost","focusable":false}]}
        """
        return HubStore(client: HubClient(socketPath: "/tmp/none.sock"), preview: try JSONDecoder().decode(HubState.self, from: Data(json.utf8)))
    }

    @Test @MainActor func waitingFirstThenWorkingThenIdleByNameOtherAgentsLast() throws {
        let tabs = try store().sessionTabs
        #expect(tabs.map(\.title) == ["omega", "zeta", "alpha", "beta", "no tab", "lost", "other"])
        #expect(tabs.last?.note == "Codex" && tabs.last?.status == nil)
    }

    @Test @MainActor func aClickFocusesTheTabOnlyWhenTheHubFoundIt() throws {
        let tabs = Dictionary(uniqueKeysWithValues: try store().sessionTabs.map { ($0.id, $0) })
        #expect(tabs["b"]?.focus?.primitive == "session.focus" && tabs["b"]?.focus?.args == ["sessionId": .string("b")])
        #expect(tabs["x"]?.focus?.args == ["sessionId": .string("x")])
        for id in ["n", "y"] { #expect(tabs[id]?.focus == nil && tabs[id]?.block == nil, "no tab — nothing to unblock") }
    }

    @Test @MainActor func anOfflineBridgeBlocksItsTabsWithAReason() throws {
        let tabs = Dictionary(uniqueKeysWithValues: try store(bridge: false).sessionTabs.map { ($0.id, $0) })
        #expect(tabs["b"]?.focus == nil && tabs["b"]?.block == .noBridge)
        #expect(tabs["x"]?.focus != nil, "a session outside the bridge isn't affected")
    }

    @Test func theLastPanelSectionIsForgottenWithItsHub() {
        #expect(HubDefaults.scopedBases.contains("panelSection"))
    }
}
