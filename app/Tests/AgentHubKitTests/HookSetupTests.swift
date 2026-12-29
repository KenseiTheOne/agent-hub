import Foundation
import Testing
@testable import AgentHubKit

// Connecting the hook with a button (HookSetup.swift): decoding `/state.hookSetup`, the texts of every state, the press
// itself against a daemon double (the 428 text comes from the core, the window title from the shell).

private func agent(_ status: HookAgent.Status = .unknown, id: String = "claude", found: Bool = true, busy: HookAgent.Op? = nil, last: HookAgent.Last? = nil) -> HookAgent {
    HookAgent(id: id, title: id == "codex" ? "Codex" : "Claude Code", found: found, status: status, busy: busy, command: "\(id) add", disconnectCommand: "\(id) remove", last: last)
}

@Suite(.serialized, .hubLang(.en)) struct HookSetupTests {
    static let setup = #"{"agents":[{"id":"claude","title":"Claude Code","found":true,"status":"connected","busy":null,"command":"claude add","disconnectCommand":"claude remove","last":{"op":"connect","ok":true,"result":"installed","at":"2026-12-29T10:00:00.000Z"}},{"id":"codex","title":"Codex","found":false,"status":"unknown","busy":null,"command":"codex add","disconnectCommand":"codex remove","last":null}]}"#

    @Test func stateDecodesLeniently() throws {
        let s = try JSONDecoder().decode(HubState.self, from: Data(#"{"seq":1,"hookSetup":\#(Self.setup)}"#.utf8))
        let a = try #require(s.hookSetup?.agents)
        #expect(a.map(\.id) == ["claude", "codex"])
        #expect(a[0].status == .connected && a[0].busy == nil && a[0].last?.result == "installed" && a[0].failure == nil)
        #expect(!a[1].found && a[1].status == .unknown && a[1].last == nil)
        // an older daemon has no section; an unknown status or a broken entry takes nothing else down
        #expect(try JSONDecoder().decode(HubState.self, from: Data(#"{"seq":1}"#.utf8)).hookSetup == nil)
        let odd = try JSONDecoder().decode(HubState.self, from: Data(#"{"seq":1,"hookSetup":{"agents":[{"id":"x","command":"c","status":"later","busy":"dance"},{"id":"broken"}]}}"#.utf8))
        #expect(odd.hookSetup?.agents.map(\.id) == ["x"])
        #expect(odd.hookSetup?.agents[0].status == .unknown && odd.hookSetup?.agents[0].busy == nil && odd.hookSetup?.agents[0].title == "x")
    }

    @MainActor @Test func theEventReplacesTheSection() throws {
        let store = HubStore(client: HubClient(socketPath: "/tmp/ahf-none.sock"))
        store.handle(RegistryKeyTests.snapshot(#"{"seq":1,"hook":{"installed":false,"reason":"no-events"}}"#))
        #expect(store.state?.hookSetup == nil)
        store.handle(SSEEvent(id: "2", event: "hook.setup", data: #"{"id":2,"type":"hook.setup","hookSetup":\#(Self.setup)}"#))
        #expect(store.state?.hookSetup?.waiting.map(\.id) == ["claude"])
    }

    @Test func rowSaysWhatToDoNow() {
        let missing = HookInfo(installed: false, reason: "no-events")
        // nothing pressed: the old title; the text speaks about the button only when there is one
        #expect(HookSetupText.title(nil) == HookText.title)
        #expect(HookSetupText.detail(nil, hook: missing).contains("with the command below"))
        #expect(HookSetupText.detail(HookSetupInfo(agents: [agent(found: false)]), hook: missing).contains("with the command below"))
        let ready = HookSetupInfo(agents: [agent(), agent(id: "codex")])
        #expect(HookSetupText.detail(ready, hook: missing).contains("the hub shows what will change"))
        #expect(HookSetupText.detail(ready, hook: missing).contains("sessions don't report permission requests to the hub"))
        // connected, no events yet: not "the hub hasn't heard", but the next step — a different one for Codex
        let one = HookSetupInfo(agents: [agent(.connected), agent(id: "codex")])
        #expect(HookSetupText.title(one) == "Hook connected: Claude Code")
        #expect(HookSetupText.detail(one, hook: missing) == "Start a new Claude Code session, or run /reload-plugins in an open one.")
        let both = HookSetupInfo(agents: [agent(.connected), agent(.connected, id: "codex")])
        #expect(HookSetupText.title(both) == "Hook connected: Claude Code and Codex")
        #expect(HookSetupText.detail(both, hook: missing).contains("Hooks need review"))
        L10n.shared.lang = .ru
        #expect(HookSetupText.title(one) == "Хук подключён: Claude Code")
        #expect(HookSetupText.detail(one, hook: missing) == "Запустите новую сессию Claude Code или выполните /reload-plugins в открытой.")
        L10n.shared.lang = .en
    }

    @Test func buttonAndStatusFollowTheState() {
        #expect(HookSetupText.button(agent()) == "Connect Claude Code")
        #expect(HookSetupText.button(agent(.disconnected, id: "codex")) == "Connect Codex")
        #expect(HookSetupText.button(agent(.active)) == "Disconnect" && agent(.connected).next == .disconnect)
        #expect(HookSetupText.button(agent(busy: .connect)) == "Connecting…" && HookSetupText.status(agent(busy: .disconnect)) == "Disconnecting…")
        #expect(HookSetupText.status(agent(.active)) == "Working")
        #expect(HookSetupText.status(agent(.disconnected)).contains("Open sessions keep the hook"))
        #expect(HookSetupText.status(agent(found: false)).contains("run the command yourself"))
        // rows: agents on this Mac or connected before; none — the first, so its command is still there
        #expect(HookSetupInfo(agents: [agent(), agent(id: "codex", found: false)]).shown.map(\.id) == ["claude"])
        #expect(HookSetupInfo(agents: [agent(found: false), agent(id: "codex", found: false)]).shown.map(\.id) == ["claude"])
        #expect(HookSetupInfo(agents: [agent(found: false), agent(.active, id: "codex", found: false)]).shown.map(\.id) == ["codex"])
    }

    @Test func failureNamesTheReasonAndKeepsTheCommand() {
        let f = agent(last: .init(op: "connect", ok: false, result: "failed", reason: "network"))
        #expect(HookSetupText.failure(f) == "Claude Code wasn't connected: couldn't download the plugin from GitHub. You can run the command yourself:")
        #expect(HookSetupText.command(f) == "claude add")
        let d = agent(.connected, last: .init(op: "disconnect", ok: false, result: "failed", reason: "permission"))
        #expect(HookSetupText.failure(d)?.contains("wasn't disconnected") == true && HookSetupText.command(d) == "claude remove")
        #expect(HookSetupText.failure(agent(last: .init(op: "connect", ok: true, result: "already-installed"))) == nil)
        #expect(HookSetupText.failure(agent(busy: .connect, last: f.last)) == nil, "a new press is running")
        // every code the daemon sends (daemon/lib/hook/setup.mjs) has words of its own, in both languages; never the raw code
        for lang in [Lang.en, .ru] {
            L10n.shared.lang = lang
            let other = HookSetupText.reason("something-new")
            for code in ["network", "timeout", "conflict", "old-cli", "no-git", "permission", "paused", "not-confirmed"] {
                #expect(HookSetupText.reason(code) != other && HookSetupText.reason(code) != code, "\(code)")
            }
            #expect(HookSetupText.reason("failed") == other && !other.contains("something-new"))
        }
        L10n.shared.lang = .en
        for code in ["facts:hook-no-cli", "facts:hook-busy", "facts:hook-setup-off"] { #expect(Explain.knownCodes.contains(code)) }
    }

    @Test func journalEntriesAreReadable() {
        func label(_ f: [String: JSONValue]) -> String { JournalEntry(index: 0, raw: f).typeLabel }
        #expect(label(["type": .string("hook-setup-start"), "op": .string("connect"), "agent": .string("claude")]) == "Connecting the hook: Claude Code")
        #expect(label(["type": .string("hook-setup"), "op": .string("disconnect"), "agent": .string("codex"), "ok": .bool(true)]) == "Hook disconnected: Codex")
        #expect(label(["type": .string("hook-setup"), "op": .string("connect"), "agent": .string("claude"), "ok": .bool(false), "reason": .string("timeout")]) == "Hook not connected: Claude Code — the command took too long")
    }

    @MainActor @Test func aPressAsksWithTheCoresTextAndSendsTheTokenBack() async throws {
        let d = try FakeDaemon()
        defer { d.shutdown() }
        d.replyBody = { method, uri, raw in
            guard method == "POST", uri == "/actions/hook.connect" else { return nil }
            return raw.contains("confirmToken") ? (200, #"{"ok":true,"result":{"ok":true,"started":true}}"#)
                : (428, #"{"error":"confirm-required","needsConfirm":true,"token":"tok","level":"confirm","text":"The hub will run: claude add","cost":null,"expiresInMs":60000}"#)
        }
        let store = HubStore(client: HubClient(socketPath: d.path))
        let p = HookPresenter()
        store.presenter = p
        // "no" sends nothing more
        p.answer = false
        await store.setupHook(agent(), .connect)
        #expect(d.requests.filter { $0.uri == "/actions/hook.connect" }.count == 1)
        p.answer = true
        await store.setupHook(agent(), .connect)
        let posts = d.requests.filter { $0.uri == "/actions/hook.connect" }
        #expect(posts.count == 3)
        #expect(posts[2].body.contains(#""agent":"claude""#) && posts[2].body.contains(#""confirmToken":"tok""#))
        #expect(p.asked.last?.text == "The hub will run: claude add", "the core's words, unchanged")
        #expect(p.asked.last?.title == "Connect the hook to Claude Code?" && p.asked.last?.button == "Connect")
        #expect(p.reports.isEmpty && store.busyAction == nil)
    }
}

@MainActor
private final class HookPresenter: ConfirmPresenter {
    var answer = true
    var asked: [ConfirmRequest] = []
    var reports: [String] = []
    func confirm(_ request: ConfirmRequest, actionLabel: String) async -> Bool { asked.append(request); return answer }
    func report(title: String, detail: String) async { reports.append(title) }
    func consent(_ request: ConsentRequest) async -> Bool { false }
}
