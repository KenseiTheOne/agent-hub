import Foundation

/// The turn of a session (`sessions[].turn`, `externalSessions[].turn`): reported by the sessions plugins, times are ISO 8601.
public struct SessionTurn: Codable, Sendable, Hashable {
    /// The running turn began then (moved forward by the time it waited for the human).
    public var startedAt: String?
    /// A working session has written nothing since then (sent past the plugin's threshold).
    public var silentSince: String?
    /// The last turn ended then and took `lastMs`; `outcome == "error"` — it stopped on an API error.
    public var finishedAt: String?
    public var lastMs: Double?
    public var outcome: String?
    /// The turn is over, but the session's subagents or a background shell still work.
    public var background: Bool?
    /// It has just stopped: whether it is finished is known in a moment.
    public var settling: Bool?
    /// The human has looked at the tab since the last turn ended; nil — the session's terminal doesn't say.
    public var seen: Bool?

    public init(startedAt: String? = nil, silentSince: String? = nil, finishedAt: String? = nil, lastMs: Double? = nil, outcome: String? = nil, background: Bool? = nil, settling: Bool? = nil, seen: Bool? = nil) {
        self.startedAt = startedAt; self.silentSince = silentSince; self.finishedAt = finishedAt
        self.lastMs = lastMs; self.outcome = outcome; self.background = background; self.settling = settling; self.seen = seen
    }
}

/// The usage limit a session stands on (`sessions[].limit`): when it resets (nil — the agent didn't say) and whether the session
/// continues by itself then (nil — not known). `over` — it has reset and the session still stands (the plugin decides).
public struct SessionLimit: Codable, Sendable, Hashable {
    public var until: String?
    public var auto: Bool?
    public var over: Bool?

    public init(until: String? = nil, auto: Bool? = nil, over: Bool? = nil) { self.until = until; self.auto = auto; self.over = over }
}

/// What a session row says about the session: one state out of its status, turn and limit — the same for Claude Code and for
/// other agents' sessions, in the panel and in the popover.
public enum SessionState: Equatable, Sendable {
    case waiting, working(TimeInterval?), silent(TimeInterval?, TimeInterval), limited(Date?, Bool?), limitOver(auto: Bool)
    /// `unseen` — it answered and nobody has looked at its tab yet.
    case background, finished(Date, TimeInterval?, unseen: Bool), failed(Date), settling, idle, unknown

    /// A shorter turn that ended says nothing by itself (every answer in a chat is one): only an unseen one is shown.
    static let longTurn: TimeInterval = 10 * 60
    /// "Finished at" and "stopped on an error" are news for this long; an unseen answer stays until it is looked at.
    static let news: TimeInterval = 12 * 3600

    public static func of(status: String?, turn: SessionTurn?, limit: SessionLimit?, now: Date = Date()) -> SessionState {
        if status == "waiting" { return .waiting }
        if let limit {
            return limit.over == true ? .limitOver(auto: limit.auto == true) : .limited(limit.until.flatMap(parseISODate), limit.auto)
        }
        let since = { (s: String?) -> TimeInterval? in s.flatMap(parseISODate).map { max(0, now.timeIntervalSince($0)) } }
        // a background shell keeps the status busy, but the turn is over
        switch turn?.background == true ? "idle" : status {
        case "busy":
            if let quiet = since(turn?.silentSince) { return .silent(since(turn?.startedAt), quiet) }
            return .working(since(turn?.startedAt))
        case "idle":
            if let at = turn?.finishedAt.flatMap(parseISODate) {
                let took = turn?.lastMs.map { $0 / 1000 }
                let fresh = turn?.seen == false || now.timeIntervalSince(at) <= news
                if fresh, turn?.outcome == "error" { return .failed(at) }
                if turn?.seen == false { return .finished(at, took, unseen: true) }
                // a daemon before 0.1.23 sends long turns only
                if fresh, took.map({ $0 >= longTurn }) ?? true { return .finished(at, took, unseen: false) }
            }
            return turn?.background == true ? .background : turn?.settling == true ? .settling : .idle
        default: return .unknown
        }
    }

    /// Rows top down: needs the human, has an answer nobody has read, works, has finished, stands on a limit, idle.
    public var order: Int {
        switch self {
        case .waiting: return 0
        case .limitOver, .silent, .failed: return 1
        case .finished(_, _, unseen: true): return 2
        case .working, .background, .settling: return 3
        case .finished: return 4
        case .limited: return 5
        case .idle: return 6
        case .unknown: return 7
        }
    }

    /// The state in plain words; `.waiting` is worded by the session (what it waits for).
    public var label: String {
        // under a minute the time says nothing yet
        func worked(_ t: TimeInterval?) -> String { t.map { $0 >= 60 ? " · \(Fmt.duration($0))" : "" } ?? "" }
        switch self {
        case .waiting: return tr("ждёт вас", "needs you")
        case .working(let t): return tr("работает", "working") + worked(t)
        case .silent(let t, let quiet): return tr("работает", "working") + worked(t) + tr(", молчит \(Fmt.duration(quiet))", ", silent for \(Fmt.duration(quiet))")
        case .limited(let until, let auto):
            let head = until.map { tr("на лимите до \(Self.clock($0))", "on the limit until \(Self.clock($0))") } ?? tr("упёрлась в лимит", "hit the limit")
            guard let auto else { return head }
            return head + (auto ? tr(" · продолжит сама", " · continues by itself") : tr(" · сама не продолжит", " · won't continue by itself"))
        case .limitOver(let auto):
            return auto ? tr("лимит снят, но сама не продолжила", "the limit has reset, but it hasn't continued") : tr("лимит снят, можно продолжать", "the limit has reset, ready to continue")
        case .background: return tr("ход закончен, фоновая работа идёт", "turn over, background work is running")
        case .finished(let at, let t, let unseen):
            // under a minute the time says nothing yet
            let t = t.flatMap { $0 >= 60 ? $0 : nil }
            return (unseen ? tr("ответила в \(Self.clock(at)), вы ещё не смотрели", "answered at \(Self.clock(at)), not looked at yet") : tr("закончила в \(Self.clock(at))", "finished at \(Self.clock(at))")) + (t.map { tr(" · работала \(Fmt.duration($0))", " · worked \(Fmt.duration($0))") } ?? "")
        case .failed(let at): return tr("остановилась на ошибке API в \(Self.clock(at))", "stopped on an API error at \(Self.clock(at))")
        case .idle, .settling: return tr("свободна", "idle")
        case .unknown: return tr("состояние неизвестно", "status unknown")
        }
    }

    /// The popover row has room for a word or two next to the name.
    public var shortLabel: String {
        switch self {
        case .working(let t?) where t >= 60: return Fmt.duration(t)
        case .silent(_, let quiet): return tr("молчит \(Fmt.duration(quiet))", "silent \(Fmt.duration(quiet))")
        case .limited(let until, _): return until.map { tr("лимит до \(Self.clock($0))", "limit until \(Self.clock($0))") } ?? tr("на лимите", "on the limit")
        case .limitOver: return tr("лимит снят", "limit reset")
        case .background: return tr("фоновая работа", "background work")
        case .finished(let at, _, unseen: true): return tr("ответила в \(Self.clock(at))", "answered \(Self.clock(at))")
        case .finished(let at, _, _): return tr("закончила в \(Self.clock(at))", "finished \(Self.clock(at))")
        case .failed: return tr("ошибка API", "API error")
        default: return label
        }
    }

    /// "14:05"; more than 12 hours away — with the date.
    static func clock(_ d: Date, now: Date = Date()) -> String {
        abs(d.timeIntervalSince(now)) < 12 * 3600 || Calendar.current.isDate(d, inSameDayAs: now) ? Fmt.time(d) : Fmt.dateTime(d)
    }
}

extension SessionInfo {
    public var state: SessionState { .of(status: status, turn: turn, limit: limit) }
}

extension ExternalSession {
    /// nil — the plugin doesn't report the state.
    public var state: SessionState? { status == nil ? nil : .of(status: status, turn: turn, limit: limit) }
}
