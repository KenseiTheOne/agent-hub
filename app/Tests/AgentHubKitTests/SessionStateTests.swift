import Foundation
import Testing
@testable import AgentHubKit

/// What a session row says: the turn (how long, silent, finished) and the usage limit.
@Suite(.hubLang(.en)) struct SessionStateTests {
    private let now = Date()
    private func iso(_ min: Double) -> String { ISO8601DateFormatter().string(from: now.addingTimeInterval(min * 60)) }
    private func state(_ status: String?, _ turn: SessionTurn? = nil, _ limit: SessionLimit? = nil) -> SessionState { .of(status: status, turn: turn, limit: limit, now: now) }

    @Test func theTurn() {
        #expect(state("busy").label == "working" && state("busy").shortLabel == "working")
        #expect(state("busy", SessionTurn(startedAt: iso(-0.5))).label == "working", "under a minute the time says nothing")
        #expect(state("busy", SessionTurn(startedAt: iso(-42.1))).label == "working · 42 min")
        #expect(state("busy", SessionTurn(startedAt: iso(-42.1))).shortLabel == "42 min")
        let silent = state("busy", SessionTurn(startedAt: iso(-55.1), silentSince: iso(-17.1)))
        #expect(silent.label == "working · 55 min, silent for 17 min" && silent.shortLabel == "silent 17 min")
        let done = state("idle", SessionTurn(finishedAt: iso(-9), lastMs: 38 * 60_000))
        #expect(done.label.hasPrefix("finished at ") && done.label.hasSuffix(" · worked 38 min"))
        #expect(state("idle", SessionTurn(finishedAt: iso(-9), lastMs: 90_000, outcome: "error")).label.hasPrefix("stopped on an API error at "))
        #expect(state("idle", SessionTurn(background: true)) == .background)
        // a background shell: the agent still calls the session busy
        #expect(state("busy", SessionTurn(background: true)) == .background)
        if case .finished = state("busy", SessionTurn(finishedAt: iso(-9), lastMs: 700_000, background: true)) {} else { Issue.record("the turn is over") }
        #expect(state("busy", SessionTurn(finishedAt: iso(-9), lastMs: 1000, background: true)) == .background)
        #expect(state("idle", SessionTurn(settling: true)).label == "idle" && state("idle", SessionTurn(settling: true)).order == state("busy").order, "the row stays where it was")
        #expect(state("idle") == .idle && state("shell") == .unknown && state(nil) == .unknown)
    }

    @Test func anAnswerNobodyHasLookedAt() {
        let short = { (seen: Bool?) in state("idle", SessionTurn(finishedAt: iso(-9), lastMs: 90_000, seen: seen)) }
        #expect(short(false).label.hasPrefix("answered at ") && short(false).label.hasSuffix(", not looked at yet · worked 1 min"))
        #expect(short(false).shortLabel.hasPrefix("answered ") && short(false).order < state("busy").order, "above the working ones")
        #expect(short(true) == .idle && short(nil) == .idle, "a short turn says nothing once seen, or when the terminal can't tell")
        #expect(state("idle", SessionTurn(finishedAt: iso(-9), lastMs: 38 * 60_000, seen: true)).label.hasPrefix("finished at "), "a long one stays on the row")
        let old = { (seen: Bool?) in state("idle", SessionTurn(finishedAt: iso(-13 * 60), lastMs: 38 * 60_000, seen: seen)) }
        #expect(old(false).order == short(false).order && old(true) == .idle && old(nil) == .idle, "in the morning the evening's answer still waits; the rest is no news")
        #expect(state("busy", SessionTurn(startedAt: iso(-1.1), finishedAt: iso(-9), lastMs: 90_000, seen: false)).label == "working · 1 min")
    }

    @Test func theLimit() {
        #expect(state("idle", nil, SessionLimit(until: iso(95), auto: true)).label.hasSuffix(" · continues by itself"))
        #expect(state("idle", nil, SessionLimit(until: iso(95), auto: false)).label.hasSuffix(" · won't continue by itself"))
        #expect(state("idle", nil, SessionLimit()).label == "hit the limit")
        // when it is over is the plugin's word: it knows when the Mac woke up
        #expect(state("idle", nil, SessionLimit(until: iso(-5), auto: false, over: true)) == .limitOver(auto: false))
        if case .limited = state("idle", nil, SessionLimit(until: iso(-5), auto: true, over: false)) {} else { Issue.record("it may still continue") }
        #expect(state("waiting", nil, SessionLimit(until: iso(-11), over: true)) == .waiting, "a question goes first")
    }

    @Test func rowsThatNeedTheHumanGoFirst() {
        func s(_ id: String, _ status: String, _ turn: SessionTurn? = nil, _ limit: SessionLimit? = nil) -> SessionInfo {
            var i = SessionInfo(sessionId: id, status: status, name: id); (i.turn, i.limit) = (turn, limit); return i
        }
        let list = [s("idle", "idle"), s("limited", "idle", nil, SessionLimit(until: iso(60))), s("done", "idle", SessionTurn(finishedAt: iso(-1))), s("works", "busy"),
                    s("over", "idle", nil, SessionLimit(until: iso(-60), over: true)), s("silent", "busy", SessionTurn(silentSince: iso(-20))), s("asks", "waiting")]
        #expect(SessionInfo.byAttention(list).map(\.sessionId) == ["asks", "over", "silent", "works", "done", "limited", "idle"])
    }

    @Test func decodedFromTheDaemonAndAbsentInAnOlderOne() throws {
        let json = """
        {"sessions":[{"sessionId":"a","status":"idle","turn":{"startedAt":null,"silentSince":null,"finishedAt":"\(iso(-3))","lastMs":720000,"outcome":null,"background":false},"limit":null},
                     {"sessionId":"b","status":"idle","turn":"x","limit":7}],
         "externalSessions":[{"sessionId":"x","agent":"codex","focusable":true,"status":"busy","turn":{"startedAt":"\(iso(-12.1))"},"limit":null},{"sessionId":"y","agent":"codex","focusable":true}]}
        """
        let st = try JSONDecoder().decode(HubState.self, from: Data(json.utf8))
        #expect(st.sessions[0].stateLabel.hasSuffix(" · worked 12 min"))
        #expect(st.sessions[1].stateLabel == "idle", "malformed fields are dropped, the session stays")
        #expect(st.externalSessions[0].state?.label == "working · 12 min" && st.externalSessions[1].state == nil)
    }
}
