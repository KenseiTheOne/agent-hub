import Foundation

// Connecting the hook with a button: `/state.hookSetup` and the `hook.setup` event (daemon/lib/hook/setup.mjs). The daemon
// runs the agent's own CLI after the core's confirmation, which names the commands and the files they change; the shell
// starts it, shows how it goes and keeps offering the command to copy.

/// One agent the hook can be connected to.
public struct HookAgent: Codable, Sendable, Hashable, Identifiable {
    /// What the daemon knows: `unknown` — nothing was pressed and no event has come (the hook may still be there);
    /// `connected` — installed by a press, no event yet; `active` — events come; `disconnected` — removed by a press.
    public enum Status: String, Sendable { case unknown, connected, active, disconnected }
    public enum Op: String, Sendable { case connect, disconnect }

    /// How the last press ended; nil in the agent — none since the daemon started.
    public struct Last: Codable, Sendable, Hashable {
        public var op: String
        public var ok: Bool
        /// installed, already-installed, removed, not-installed, failed.
        public var result: String?
        /// Why it failed: a code (`HookSetupText.reason`).
        public var reason: String?
        public init(op: String, ok: Bool, result: String? = nil, reason: String? = nil) { self.op = op; self.ok = ok; self.result = result; self.reason = reason }
    }

    public var id: String
    public var title: String
    /// The agent's program is on this Mac: without it there is nothing to press.
    public var found: Bool
    public var statusCode: String
    public var busyCode: String?
    public var command: String
    public var disconnectCommand: String?
    public var last: Last?

    public var status: Status { Status(rawValue: statusCode) ?? .unknown }
    public var busy: Op? { busyCode.flatMap(Op.init(rawValue:)) }
    /// The last press failed and nothing has worked since.
    public var failure: Last? { busy == nil ? last.flatMap { $0.ok ? nil : $0 } : nil }
    /// What the button does next: remove what is known to be there, otherwise connect.
    public var next: Op { status == .connected || status == .active ? .disconnect : .connect }

    public init(id: String, title: String, found: Bool, status: Status = .unknown, busy: Op? = nil, command: String = "", disconnectCommand: String? = nil, last: Last? = nil) {
        self.id = id; self.title = title; self.found = found; self.statusCode = status.rawValue; self.busyCode = busy?.rawValue
        self.command = command; self.disconnectCommand = disconnectCommand; self.last = last
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        command = try c.decode(String.self, forKey: .command)
        title = (try? c.decode(String.self, forKey: .title)) ?? id
        found = (try? c.decode(Bool.self, forKey: .found)) ?? false
        statusCode = (try? c.decode(String.self, forKey: .statusCode)) ?? Status.unknown.rawValue
        busyCode = try? c.decodeIfPresent(String.self, forKey: .busyCode)
        disconnectCommand = try? c.decodeIfPresent(String.self, forKey: .disconnectCommand)
        last = try? c.decodeIfPresent(Last.self, forKey: .last)
    }

    enum CodingKeys: String, CodingKey { case id, title, found, statusCode = "status", busyCode = "busy", command, disconnectCommand, last }
}

public struct HookSetupInfo: Codable, Sendable, Hashable {
    public var agents: [HookAgent]

    public init(agents: [HookAgent]) { self.agents = agents }
    public init(from decoder: Decoder) throws {
        agents = try decoder.container(keyedBy: CodingKeys.self).lossyList(HookAgent.self, forKey: .agents) ?? []
    }
    enum CodingKeys: String, CodingKey { case agents }

    /// The agents worth a row: those on this Mac or connected before; none — the first one, so that its command is still there.
    public var shown: [HookAgent] {
        let list = agents.filter { $0.found || $0.status != .unknown }
        return list.isEmpty ? Array(agents.prefix(1)) : list
    }
    /// A press has connected something and its first event is still to come.
    public var waiting: [HookAgent] { agents.filter { $0.status == .connected } }
}

public enum HookSetupText {
    /// The agent's name in the journal, where only its id is written.
    public static func agentTitle(_ id: String?) -> String {
        switch id {
        case "claude": return "Claude Code"
        case "codex": return "Codex"
        default: return id ?? "?"
        }
    }

    /// The panel row's title: what to do now, or that the hub has heard nothing.
    public static func title(_ setup: HookSetupInfo?) -> String {
        guard let w = setup?.waiting, !w.isEmpty else { return HookText.title }
        let names = w.map(\.title).joined(separator: tr(" и ", " and "))
        return tr("Хук подключён: \(names)", "Hook connected: \(names)")
    }

    public static func detail(_ setup: HookSetupInfo?, hook: HookInfo?) -> String {
        guard let w = setup?.waiting, !w.isEmpty else { return HookText.detail(hook, button: setup?.agents.contains { $0.found } ?? false) }
        return w.map(next).joined(separator: "\n")
    }

    /// What the person does for a freshly connected hook to start working.
    public static func next(_ a: HookAgent) -> String {
        a.id == "codex"
            ? tr("Запустите Codex: он спросит «Hooks need review» — проверьте записи agenthub-hook и разрешите их.", "Start Codex: it asks \"Hooks need review\" — check the agenthub-hook entries and trust them.")
            : tr("Запустите новую сессию \(a.title) или выполните /reload-plugins в открытой.", "Start a new \(a.title) session, or run /reload-plugins in an open one.")
    }

    /// The agent's line in Settings.
    public static func status(_ a: HookAgent) -> String {
        if let busy = a.busy { return busy == .connect ? tr("Подключаю…", "Connecting…") : tr("Отключаю…", "Disconnecting…") }
        switch a.status {
        case .connected: return tr("Подключён, событий ещё не было. ", "Connected, no events yet. ") + next(a)
        case .active: return tr("Работает", "Working")
        case .disconnected: return tr("Отключён. В открытых сессиях хук работает, пока они не закроются.", "Disconnected. Open sessions keep the hook until they close.")
        case .unknown: return a.found ? tr("Событий ещё не было", "No events yet") : tr("Хаб не нашёл программу — выполните команду сами", "The hub didn't find the program — run the command yourself")
        }
    }

    /// What went wrong and the way out; nil — the last press didn't fail.
    public static func failure(_ a: HookAgent) -> String? {
        guard let f = a.failure else { return nil }
        let why = reason(f.reason)
        return f.op == HookAgent.Op.disconnect.rawValue
            ? tr("\(a.title) не отключился: \(why). Можно выполнить команду самому:", "\(a.title) wasn't disconnected: \(why). You can run the command yourself:")
            : tr("\(a.title) не подключился: \(why). Можно выполнить команду самому:", "\(a.title) wasn't connected: \(why). You can run the command yourself:")
    }

    /// The command for the operation that failed, otherwise the one that connects.
    public static func command(_ a: HookAgent) -> String {
        a.failure?.op == HookAgent.Op.disconnect.rawValue ? a.disconnectCommand ?? a.command : a.command
    }

    /// A failure code in plain words, to go after a colon.
    public static func reason(_ code: String?) -> String {
        switch code {
        case "network": return tr("не удалось скачать плагин с GitHub", "couldn't download the plugin from GitHub")
        case "timeout": return tr("команда не ответила вовремя", "the command took too long")
        case "conflict": return tr("источник agent-hub уже добавлен из другого места, сначала уберите его", "the agent-hub marketplace is already added from another place, remove it first")
        case "old-cli": return tr("эта версия программы не умеет ставить плагины, обновите её", "this version of the program can't install plugins, update it")
        case "no-git": return tr("не найден git", "git wasn't found")
        case "permission": return tr("нет прав на запись в папку настроек", "no permission to write to the settings folder")
        case "paused": return tr("хаб поставили на паузу", "the hub was paused")
        case "not-confirmed": return tr("команда прошла, но плагин не включился", "the command ran, but the plugin isn't on")
        default: return tr("команда завершилась с ошибкой, подробности в журнале", "the command failed, see the log for details")
        }
    }

    public static func button(_ a: HookAgent) -> String {
        if let busy = a.busy { return busy == .connect ? tr("Подключаю…", "Connecting…") : tr("Отключаю…", "Disconnecting…") }
        return a.next == .connect ? tr("Подключить \(a.title)", "Connect \(a.title)") : tr("Отключить", "Disconnect")
    }

    static func confirmTitle(_ a: HookAgent, _ op: HookAgent.Op) -> String {
        op == .connect ? tr("Подключить хук к \(a.title)?", "Connect the hook to \(a.title)?") : tr("Отключить хук от \(a.title)?", "Disconnect the hook from \(a.title)?")
    }
}

extension HubStore {
    /// Connect or disconnect the hook: the core asks (428) with the commands and the files they change, then the daemon runs
    /// the agent's CLI in the background; how it goes comes with `hook.setup`.
    public func setupHook(_ agent: HookAgent, _ op: HookAgent.Op) async {
        await perform(id: "hook.\(op.rawValue)", args: ["agent": .string(agent.id)],
                      label: op == .connect ? tr("Подключить \(agent.title)", "Connect \(agent.title)") : tr("Отключить \(agent.title)", "Disconnect \(agent.title)"),
                      title: HookSetupText.confirmTitle(agent, op), button: op == .connect ? tr("Подключить", "Connect") : tr("Отключить", "Disconnect"))
    }
}
