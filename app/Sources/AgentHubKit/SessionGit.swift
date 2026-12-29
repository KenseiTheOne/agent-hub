import Foundation

/// `sessions[].git` and `externalSessions[].git` in `/state`: the working tree a session's folder belongs to (docs/api.md).
/// Commits are counted against the local copy of the server's branch — as of the last fetch.
public struct SessionGit: Codable, Sendable, Hashable {
    /// From this many changed files on the daemon stops counting.
    public static let dirtyCap = 1000

    /// The top folder of the working tree ("~/Projects/app").
    public var root: String?
    /// nil — a detached HEAD.
    public var branch: String?
    /// Changed files, untracked ones included; nil — not read (git was too slow).
    public var dirty: Int?
    public var ahead: Int?
    public var behind: Int?
    /// The branch tracks a server branch; with `ahead == nil` — one that is gone.
    public var upstream: Bool
    public var tag: String?
    public var sinceTag: Int?
    /// Ids of the other live sessions in the same working tree.
    public var sharedWith: [String]

    public init(root: String? = nil, branch: String?, dirty: Int? = 0, ahead: Int? = nil, behind: Int? = nil, upstream: Bool = false,
                tag: String? = nil, sinceTag: Int? = nil, sharedWith: [String] = []) {
        self.root = root; self.branch = branch; self.dirty = dirty; self.ahead = ahead; self.behind = behind; self.upstream = upstream
        self.tag = tag; self.sinceTag = sinceTag; self.sharedWith = sharedWith
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        root = try? c.decodeIfPresent(String.self, forKey: .root)
        branch = (try? c.decodeIfPresent(String.self, forKey: .branch)).flatMap { $0.isEmpty ? nil : $0 }
        dirty = try? c.decodeIfPresent(Int.self, forKey: .dirty)
        ahead = try? c.decodeIfPresent(Int.self, forKey: .ahead)
        behind = try? c.decodeIfPresent(Int.self, forKey: .behind)
        upstream = (try? c.decode(Bool.self, forKey: .upstream)) ?? false
        tag = (try? c.decodeIfPresent(String.self, forKey: .tag)).flatMap { $0.isEmpty ? nil : $0 }
        sinceTag = try? c.decodeIfPresent(Int.self, forKey: .sinceTag)
        sharedWith = (try? c.decode([String].self, forKey: .sharedWith)) ?? []
    }

    // MARK: - the row: only what is left to do

    /// The branch, or what stands in for it.
    public var branchText: String { branch ?? tr("без ветки", "no branch") }

    /// The same, cut in the middle to `max` characters: in a narrow row the branch gives way, the numbers stay.
    public func branchText(max: Int) -> String {
        let b = branchText
        guard b.count > max, max > 2 else { return b }
        let tail = (max - 1) / 2
        return b.prefix(max - 1 - tail) + "…" + b.suffix(tail)
    }

    /// What is not committed and not pushed; empty — nothing to say, the row shows the branch alone.
    public var notes: [String] {
        var out: [String] = []
        if let n = dirty, n > 0 { out.append(changesText(n)) }
        if let n = ahead, n > 0 { out.append(tr("\(n) \(pluralRu(n, "не запушен", "не запушено", "не запушено"))", "\(n) unpushed")) }
        if branch != nil, !upstream { out.append(tr("ветка не публиковалась", "branch not published")) }
        return out
    }

    private func changesText(_ n: Int) -> String {
        if n >= Self.dirtyCap { return tr("\(Self.dirtyCap)+ изменений", "\(Self.dirtyCap)+ changes") }
        return "\(n) " + plural(n, ru: ("изменение", "изменения", "изменений"), en: ("change", "changes"))
    }

    // MARK: - the tooltip: everything known

    public var details: String {
        var lines = [branch.map { tr("Ветка \($0)", "Branch \($0)") } ?? tr("Без ветки (detached HEAD)", "No branch (detached HEAD)")]
        switch dirty {
        case nil: lines.append(tr("Изменения не прочитаны: git не успел ответить", "Changes not read: git didn't answer in time"))
        case 0: lines.append(tr("Всё закоммичено", "Everything is committed"))
        case let n?: lines.append(tr("Не закоммичено: \(changesText(n))", "Not committed: \(changesText(n))"))
        }
        if let push = pushText { lines.append(push) }
        if let tag {
            let n = sinceTag ?? 0
            lines.append(n == 0 ? tr("Последний коммит — \(tag)", "The last commit is \(tag)")
                                : tr("После \(tag) — \(n) \(pluralRu(n, "коммит", "коммита", "коммитов"))", "\(n) \(n == 1 ? "commit" : "commits") after \(tag)"))
        }
        if let root { lines.append(root) }
        return lines.joined(separator: "\n")
    }

    private var pushText: String? {
        guard branch != nil else { return nil }
        guard upstream else { return tr("Ветка не публиковалась: на сервере её нет или она не привязана", "Branch not published: it isn't on the server or isn't linked to it") }
        guard let ahead else { return tr("Ветки на сервере больше нет", "The branch is gone from the server") }
        var s = ahead == 0 ? tr("Всё запушено", "Everything is pushed")
                           : tr("Не запушено: \(ahead) \(pluralRu(ahead, "коммит", "коммита", "коммитов"))", "Not pushed: \(ahead) \(ahead == 1 ? "commit" : "commits")")
        if let b = behind, b > 0 {
            s += tr(", на сервере новых: \(b) \(pluralRu(b, "коммит", "коммита", "коммитов"))", ", new on the server: \(b) \(b == 1 ? "commit" : "commits")")
        }
        return s + tr(" (по данным последнего fetch)", " (as of the last fetch)")
    }

    // MARK: - the same folder

    /// The mark in the row: "та же папка: <the first neighbour>, ещё 2"; nil — nobody else works in this tree.
    /// names — the neighbours the app knows; without any the mark says how many there are.
    public func sharedText(names: [String]) -> String? {
        let n = sharedWith.count
        guard n > 0 else { return nil }
        guard let first = names.first else {
            return tr("та же папка: ещё \(n) \(pluralRu(n, "сессия", "сессии", "сессий"))", "same folder: \(n) more \(n == 1 ? "session" : "sessions")")
        }
        return n == 1 ? tr("та же папка: \(first)", "same folder: \(first)") : tr("та же папка: \(first), ещё \(n - 1)", "same folder: \(first), \(n - 1) more")
    }

    public func sharedDetails(names: [String]) -> String {
        tr("В этой папке работают и другие сессии", "Other sessions work in this folder too") + (names.isEmpty ? "" : ": " + names.joined(separator: ", ")) + "\n"
            + tr("Они видят правки друг друга и могут закоммитить чужое", "They see each other's edits and may commit someone else's")
    }
}

extension HubStore {
    /// Names of the sessions that share a working tree with this one, of both lists.
    public func neighbours(of git: SessionGit) -> [String] {
        git.sharedWith.compactMap { id in
            sessions.first { $0.sessionId == id }?.displayName ?? state?.externalSessions.first { $0.sessionId == id }?.displayName
        }
    }
}
