import Foundation

/// One line of the open sessions list in the popover (under the "Sessions" row): a click goes straight to the
/// session's terminal tab. Built from the store, so the rules can be tested without the shell.
public struct SessionTab: Identifiable, Sendable {
    public var id: String
    public var title: String
    /// The state in a word or two ("12 min", "finished 14:05", "idle"); for a non-Claude agent session — after the agent's name.
    public var note: String
    /// nil — unknown (a non-Claude agent session whose plugin doesn't report it).
    public var state: SessionState?
    public var question = false
    /// How to switch to the tab right now; nil — it can't be done, the click opens Sessions in the panel instead.
    public var focus: (primitive: String, args: [String: JSONValue])?
    /// Why the tab can't be opened now, though the hub knows it (paused, no connection, the bridge is offline).
    public var block: ActionBlock?
}

extension SessionInfo {
    /// Those that need the human first, then working, finished, on a limit, idle (`SessionState.order`); by name inside. The panel's Sessions and the popover list read the same.
    public static func byAttention(_ list: [SessionInfo]) -> [SessionInfo] {
        list.map { ($0, $0.state.order) }.sorted { ($0.1, $0.0.displayName, $0.0.sessionId) < ($1.1, $1.0.displayName, $1.0.sessionId) }.map(\.0)
    }
}

extension HubStore {
    /// Every open session for the popover list: Claude Code sessions, then the other agents' ones.
    public var sessionTabs: [SessionTab] {
        let cards = visibleCards
        let own = SessionInfo.byAttention(sessions).map { s -> SessionTab in
            var t = SessionTab(id: s.sessionId, title: s.displayName, note: s.isWaiting ? s.stateLabel : s.state.shortLabel, state: s.state)
            t.question = cards.contains { $0.sessionId == s.sessionId && $0.kind == .question }
            // a demo session (screenshots) looks like a real one; the shell doesn't send its request
            let req = isDemo(s) ? (s.focusable == true && focusPrimitive ? ("session.focus", [:]) : nil) : focusRequest(sessionId: s.sessionId)
            if let req {
                t.block = gate(primitive: req.0, session: s, capability: "focus")
                if t.block == nil { t.focus = req }
            }
            return t
        }
        let others = (state?.externalSessions ?? []).sorted { $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending }
            .map { s -> SessionTab in
                var t = SessionTab(id: s.sessionId, title: s.displayName, note: [s.agent, s.state?.shortLabel].compactMap { $0 }.joined(separator: " · "), state: s.state)
                if let req = focusRequest(external: s) {
                    t.block = gate(external: s)
                    if t.block == nil { t.focus = req }
                }
                return t
            }
        return own + others
    }
}
