import Foundation
import Testing
@testable import AgentHubKit

/// `sessions[].git`: decoding, the row's texts, the tooltip, sessions in the same folder.
@Suite(.hubLang(.ru)) struct SessionGitTests {
    private func state(_ json: String) throws -> HubState { try JSONDecoder().decode(HubState.self, from: Data(json.utf8)) }

    @Test func decodesInBothListsAndSurvivesOldAndOddDaemons() throws {
        let git = #"{"root":"~/Projects/app","branch":"main","dirty":5,"ahead":2,"behind":0,"upstream":true,"tag":"v1.2","sinceTag":3,"sharedWith":["x"]}"#
        let s = try state(#"{"sessions":[{"sessionId":"a","git":\#(git)},{"sessionId":"b","git":null},{"sessionId":"c"},{"sessionId":"d","git":"?"},{"sessionId":"e","git":{"branch":null,"dirty":null,"sharedWith":7}}],"externalSessions":[{"sessionId":"x","cwd":"~/Projects/app","git":\#(git)},{"sessionId":"y"}]}"#)
        let want = SessionGit(root: "~/Projects/app", branch: "main", dirty: 5, ahead: 2, behind: 0, upstream: true, tag: "v1.2", sinceTag: 3, sharedWith: ["x"])
        #expect(s.sessions.map(\.git) == [want, nil, nil, nil, SessionGit(branch: nil, dirty: nil)])
        #expect(s.externalSessions.map(\.git) == [want, nil])
        // the event carries the same entries
        let back = try JSONDecoder().decode(SessionInfo.self, from: JSONEncoder().encode(s.sessions[0]))
        #expect(back.git == want)
    }

    @Test func theRowSaysOnlyWhatIsLeftToDo() {
        #expect(SessionGit(branch: "main", dirty: 0, ahead: 0, behind: 3, upstream: true, tag: "v1", sinceTag: 4).notes == [])
        #expect(SessionGit(branch: "main", dirty: 5, ahead: 2, upstream: true).notes == ["5 изменений", "2 не запушено"])
        #expect(SessionGit(branch: "main", dirty: 1, ahead: 1, upstream: true).notes == ["1 изменение", "1 не запушен"])
        #expect(SessionGit(branch: "main", dirty: 22, ahead: 21, upstream: true).notes == ["22 изменения", "21 не запушен"])
        #expect(SessionGit(branch: "main", dirty: 11, ahead: 11, upstream: true).notes == ["11 изменений", "11 не запушено"])
        #expect(SessionGit(branch: "main", dirty: 1000, ahead: 0, upstream: true).notes == ["1000+ изменений"])
        #expect(SessionGit(branch: "feature", dirty: 0).notes == ["ветка не публиковалась"])
        // unknown is not said as a fact; a detached HEAD has no branch to publish
        #expect(SessionGit(branch: "main", dirty: nil, ahead: nil, upstream: true).notes == [])
        let detached = SessionGit(branch: nil, dirty: 3)
        #expect(detached.branchText == "без ветки" && detached.notes == ["3 изменения"])
    }

    @Test func aLongBranchIsCutInTheMiddle() {
        let g = SessionGit(branch: "feature/login-2026-12-29")
        #expect(g.branchText(max: 12) == "featur…12-29")
        #expect(g.branchText(max: 24) == "feature/login-2026-12-29")
        #expect(SessionGit(branch: "main").branchText(max: 12) == "main")
    }

    @Test func theTooltipTellsEverything() {
        #expect(SessionGit(root: "~/app", branch: "main", dirty: 0, ahead: 0, behind: 0, upstream: true, tag: "v0.1.21", sinceTag: 3).details
            == "Ветка main\nВсё закоммичено\nВсё запушено (по данным последнего fetch)\nПосле v0.1.21 — 3 коммита\n~/app")
        #expect(SessionGit(branch: "main", dirty: 2, ahead: 5, behind: 1, upstream: true, tag: "v1", sinceTag: 0).details
            == "Ветка main\nНе закоммичено: 2 изменения\nНе запушено: 5 коммитов, на сервере новых: 1 коммит (по данным последнего fetch)\nПоследний коммит — v1")
        #expect(SessionGit(branch: "x", dirty: nil, upstream: true).details == "Ветка x\nИзменения не прочитаны: git не успел ответить\nВетки на сервере больше нет")
        #expect(SessionGit(branch: "x").details.contains("Ветка не публиковалась"))
        #expect(SessionGit(branch: nil).details == "Без ветки (detached HEAD)\nВсё закоммичено")
    }

    @Test(.hubLang(.en)) func english() {
        let g = SessionGit(branch: "main", dirty: 1, ahead: 1, behind: 2, upstream: true, tag: "v1", sinceTag: 1, sharedWith: ["a", "b", "c"])
        #expect(g.notes == ["1 change", "1 unpushed"])
        #expect(g.details == "Branch main\nNot committed: 1 change\nNot pushed: 1 commit, new on the server: 2 commits (as of the last fetch)\n1 commit after v1")
        #expect(g.sharedText(names: ["alpha", "beta", "gamma"]) == "same folder: alpha, 2 more")
        #expect(SessionGit(branch: "f", dirty: 2).notes == ["2 changes", "branch not published"])
    }

    @Test @MainActor func neighboursAreNamedAcrossBothLists() throws {
        let store = HubStore(client: HubClient(socketPath: "/tmp/none.sock"), preview: try state("""
        {"sessions":[{"sessionId":"a","name":"alpha","git":{"branch":"main","sharedWith":["b","x"]}},{"sessionId":"b","name":"beta"}],
         "externalSessions":[{"sessionId":"x","name":"other","agent":"codex","git":{"branch":"main","sharedWith":["a"]}}]}
        """))
        let a = try #require(store.sessions.first?.git), x = try #require(store.state?.externalSessions.first?.git)
        #expect(store.neighbours(of: a) == ["beta", "other"])
        #expect(a.sharedText(names: store.neighbours(of: a)) == "та же папка: beta, ещё 1")
        #expect(x.sharedText(names: store.neighbours(of: x)) == "та же папка: alpha")
        #expect(a.sharedDetails(names: ["beta", "other"]).hasPrefix("В этой папке работают и другие сессии: beta, other\n"))
        // a neighbour the app hasn't heard of yet
        #expect(x.sharedText(names: []) == "та же папка: ещё 1 сессия")
        #expect(SessionGit(branch: "main").sharedText(names: []) == nil)
    }
}
