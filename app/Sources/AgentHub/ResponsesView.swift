import AgentHubKit
import SwiftUI

/// Session answer card (stage 6) after the Panel.dc.html prototype, inside the "Sessions" section, in two columns.
/// Permission: the tool and a safe summary (command name or path, no body); the only buttons are
/// "Allow once" / "Deny" and, when the core offers it, "Decide in terminal". AskUserQuestion: options, multiSelect, a custom answer.
/// The protocol cannot express "Always", bypass or a mode change, so they are not here and cannot be.
struct ResponseCard: View {
    let store: HubStore
    let card: HookCard
    let demo: Bool

    private let pickStore = State<[Int: Set<Int>]>(initialValue: [:])
    private let otherOnStore = State<Set<Int>>(initialValue: [])
    private let otherTextStore = State<[Int: String]>(initialValue: [:])
    private var pick: [Int: Set<Int>] { get { pickStore.wrappedValue } nonmutating set { pickStore.wrappedValue = newValue } }
    private var otherOn: Set<Int> { get { otherOnStore.wrappedValue } nonmutating set { otherOnStore.wrappedValue = newValue } }
    private var otherText: [Int: String] { get { otherTextStore.wrappedValue } nonmutating set { otherTextStore.wrappedValue = newValue } }

    private var busy: Bool { store.respondingTo != nil || store.estop || !store.connection.isLive }
    private var who: String { card.sessionName ?? tr("сессия \(card.sessionId.prefix(8))", "session \(card.sessionId.prefix(8))") }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            head
            switch card.kind {
            case .permission: permission
            case .question: questions
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 20).fill(Color.white.opacity(0.06)))
        .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(Color.white.opacity(0.1), lineWidth: 0.5))
    }

    private var sub: String {
        let age = card.age.map { " · \(Fmt.duration($0))" } ?? ""
        return who + age + (card.subagent ? tr(" · субагент", " · subagent") : "")
    }

    /// The head: glyph, title, badges. In one row while the title fits on a single line beside the badges; otherwise
    /// the badges go to a row of their own under the title, which then has the card's whole width — a word is never
    /// broken to make room for a badge (a narrow card used to show «Разрешени / е»).
    private var head: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: 10) {
                StatusGlyph(status: .wait, size: 22, question: card.kind == .question)
                titleBlock(oneLine: true)
                Spacer(minLength: 0)
                badges(top: 0)
            }
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top, spacing: 10) {
                    StatusGlyph(status: .wait, size: 22, question: card.kind == .question)
                    titleBlock(oneLine: false)
                    Spacer(minLength: 0)
                }
                // under the title, aligned with it (glyph 22 + spacing 10); an empty row takes no height
                HStack(spacing: 6) { badges(top: 6) }.padding(.leading, 32)
            }
        }
    }

    private func titleBlock(oneLine: Bool) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(card.kind == .question ? (card.questions.first?.question ?? tr("Вопрос", "Question")) : tr("Разрешение", "Permission"))
                .font(.system(size: 14, weight: .bold)).lineLimit(oneLine ? 1 : nil).fixedSize(horizontal: oneLine, vertical: true)
            Text(sub).font(.system(size: 11.5)).foregroundStyle(.white.opacity(0.55)).lineLimit(oneLine ? 1 : nil).fixedSize(horizontal: oneLine, vertical: true)
        }
    }

    /// The badges never wrap or shrink: each keeps its one line. The top padding (`top`, for the row under the title)
    /// belongs to each badge, so that row has no height when there is none.
    @ViewBuilder private func badges(top: CGFloat) -> some View {
        if demo {
            Text(tr("демо", "demo")).font(.system(size: 10.5, weight: .bold)).lineLimit(1).fixedSize()
                .padding(.horizontal, 6).padding(.vertical, 2).background(Capsule().fill(Color.white.opacity(0.12))).padding(.top, top)
        }
        if card.kind == .permission {
            Text("\(card.verifiedAgent) ✓").font(.system(size: 10.5, weight: .bold)).foregroundStyle(hexColor(0x7EE29B)).lineLimit(1).fixedSize()
                .padding(.horizontal, 7).padding(.vertical, 2).background(Capsule().fill(hexColor(0x30D158, 0.16))).padding(.top, top)
                .tip(tr("Подпись \(card.verifiedAgent) проверена хабом", "\(card.verifiedAgent) signature verified by the hub"))
        }
        if let until = card.expiresDate {
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                let left = max(0, Int(until.timeIntervalSince(ctx.date)))
                if left < 30 {
                    Text(left > 0 ? tr("ещё \(left) с", "\(left) s left") : tr("истекает", "expiring")).font(.system(size: 11).monospacedDigit()).foregroundStyle(.orange)
                        .lineLimit(1).fixedSize().padding(.top, top)
                }
            }
        }
    }

    // MARK: permission

    private var permission: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text((card.summary ?? card.tool ?? "?").replacingOccurrences(of: ": ", with: " · ")).font(.system(size: 12.5, design: .monospaced)).textSelection(.enabled)
                Text(tr("Тело команды скрыто — подробности во вкладке", "Command body hidden — see the tab for details")).font(.system(size: 11.5)).foregroundStyle(.white.opacity(0.55))
            }
            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.black.opacity(0.25)))
            HStack(spacing: 8) {
                Button(tr("Разрешить один раз", "Allow once")) { send(.allowOnce) }
                    .buttonStyle(CapsuleStyle(fill: hexColor(0x0A84FF), stroke: .clear, height: 32, expand: false))
                Button(tr("Запретить", "Deny")) { send(.deny) }
                    .buttonStyle(CapsuleStyle(height: 32, expand: false))
                terminalButton
                tabLink
            }
            .disabled(busy)
        }
    }

    /// "Decide in terminal" — only when the core offers it (`decisions`): the hub gives no answer, the card goes away and
    /// the agent asks in its own terminal prompt as if there were no hub.
    @ViewBuilder private var terminalButton: some View {
        if card.canDecideInTerminal {
            Button(tr("Решить в терминале", "Decide in terminal")) { send(.terminal) }
                .buttonStyle(CapsuleStyle(height: 32, expand: false))
                .tip(tr("Хаб не отвечает — \(card.verifiedAgent) спросит в своём терминале", "The hub doesn't answer — \(card.verifiedAgent) asks in its own terminal"))
        }
    }

    /// The card's session among other agents' sessions (`externalSessions`), case-insensitive by id.
    private var externalSession: ExternalSession? {
        guard card.external || card.agent.map({ $0 != "claude" }) == true else { return nil }
        return store.state?.externalSessions.first { $0.sessionId.caseInsensitiveCompare(card.sessionId) == .orderedSame }
    }

    /// Jump to the card's session tab: `session.focus` if the core found the tab; for a daemon without it, `terminal.focus`
    /// (`cmux.focus` on older daemons) on the card's tab. On a demo card the button is for screenshots (the core will reply that
    /// there is no session).
    private var focusRequest: (primitive: String, args: [String: JSONValue])? {
        if demo, card.surfaceId != nil, store.sessionFocusPrimitive { return ("session.focus", ["sessionId": .string(card.sessionId)]) }
        if let r = store.focusRequest(sessionId: card.sessionId) { return r }
        if let ext = externalSession { return store.focusRequest(external: ext) }
        guard !store.sessionFocusPrimitive, let sf = card.surfaceId, let prim = store.tabFocusPrimitive else { return nil }
        return (prim, ["surfaceId": .string(sf)])
    }

    /// Why the tab link won't work: by the session's terminal when the hub knows the session, otherwise a cmux tab via the bridge.
    private func block(_ req: (primitive: String, args: [String: JSONValue])) -> ActionBlock? {
        if let s = store.sessions.first(where: { $0.sessionId == card.sessionId }) { return store.gate(primitive: req.primitive, session: s, capability: "focus") }
        if let ext = externalSession { return store.gate(external: ext) }
        return store.gate(primitive: req.primitive)
    }

    @ViewBuilder private var tabLink: some View {
        if let req = focusRequest {
            let b = demo ? nil : block(req)
            Button(FocusText.action) {
                Task { await store.perform(id: req.primitive, args: req.args, label: FocusText.action) }
            }
            .buttonStyle(.plain).font(.system(size: 12.5)).foregroundStyle(b == nil ? hexColor(0x4DA3FF) : .white.opacity(0.35))
            .disabled(b != nil)
            .tip(b.map { BridgeText.help($0, primitive: req.primitive, store) } ?? "")
        }
    }

    // MARK: question

    private var questions: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(card.questions.enumerated()), id: \.offset) { qi, q in
                VStack(alignment: .leading, spacing: 6) {
                    if qi > 0 { Text(q.question).font(.system(size: 13, weight: .semibold)) }
                    if q.multiSelect { Text(tr("можно выбрать несколько", "you can pick several")).font(.system(size: 11)).foregroundStyle(.secondary) }
                    VStack(spacing: 0) {
                        ForEach(Array(q.options.enumerated()), id: \.offset) { oi, o in
                            if oi > 0 { Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5) }
                            optionRow(qi: qi, oi: oi, option: o, multi: q.multiSelect)
                        }
                    }
                    .background(RoundedRectangle(cornerRadius: 12).fill(Color.black.opacity(0.25)))
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                    if card.questions.count > 1 { otherField(qi: qi) }
                }
            }
            HStack(spacing: 8) {
                if card.questions.count == 1 { otherField(qi: 0) }
                Button(tr("Ответить", "Reply")) { send(.answer(answers)) }
                    .buttonStyle(CapsuleStyle(fill: hexColor(0x0A84FF), stroke: .clear, height: 32, expand: false))
                    .disabled(!card.isComplete(answers))
                terminalButton
            }
            .disabled(busy)
        }
    }

    private func optionRow(qi: Int, oi: Int, option: HookCard.Option, multi: Bool) -> some View {
        let on = pick[qi, default: []].contains(oi) && !otherOn.contains(qi)
        return Button {
            var set = pick[qi, default: []]
            if multi { if set.contains(oi) { set.remove(oi) } else { set.insert(oi) } } else { set = [oi] }
            pick[qi] = set
            if !multi { otherOn.remove(qi) }
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: multi ? (on ? "checkmark.square.fill" : "square") : (on ? "largecircle.fill.circle" : "circle"))
                    .foregroundStyle(on ? hexColor(0x0A84FF) : .white.opacity(0.5))
                VStack(alignment: .leading, spacing: 2) {
                    Text(option.label).font(.system(size: 12.5, weight: .semibold))
                    if let d = option.description, !d.isEmpty { Text(d).font(.system(size: 11.5)).foregroundStyle(.white.opacity(0.55)) }
                }
                Spacer()
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// A custom answer replaces this question's options (protocol: per question, indices or a string).
    private func otherField(qi: Int) -> some View {
        TextField(tr("Свой ответ…", "Your answer…"), text: Binding(get: { otherText[qi] ?? "" }, set: { v in
            otherText[qi] = v
            if v.isEmpty { otherOn.remove(qi) } else { otherOn.insert(qi); pick[qi] = [] }
        }))
        .textFieldStyle(.plain).font(.system(size: 12.5))
        .padding(.horizontal, 12).frame(height: 32)
        .background(Capsule().fill(Color.white.opacity(0.08)))
        .overlay(Capsule().strokeBorder(Color.white.opacity(0.12), lineWidth: 0.5))
    }

    private var answers: [QuestionAnswer] {
        card.questions.indices.map { qi in
            if otherOn.contains(qi) { return .other(otherText[qi] ?? "") }
            return .options(pick[qi, default: []].sorted())
        }
    }

    private func send(_ choice: RespondChoice) {
        Task { await store.respond(card, choice) }
    }
}

/// Synthetic cards for `--demo-cards` (screenshots without a live session or a certificate).
enum DemoCards {
    static var all: [HookCard] {
        let soon = ISODate.string(Date().addingTimeInterval(95))
        return [
            HookCard(requestId: "demo0000000000000000000000000001", sessionId: "00000000-0000-4000-8000-00000000d001",
                     sessionName: tr("Демо — сборка", "Demo — build"), kind: .permission, tool: "Bash", summary: "Bash: npm", expiresAt: soon),
            HookCard(requestId: "demo0000000000000000000000000002", sessionId: "00000000-0000-4000-8000-00000000d002",
                     sessionName: tr("Демо — релиз", "Demo — release"), kind: .question, questions: [
                        .init(question: tr("Какой выпуск собрать?", "Which release to build?"), header: tr("Выпуск", "Release"), multiSelect: false, options: [
                            .init(label: tr("Патч", "Patch"), description: tr("только исправления", "fixes only")),
                            .init(label: tr("Минор", "Minor"), description: tr("с новым API", "with new API")),
                        ]),
                     ], expiresAt: soon),
        ]
    }
}

/// Synthetic sessions for `--demo-sessions` (screenshots of effort and "Go to" buttons without live Claude Code processes):
/// there are no processes behind them, and actions on them are not sent (`HubStore.isDemo`).
enum DemoSessions {
    static var all: [SessionInfo] {
        var list = [
            SessionInfo(sessionId: "00000000-0000-4000-8000-00000000e001", status: "waiting", name: tr("Демо — тесты", "Demo — tests"), cwd: "~/Projects/Demo/Game",
                        surfaceId: "00000000-0000-4000-8000-00000000f001", effort: "high"),
            SessionInfo(sessionId: "00000000-0000-4000-8000-00000000e002", status: "busy", name: tr("Демо — хаб", "Demo — hub"), cwd: "~/Projects/Demo/hub",
                        surfaceId: "00000000-0000-4000-8000-00000000f002", effort: "xhigh", ultracode: true),
            SessionInfo(sessionId: "00000000-0000-4000-8000-00000000e003", status: "idle", name: tr("Демо — заметки", "Demo — notes"), cwd: "~/docs",
                        surfaceId: "00000000-0000-4000-8000-00000000f003", effort: "medium"),
            SessionInfo(sessionId: "00000000-0000-4000-8000-00000000e004", status: "idle", name: tr("Демо — фон", "Demo — background"), cwd: "~", effort: "low"),
            // "Needs you": the "xhigh + ⚡ultracode" pair does not fit next to the name, so one capsule stays and the name is shown in full
            SessionInfo(sessionId: "00000000-0000-4000-8000-00000000e005", status: "waiting", name: tr("Демо — документация", "Demo — docs"), cwd: "~/Projects/Demo/docs",
                        surfaceId: "00000000-0000-4000-8000-00000000f005", effort: "xhigh", ultracode: true),
        ]
        list[0].waitingFor = "permission"
        list[4].waitingFor = "question"
        list[4].interactive = true
        list[0].interactive = true
        list[1].interactive = true
        list[2].interactive = true
        // one session per terminal: the row shows the terminal, the buttons follow what it supports
        let all = ["focus", "read-screen", "send-text", "send-esc", "launch"]
        // the turn and the limit: working for a while, finished, silent, on a limit, after it
        let iso = { (min: Double) in ISO8601DateFormatter().string(from: Date().addingTimeInterval(min * 60)) }
        list[1].turn = SessionTurn(startedAt: iso(-42))
        list[2].turn = SessionTurn(finishedAt: iso(-9), lastMs: 38 * 60_000, seen: false)
        list[1].git = SessionGit(branch: "main", dirty: 3, ahead: 2, behind: 0, upstream: true, tag: "v1.4.0", sinceTag: 2)
        list[2].git = SessionGit(branch: "main", dirty: 0, ahead: 0, behind: 0, upstream: true)
        func more(_ n: Int, _ name: String, _ status: String, turn: SessionTurn? = nil, limit: SessionLimit? = nil) {
            var s = SessionInfo(sessionId: "00000000-0000-4000-8000-00000000e10\(n)", status: status, name: name, cwd: "~/Projects/Demo/\(n)", effort: "high")
            (s.turn, s.limit, s.interactive) = (turn, limit, true)
            list.append(s)
        }
        more(1, tr("Демо — сборка", "Demo — build"), "busy", turn: SessionTurn(startedAt: iso(-55), silentSince: iso(-17)))
        more(2, tr("Демо — ночная", "Demo — nightly"), "idle", limit: SessionLimit(until: iso(95), auto: true))
        more(3, tr("Демо — сайт", "Demo — site"), "idle", limit: SessionLimit(until: iso(-20), auto: false, over: true))
        list[0].terminalInfo = SessionTerminal(adapter: "cmux", label: "cmux", capabilities: all, via: "bridge")
        list[1].terminalInfo = SessionTerminal(adapter: "iterm2", label: "iTerm2", capabilities: ["focus", "launch"])
        list[2].terminalInfo = SessionTerminal(adapter: "tmux", label: "tmux", capabilities: all)
        list[4].terminalInfo = SessionTerminal(adapter: "terminal-app", label: "Terminal", capabilities: ["focus", "launch"])
        for i in [0, 1, 2, 4] { list[i].terminal = list[i].terminalInfo?.adapter; list[i].focusable = true }
        return list
    }
}
