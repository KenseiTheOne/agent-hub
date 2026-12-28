import Foundation

/// One line of the open sessions list in the popover (under the "Sessions" row): a click goes straight to the
/// session's terminal tab. Built from the store, so the rules can be tested without the shell.
public struct SessionTab: Identifiable, Sendable {
    public var id: String
    public var title: String
    /// The state in words ("working", "idle"); for a non-Claude agent session — the agent's name.
    public var note: String
    /// busy | waiting | idle; nil — unknown (a non-Claude agent session).
    public var status: String?
    public var question = false
    /// How to switch to the tab right now; nil — it can't be done, the click opens Sessions in the panel instead.
    public var focus: (primitive: String, args: [String: JSONValue])?
    /// Why the tab can't be opened now, though the hub knows it (paused, no connection, the bridge is offline).
    public var block: ActionBlock?
}

extension SessionInfo {
    /// Waiting first, then working, then idle; by name inside. The panel's Sessions and the popover list read the same.
    public static func byAttention(_ list: [SessionInfo]) -> [SessionInfo] {
        let order = ["waiting": 0, "busy": 1, "idle": 2]
        return list.sorted { (order[$0.status ?? ""] ?? 3, $0.displayName, $0.sessionId) < (order[$1.status ?? ""] ?? 3, $1.displayName, $1.sessionId) }
    }
}

extension HubStore {
    /// Every open session for the popover list: Claude Code sessions, then the other agents' ones.
    public var sessionTabs: [SessionTab] {
        let cards = visibleCards
        let own = SessionInfo.byAttention(sessions).map { s -> SessionTab in
            var t = SessionTab(id: s.sessionId, title: s.displayName, note: s.stateLabel, status: s.status)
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
                var t = SessionTab(id: s.sessionId, title: s.displayName, note: s.agent ?? "", status: nil)
                if let req = focusRequest(external: s) {
                    t.block = gate(external: s)
                    if t.block == nil { t.focus = req }
                }
                return t
            }
        return own + others
    }
}
