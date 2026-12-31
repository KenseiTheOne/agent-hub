import Foundation

// Daemon response models, per docs/api.md (GET /state, SSE GET /events, POST /actions/:id).
// Lenient parsing: a missing field → default value, an unknown status value → unknown.
// This way a newer daemon with extra fields does not crash the app.

/// Plugin status / worst status. Severity order as in the core: ok < unknown < wait < block < error.
public enum HubStatus: String, Codable, Sendable, CaseIterable, Comparable {
    case ok, unknown, wait, block, error

    public var severity: Int {
        switch self {
        case .ok: return 0
        case .unknown: return 1
        case .wait: return 2
        case .block: return 3
        case .error: return 4
        }
    }

    public static func < (a: HubStatus, b: HubStatus) -> Bool { a.severity < b.severity }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = HubStatus(rawValue: raw) ?? .unknown
    }

    public static func worst(_ list: some Sequence<HubStatus>) -> HubStatus {
        list.reduce(.ok) { max($0, $1) }
    }
    // Labels: L10n.swift (label, hint).
}

/// Action confirmation level. The core decides; the app only displays it.
public enum ActionLevel: String, Codable, Sendable {
    case immediate, confirm
    case confirmCost = "confirm-cost"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ActionLevel(rawValue: raw) ?? .unknown
    }
}

/// A plugin offer: `offer.id` is passed to `POST /actions/:id`.
public struct Offer: Codable, Sendable, Hashable {
    public var id: String
    public var kind: String            // "effect" | "action"
    public var primitive: String?
    public var action: String?
    public var level: ActionLevel
    public var label: String?
    /// An action of a non-built-in plugin: the core accepts it only from the app (class app), even if immediate.
    public var appOnly: Bool = false
    /// `input=` (contract 3 additive): the human types the value — the app draws a text field (immediate) or asks for it in
    /// the confirmation sheet (confirm levels). nil — an ordinary button.
    public var input: OfferInput? = nil
    /// `background="true"`: pressing starts a job listed in `plugins[].jobs` (the request returns at once).
    public var background: Bool = false

    public init(id: String, kind: String, primitive: String? = nil, action: String? = nil, level: ActionLevel, label: String? = nil, appOnly: Bool = false,
                input: OfferInput? = nil, background: Bool = false) {
        self.id = id; self.kind = kind; self.primitive = primitive; self.action = action; self.level = level; self.label = label; self.appOnly = appOnly
        self.input = input; self.background = background
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        kind = (try? c.decode(String.self, forKey: .kind)) ?? "effect"
        primitive = try? c.decodeIfPresent(String.self, forKey: .primitive)
        action = try? c.decodeIfPresent(String.self, forKey: .action)
        level = (try? c.decode(ActionLevel.self, forKey: .level)) ?? .unknown
        label = try? c.decodeIfPresent(String.self, forKey: .label)
        appOnly = (try? c.decodeIfPresent(Bool.self, forKey: .appOnly)) ?? false
        input = try? c.decodeIfPresent(OfferInput.self, forKey: .input)
        background = (try? c.decodeIfPresent(Bool.self, forKey: .background)) ?? false
    }
}

/// The text field of an input action (`offer.input`, the 428 `input`): what the human types goes to the action's stdin.
/// `pattern` is the plugin's JavaScript pattern — a hint only: the core checks the text itself (`400 input:*`).
public struct OfferInput: Codable, Sendable, Hashable {
    public var placeholder: String?
    public var maxLength: Int
    public var pattern: String?

    public static let defaultMaxLength = 256

    public init(placeholder: String? = nil, maxLength: Int = OfferInput.defaultMaxLength, pattern: String? = nil) {
        self.placeholder = placeholder; self.maxLength = maxLength; self.pattern = pattern
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        placeholder = (try? c.decodeIfPresent(String.self, forKey: .placeholder)).flatMap { $0?.isEmpty == false ? $0 : nil }
        let m = (try? c.decodeIfPresent(Int.self, forKey: .maxLength)) ?? nil
        maxLength = m.map { min(4000, max(1, $0)) } ?? Self.defaultMaxLength
        pattern = (try? c.decodeIfPresent(String.self, forKey: .pattern)) ?? nil
    }

    enum CodingKeys: String, CodingKey { case placeholder, maxLength, pattern }
}

/// A running background job of a plugin (`plugins[].jobs`, `background="true"` actions): stopped by `job.cancel`.
public struct PluginJob: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var actionId: String?
    public var title: String?
    public var startedAt: String?
    public var pid: Int?

    public init(id: String, actionId: String? = nil, title: String? = nil, startedAt: String? = nil, pid: Int? = nil) {
        self.id = id; self.actionId = actionId; self.title = title; self.startedAt = startedAt; self.pid = pid
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        actionId = try? c.decodeIfPresent(String.self, forKey: .actionId)
        title = try? c.decodeIfPresent(String.self, forKey: .title)
        startedAt = try? c.decodeIfPresent(String.self, forKey: .startedAt)
        pid = try? c.decodeIfPresent(Int.self, forKey: .pid)
    }

    enum CodingKeys: String, CodingKey { case id, actionId, title, startedAt, pid }

    /// When the job started (nil — unknown or unparsable).
    public var startDate: Date? { startedAt.flatMap(ISODate.parse) }
}

/// ISO 8601 with or without fractional seconds (`2026-11-12T10:00:00.000Z`, `2026-11-12T13:00:00+03:00`).
/// The two formatters are created once and shared: making one costs far more than a parse, and the log and the
/// session list parse a date per row. They are only read after creation (`ISO8601DateFormatter` is thread-safe).
public enum ISODate {
    private nonisolated(unsafe) static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private nonisolated(unsafe) static let plain = ISO8601DateFormatter()

    public static func parse(_ s: String) -> Date? {
        let t = s.trimmingCharacters(in: .whitespaces)
        return fractional.date(from: t) ?? plain.date(from: t)
    }

    /// `2026-11-12T10:00:00Z` — the form the daemon accepts and sends.
    public static func string(_ d: Date) -> String { plain.string(from: d) }
}

/// Session mark in a plugin row: the core verifies the signature.
public struct ItemSession: Codable, Sendable, Hashable {
    public var id: String
    public var pid: Int?
    public var verified: Bool?         // nil — verification still in progress
    public var label: String?

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? ""
        pid = try? c.decodeIfPresent(Int.self, forKey: .pid)
        verified = try? c.decodeIfPresent(Bool.self, forKey: .verified)
        label = try? c.decodeIfPresent(String.self, forKey: .label)
    }
}

/// A plugin output row (SwiftBar format after parsing by the core).
public struct Item: Codable, Sendable, Hashable {
    public var title: String
    public var level: Int
    public var separator: Bool
    public var status: HubStatus?
    public var event: String?
    public var params: [String: String]
    public var offer: Offer?
    public var session: ItemSession?

    public init(title: String, level: Int = 0, separator: Bool = false, status: HubStatus? = nil, event: String? = nil,
                params: [String: String] = [:], offer: Offer? = nil) {
        self.title = title; self.level = level; self.separator = separator; self.status = status
        self.event = event; self.params = params; self.offer = offer; self.session = nil
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        title = (try? c.decode(String.self, forKey: .title)) ?? ""
        level = (try? c.decode(Int.self, forKey: .level)) ?? 0
        separator = (try? c.decode(Bool.self, forKey: .separator)) ?? false
        status = try? c.decodeIfPresent(HubStatus.self, forKey: .status)
        event = try? c.decodeIfPresent(String.self, forKey: .event)
        // parameter values are strings; anything else (number/bool) is converted to a string
        if let raw = try? c.decodeIfPresent([String: JSONValue].self, forKey: .params) {
            params = raw.compactMapValues { v in v == .null ? nil : v.display }
        } else {
            params = [:]
        }
        offer = try? c.decodeIfPresent(Offer.self, forKey: .offer)
        session = try? c.decodeIfPresent(ItemSession.self, forKey: .session)
    }

    /// SF Symbol from the SwiftBar `sfimage` parameter.
    public var sfImage: String? { params["sfimage"] }
    public var tooltip: String? { params["tooltip"] }
    public var color: String? { params["color"] }
    public var badge: String? { params["badge"] }
    /// `badgeColor=`: the badge tint (the `color=` palette); nil — the neutral badge.
    public var badgeColor: String? { params["badgeColor"].flatMap { $0.isEmpty ? nil : $0 } }
    /// `iconColor=`: colors only the `sfimage` icon; the title keeps `color=` (or the default).
    public var iconColor: String? { params["iconColor"].flatMap { $0.isEmpty ? nil : $0 } }
    /// `link=true` on a line with `href=`/`effect=`: drawn as a text link instead of a capsule button.
    public var isLink: Bool { params["link"] == "true" }
    /// Number card (`stat="Next run"`): the row title is the value, `stat` the caption, `note` the line below it.
    public var stat: String? { params["stat"].flatMap { $0.isEmpty ? nil : $0 } }
    /// A short note to the right of or below the row (`note="resets in 2 h"`).
    public var note: String? { params["note"].flatMap { $0.isEmpty ? nil : $0 } }
    /// Fill bar 0…100 (`gauge=62`); in the first header row it is a ring on the plugin page.
    public var gauge: Double? { params["gauge"].flatMap(Double.init).map { min(100, max(0, $0)) } }
    /// Caption under the number in the ring (`gaugeLabel="week"`).
    public var gaugeLabel: String? { params["gaugeLabel"] }
    /// The row's children as a strip of cells (`strip=true`), for example "Recent runs".
    public var isStrip: Bool { params["strip"] == "true" }
    /// The row's children at the second level, collapsed (`details=true`): process ids, schedules, internals.
    public var isDetails: Bool { params["details"] == "true" }

    // Controls (hub 0.1.1, optional within contract 3: an older hub draws the children as plain lines and buttons).
    /// `segment=true`: the line's children form a segmented control; `selected=true` marks the current child.
    public var isSegment: Bool { params["segment"] == "true" }
    /// `select=true`: the line's children form a popup button (the current child and a menu of the others).
    public var isSelect: Bool { params["select"] == "true" }
    /// `toggle=on|off`: a switch drawn in that state; a click runs the line's own offer. nil — not a toggle.
    public var toggleState: Bool? {
        switch params["toggle"] {
        case "on": return true
        case "off": return false
        default: return nil
        }
    }
    /// `table=true`: the line's children are table rows.
    public var isTable: Bool { params["table"] == "true" }
    /// `columns="Tab¦State¦Model"` on a table line: the column titles.
    public var columns: [String] { Item.splitCells(params["columns"]) }
    /// `cells="idle¦Opus 5.5"` on a table row: the columns after the first one (the first is the title).
    public var cells: [String] { Item.splitCells(params["cells"]) }
    /// `cellColors="¦#FFB454"`: a color per `cells` entry; empty — the default color (nil).
    public var cellColors: [String?] { Item.splitCells(params["cellColors"]).map { $0.isEmpty ? nil : $0 } }
    /// `selected=true`: the current child of a segment or a select.
    public var isSelected: Bool { params["selected"] == "true" }
    /// `icon=true`: an icon-only button (`sfimage`), the title is its tooltip and accessibility label.
    public var isIconOnly: Bool { params["icon"] == "true" }
    /// `group=true` on a table row: a collapsible subheading whose children are rows.
    public var isGroup: Bool { params["group"] == "true" }
    /// `header=true` on a direct child of a table with an offer: a button to the right of the table title.
    public var isHeader: Bool { params["header"] == "true" }

    // Charts (hub 0.1.3, optional within contract 3: an older hub draws the lines as plain text).
    /// `chart=bars` (no children needed) or `chart=share` (the children are the parts); nil — no chart or an unknown kind.
    public var chartKind: PluginChartKind? { params["chart"].flatMap(PluginChartKind.init(rawValue:)) }
    /// `bar=0…100`: a thin progress bar on a body line or a table row (`color=` tints it); nil — none or not a number.
    public var bar: Double? {
        guard let v = params["bar"].flatMap({ Double($0.trimmingCharacters(in: .whitespaces)) }), v.isFinite else { return nil }
        return min(100, max(0, v))
    }
    /// `barColumn=<n>` on a table or a table row: the 1-based column (1 is the title column) that holds the row's `bar=`.
    public var barColumn: Int? { params["barColumn"].flatMap { Int($0.trimmingCharacters(in: .whitespaces)) }.flatMap { $0 >= 1 ? $0 : nil } }
    /// `spark="v1,v2,…"` on the first header line: a mini bar sparkline in the page header and the popover tile.
    public var spark: [Double] { Item.splitNumbers(params["spark"]) }
    /// `sparkAvg=<number>`: a dashed average line on the header sparkline; bars above it are tinted.
    public var sparkAvg: Double? { params["sparkAvg"].flatMap { Double($0.trimmingCharacters(in: .whitespaces)) }.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } }
    /// `sparkLabel=` / `sparkNote=`: small captions left and right above the header sparkline ("14 days", "avg $342 a day").
    public var sparkLabel: String? { params["sparkLabel"].flatMap { $0.isEmpty ? nil : $0 } }
    public var sparkNote: String? { params["sparkNote"].flatMap { $0.isEmpty ? nil : $0 } }
    /// `sparkMax=<number>`: a fixed top for the header sparkline (bars above it are clipped at the top); nil — autoscale.
    public var sparkMax: Double? { Item.positive(params["sparkMax"]) }
    /// `until=<ISO-8601>` on the first header line: the app counts down to that moment (tile value, page header).
    public var until: Date? { params["until"].flatMap(ISODate.parse) }
    /// `font=mono`: the line title in a monospaced font.
    public var isMono: Bool { params["font"]?.trimmingCharacters(in: .whitespaces).lowercased() == "mono" }

    /// A positive finite number from a parameter value; anything else — nil.
    public static func positive(_ raw: String?) -> Double? {
        raw.flatMap { Double($0.trimmingCharacters(in: .whitespaces)) }.flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
    }

    /// `"3,1.5,,x"` → [3, 1.5, 0, 0]: comma-separated numbers; an empty or broken entry keeps its place as 0, negative and
    /// non-finite values are 0. nil or "" → [].
    public static func splitNumbers(_ raw: String?) -> [Double] {
        guard let raw, !raw.trimmingCharacters(in: .whitespaces).isEmpty else { return [] }
        return raw.split(separator: ",", omittingEmptySubsequences: false).map { s in
            let v = Double(s.trimmingCharacters(in: .whitespaces)) ?? 0
            return v.isFinite && v > 0 ? v : 0
        }
    }

    /// Short labels: `¦`-separated when the value has a `¦`, otherwise comma-separated (`"29,30,31"`).
    public static func splitLabels(_ raw: String?) -> [String] {
        guard let raw, !raw.isEmpty else { return [] }
        if raw.contains(cellSeparator) { return splitCells(raw) }
        return raw.split(separator: ",", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
    }

    /// Tooltips: entries separated by `¦`, a line break inside an entry written as the two characters `\n`.
    public static func splitTips(_ raw: String?) -> [String] {
        guard let raw, !raw.isEmpty else { return [] }
        return raw.split(separator: cellSeparator, omittingEmptySubsequences: false).map {
            $0.replacingOccurrences(of: "\\n", with: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    /// The cell separator in `columns=`, `cells=`, `cellColors=`: `¦` (U+00A6), the same character plugins already use
    /// in place of `|` in titles.
    public static let cellSeparator: Character = "\u{00A6}"

    /// `a¦b¦¦c` → ["a", "b", "", "c"] (empty entries kept: they hold their place); nil or "" → [].
    public static func splitCells(_ raw: String?) -> [String] {
        guard let raw, !raw.isEmpty else { return [] }
        return raw.split(separator: cellSeparator, omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
    }
}

public struct PluginAction: Codable, Sendable, Hashable {
    public var id: String
    public var level: ActionLevel
    public var title: String?
    /// `input=`: the human types the value (contract 3 additive).
    public var input: OfferInput?
    /// `background="true"`: a job, not a click-and-done command.
    public var background: Bool?
    /// `net="none"`: the action promised not to use the plugin's network.
    public var net: String?
}

/// Plugin tier. The daemon decides it: install location (app directory, `Plugins/local`) and the signed registry
/// index (`plugins.lock`), never the plugin's own metadata. The app only displays it.
public enum PluginTier: String, Codable, Sendable, Hashable {
    /// own — an own plugin from a local folder that a human approved in the app (trusted like an official one).
    case builtin, official, own, community, local

    /// `tier` from the daemon response; for an old daemon without it, derived from `source` and `official`.
    public init(tier: String?, source: String, official: Bool) {
        if let t = tier, let v = PluginTier(rawValue: t) { self = v; return }
        switch source {
        case "builtin": self = .builtin
        case "local": self = .local
        default: self = official ? .official : .community
        }
    }

    /// Whether it can be removed from the manager: anything installed by the manager (official and third-party). Built-in ones ship
    /// with the app; `Plugins/local` is the developer directory.
    public var removable: Bool { self == .official || self == .own || self == .community }
}

/// Plugin state in the snapshot.
public struct PluginState: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var source: String          // builtin | installed | local
    public var tier: PluginTier
    public var trusted: Bool
    public var file: String?
    public var type: String            // standard | streamable
    public var title: String
    /// Description from the metadata (<agenthub.desc>, in the hub language).
    public var desc: String?
    /// Custom status labels (<agenthub.status>): ok|wait|… → { label, hint }.
    public var statusLabels: [String: StatusLabel]
    public var version: String?
    /// Author from the metadata: name and GitHub login.
    public var author: PluginAuthor?
    public var interval: String?
    public var schedule: String?
    public var effects: [String]
    public var actions: [PluginAction]
    public var status: HubStatus
    public var error: String?
    public var lastRunAt: String?
    public var durationMs: Double?
    public var pid: Int?
    public var events: [String]
    public var header: [Item]
    public var body: [Item]
    /// Plugin icon (`<agenthub.icon>`, contract 2); nil if not declared: a neutral icon.
    public var icon: PluginIcon?
    /// Minimum contract version the plugin declared (1 if not declared); an older daemon gives nil.
    public var contract: Int?
    /// Running background jobs (`background="true"` actions); an older daemon — empty.
    public var jobs: [PluginJob] = []
    /// An installed registry plugin: the registry it came from (G19); `registryLabel` nil — only the default registry.
    public var registry: String? = nil
    public var registryLabel: String? = nil

    public init(id: String, title: String, status: HubStatus, header: [Item] = [], body: [Item] = [], source: String = "builtin", icon: PluginIcon? = nil) {
        self.id = id; self.source = source; self.tier = PluginTier(tier: nil, source: source, official: false)
        self.trusted = source == "builtin"; self.file = nil; self.type = "standard"
        self.title = title; self.desc = nil; self.statusLabels = [:]; self.version = nil; self.author = nil; self.interval = nil; self.schedule = nil; self.effects = []; self.actions = []
        self.status = status; self.error = nil; self.lastRunAt = nil; self.durationMs = nil; self.pid = nil; self.events = []
        self.header = header; self.body = body; self.icon = icon; self.contract = nil
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        icon = try? c.decodeIfPresent(PluginIcon.self, forKey: .icon)
        contract = try? c.decodeIfPresent(Int.self, forKey: .contract)
        source = (try? c.decode(String.self, forKey: .source)) ?? "builtin"
        let extra = try decoder.container(keyedBy: ExtraKeys.self)
        tier = PluginTier(tier: try? c.decodeIfPresent(String.self, forKey: .tier), source: source,
                          official: (try? extra.decode(Bool.self, forKey: .official)) ?? false)
        trusted = (try? c.decode(Bool.self, forKey: .trusted)) ?? false
        file = try? c.decodeIfPresent(String.self, forKey: .file)
        type = (try? c.decode(String.self, forKey: .type)) ?? "standard"
        title = (try? c.decode(String.self, forKey: .title)) ?? id
        desc = try? c.decodeIfPresent(String.self, forKey: .desc)
        statusLabels = (try? c.decode([String: StatusLabel].self, forKey: .statusLabels)) ?? [:]
        version = try? c.decodeIfPresent(String.self, forKey: .version)
        author = (try? c.decodeIfPresent(PluginAuthor.self, forKey: .author)).flatMap { $0.isEmpty ? nil : $0 }
        interval = try? c.decodeIfPresent(String.self, forKey: .interval)
        schedule = try? c.decodeIfPresent(String.self, forKey: .schedule)
        effects = (try? c.decode([String].self, forKey: .effects)) ?? []
        actions = (try? c.decode([PluginAction].self, forKey: .actions)) ?? []
        status = (try? c.decode(HubStatus.self, forKey: .status)) ?? .unknown
        error = try? c.decodeIfPresent(String.self, forKey: .error)
        lastRunAt = try? c.decodeIfPresent(String.self, forKey: .lastRunAt)
        durationMs = try? c.decodeIfPresent(Double.self, forKey: .durationMs)
        pid = try? c.decodeIfPresent(Int.self, forKey: .pid)
        events = (try? c.decode([String].self, forKey: .events)) ?? []
        header = (try? c.decode([Item].self, forKey: .header)) ?? []
        body = (try? c.decode([Item].self, forKey: .body)) ?? []
        jobs = (try? c.decode([PluginJob].self, forKey: .jobs)) ?? []
        registry = try? c.decodeIfPresent(String.self, forKey: .registry)
        registryLabel = RegistrySource.label(try? c.decodeIfPresent(String.self, forKey: .registryLabel))
    }

    /// Menu line: the first non-empty header row, otherwise the plugin name.
    public var headline: String {
        header.first(where: { !$0.separator && !$0.title.isEmpty })?.title ?? title
    }

    /// Daemon response fields that are not among the properties (an old daemon without `tier`).
    private enum ExtraKeys: String, CodingKey { case official }

    /// The tier is marked in the UI.
    public var sourceLabel: String { tier.label }
}

/// A plugin icon declared by the plugin itself (`<agenthub.icon symbol="…" color="#RRGGBB">`, contract 2): SF Symbol name and
/// tile color. The hub knows no specific plugins' icons; an invalid declaration is not parsed and gives a neutral icon.
public struct PluginIcon: Codable, Sendable, Hashable {
    public var symbol: String
    public var color: String?

    public init?(symbol: String, color: String? = nil) {
        guard Self.validSymbol(symbol), color.map(Self.validColor) ?? true else { return nil }
        self.symbol = symbol; self.color = color?.uppercased()
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let s = try c.decode(String.self, forKey: .symbol)
        let col = try? c.decodeIfPresent(String.self, forKey: .color)
        guard Self.validSymbol(s) else { throw DecodingError.dataCorruptedError(forKey: .symbol, in: c, debugDescription: "symbol") }
        symbol = s
        color = col.flatMap { Self.validColor($0) ? $0.uppercased() : nil }
    }

    enum CodingKeys: String, CodingKey { case symbol, color }

    /// The same rules as the daemon (`daemon/lib/meta.mjs` ICON_SYMBOL_RE / ICON_COLOR_RE).
    public static func validSymbol(_ s: String) -> Bool {
        s.count <= 64 && s.range(of: #"^[a-z0-9]+(\.[a-z0-9]+){0,7}$"#, options: .regularExpression) != nil
    }
    public static func validColor(_ s: String) -> Bool { s.range(of: #"^#[0-9A-Fa-f]{6}$"#, options: .regularExpression) != nil }

    /// Color as the number 0xRRGGBB; nil if not declared.
    public var rgb: UInt32? { color.flatMap { UInt32($0.dropFirst(), radix: 16) } }
}

/// A Claude Code session from the core registry (signature-verified only).
public struct SessionInfo: Codable, Sendable, Hashable, Identifiable {
    public var sessionId: String
    public var pid: Int?
    public var startSec: Double?
    public var status: String?         // busy | waiting | idle
    public var waitingFor: String?
    public var name: String?
    public var cwd: String?
    /// Where the session works now, when that is another folder than the one it was started in.
    public var workCwd: String?
    /// The folder a row shows.
    public var folder: String? { workCwd ?? cwd }
    public var kind: String?
    public var surfaceId: String?
    public var workspaceId: String?
    public var sources: [String]
    public var interactive: Bool
    public var updatedAt: Double?
    /// Effort of the last turn (low | medium | high | xhigh | max), from the session transcript (claude-sessions plugin,
    /// metadata fields only). May be stale for an idle session. nil means unknown.
    public var effort: String?
    /// ⚡ultracode from the last marker in the transcript; nil if there are no markers.
    public var ultracode: Bool?
    /// The core terminal layer found the session's tab (`terminal` is its adapter id, for example "tmux") and the adapter can
    /// jump to it: the "Go to tab" button via `session.focus`. nil means an older daemon (no field).
    public var terminal: String?
    public var focusable: Bool?
    /// The session's terminal with what it supports (`terminalInfo`, since the terminal layer has several adapters). nil means
    /// no adapter knows the tab, or an older daemon.
    public var terminalInfo: SessionTerminal?
    /// How long it works, since when it is silent, when it finished; the usage limit it stands on. nil — nothing to say, or an
    /// older daemon.
    public var turn: SessionTurn?
    public var limit: SessionLimit?
    /// The working tree of the session's folder (SessionGit.swift); nil — not a repository, not known, or an older daemon.
    public var git: SessionGit?

    public var id: String { sessionId }

    public init(sessionId: String, status: String?, name: String? = nil, cwd: String? = nil, surfaceId: String? = nil, effort: String? = nil, ultracode: Bool? = nil) {
        self.sessionId = sessionId; self.status = status; self.sources = []; self.interactive = false
        self.name = name; self.cwd = cwd; self.surfaceId = surfaceId; self.effort = effort; self.ultracode = ultracode
    }

    /// Known effort levels; anything else is not shown.
    public static let effortLevels = ["low", "medium", "high", "xhigh", "max"]

    /// Effort capsule: the level, if known.
    public var effortLabel: String? { effort.flatMap { Self.effortLevels.contains($0) ? $0 : nil } }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = (try? c.decode(String.self, forKey: .sessionId)) ?? ""
        pid = try? c.decodeIfPresent(Int.self, forKey: .pid)
        startSec = try? c.decodeIfPresent(Double.self, forKey: .startSec)
        status = try? c.decodeIfPresent(String.self, forKey: .status)
        waitingFor = try? c.decodeIfPresent(String.self, forKey: .waitingFor)
        name = try? c.decodeIfPresent(String.self, forKey: .name)
        cwd = try? c.decodeIfPresent(String.self, forKey: .cwd)
        workCwd = try? c.decodeIfPresent(String.self, forKey: .workCwd)
        kind = try? c.decodeIfPresent(String.self, forKey: .kind)
        surfaceId = try? c.decodeIfPresent(String.self, forKey: .surfaceId)
        workspaceId = try? c.decodeIfPresent(String.self, forKey: .workspaceId)
        sources = (try? c.decode([String].self, forKey: .sources)) ?? []
        interactive = (try? c.decode(Bool.self, forKey: .interactive)) ?? false
        updatedAt = try? c.decodeIfPresent(Double.self, forKey: .updatedAt)
        effort = try? c.decodeIfPresent(String.self, forKey: .effort)
        ultracode = try? c.decodeIfPresent(Bool.self, forKey: .ultracode)
        terminal = try? c.decodeIfPresent(String.self, forKey: .terminal)
        focusable = try? c.decodeIfPresent(Bool.self, forKey: .focusable)
        terminalInfo = try? c.decodeIfPresent(SessionTerminal.self, forKey: .terminalInfo)
        turn = try? c.decodeIfPresent(SessionTurn.self, forKey: .turn)
        limit = try? c.decodeIfPresent(SessionLimit.self, forKey: .limit)
        git = try? c.decodeIfPresent(SessionGit.self, forKey: .git)
    }

    public var isWaiting: Bool { status == "waiting" }
}

public struct PrimitiveInfo: Codable, Sendable, Hashable {
    public var name: String
    public var level: ActionLevel
    public var remoteAllowed: Bool
    public var appOnly: Bool
    /// Works while the hub is paused (the daemon sends the field since 2026-11-05; nil means an old daemon, and the app uses its own list).
    public var safeUnderEstop: Bool?
    /// A deprecated alias of another primitive (`cmux.focus` → `terminal.focus`); nil for a regular primitive.
    public var aliasOf: String?

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        level = (try? c.decode(ActionLevel.self, forKey: .level)) ?? .unknown
        remoteAllowed = (try? c.decode(Bool.self, forKey: .remoteAllowed)) ?? false
        appOnly = (try? c.decode(Bool.self, forKey: .appOnly)) ?? false
        safeUnderEstop = try? c.decodeIfPresent(Bool.self, forKey: .safeUnderEstop)
        aliasOf = try? c.decodeIfPresent(String.self, forKey: .aliasOf)
    }
}

/// Our peer class as the daemon sees us (`app` is needed for confirmations).
public struct PeerInfo: Codable, Sendable, Hashable {
    public var `class`: String
    public var reason: String?

    public init(class cls: String, reason: String?) { self.class = cls; self.reason = reason }

    public var isApp: Bool { self.class == "app" }
}

/// What is pinned in the daemon's `requirements.app` and when (`appPin` in `GET /state`, event `app-pin.changed`).
/// `kind`: `cdhash` (ad hoc build by cdhash, the default), `cert` (certificate), `other`, `none`.
/// `by`/`under` as reported by whoever wrote config.json (`agenthub pin-app`, from a terminal / from under Claude Code).
public struct AppPinInfo: Codable, Sendable, Hashable {
    public var kind: String
    public var fingerprint: String
    public var changedAt: String?
    public var by: String?
    public var under: String?
    public var source: String?
    /// Fingerprint before this change: `none` means the first pin, `unknown` means the daemon does not remember; nil means a daemon older than 2026-11-05.
    public var old: String?
    /// The bundle the daemon launches at start and after a crash (`appPin.path`); nil means no path (`--cert` mode,
    /// an entry from before 2026-11-06) or an older daemon.
    public var path: String?

    public init(kind: String, fingerprint: String, changedAt: String? = nil, by: String? = nil, under: String? = nil, source: String? = nil, old: String? = nil, path: String? = nil) {
        self.kind = kind; self.fingerprint = fingerprint; self.changedAt = changedAt; self.by = by; self.under = under; self.source = source; self.old = old; self.path = path
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = (try? c.decode(String.self, forKey: .kind)) ?? "none"
        fingerprint = (try? c.decode(String.self, forKey: .fingerprint)) ?? "none"
        changedAt = try? c.decodeIfPresent(String.self, forKey: .changedAt)
        by = try? c.decodeIfPresent(String.self, forKey: .by)
        under = try? c.decodeIfPresent(String.self, forKey: .under)
        source = try? c.decodeIfPresent(String.self, forKey: .source)
        old = try? c.decodeIfPresent(String.self, forKey: .old)
        path = try? c.decodeIfPresent(String.self, forKey: .path)
    }

    /// First pin: there was no requirement before (or the daemon does not remember what it was), so not "rebuilt".
    /// One rule for the panel banner, the journal label (`L10n.typeLabel`) and the daemon push (`services/push.mjs`).
    public var isFirstPin: Bool { old.map(Self.isFirstPin(old:)) ?? false }
    /// `old` is the previous fingerprint from `app-pin.changed` / a journal entry: `none` means none, `unknown` means the daemon does not remember.
    public static func isFirstPin(old: String) -> Bool { old == "none" || old == "unknown" }

    /// Short fingerprint: `cdhash 1347dd31e6cd…`.
    public var shortFingerprint: String {
        guard let i = fingerprint.firstIndex(of: ":") else { return fingerprint }
        let kindName = String(fingerprint[..<i])
        let value = fingerprint[fingerprint.index(after: i)...]
        return "\(kindName) \(value.prefix(12))…"
    }

    /// Time of the last requirement change.
    public var changedDate: Date? {
        guard let changedAt else { return nil }
        return ISODate.parse(changedAt)
    }

    /// Changed recently (within a day by default): the panel line is shown prominently.
    public func isRecent(now: Date = Date(), within: TimeInterval = 24 * 3600) -> Bool {
        guard let d = changedDate else { return false }
        return now.timeIntervalSince(d) < within
    }
}

/// The `GET /state` snapshot.
public struct HubState: Codable, Sendable, Hashable {
    public var version: String?
    /// Plugin contract version the daemon understands (`/state.contract`; contract 2 since 2026-11-09). nil means an older daemon.
    public var contract: Int?
    public var now: String?
    public var pid: Int?
    public var seq: Int
    public var estop: Bool
    public var status: HubStatus
    public var waitingSessions: Int
    public var plugins: [PluginState]
    public var sessions: [SessionInfo]
    public var primitives: [PrimitiveInfo]
    public var peer: PeerInfo?
    public var appPin: AppPinInfo?
    /// Hub language: the setting and the effective one (`GET /state.lang`).
    public var lang: LangInfo?
    /// Where the hub lives: directory, whether it is a test one, where built-in plugins come from (`GET /state.hub`).
    public var hub: HubInfo?
    /// The cmux bridge (`GET /state.bridge`): whether it is connected and how to start it — the cmux terminal adapter's detail.
    /// nil means the daemon has no actions service.
    public var bridge: BridgeInfo?
    /// Terminal adapters (`GET /state.terminals`): what each supports, whether it can run now, where a new session opens.
    /// nil means an older daemon (one terminal, cmux).
    public var terminals: TerminalsInfo?
    /// Available registry plugin updates (`GET /state.pluginUpdates`, event `plugins.updates`). nil means the daemon
    /// has no plugins service (or is old).
    public var pluginUpdates: PluginUpdates?
    /// Update of the hub itself (`GET /state.hubUpdate`, event `hub-update.status`; docs/hub-updates.md). nil means the
    /// daemon has no hub-update service (or is old).
    public var hubUpdate: HubUpdateInfo?
    /// "Launch at login" (`GET /state.launchAtLogin`, `settings.json → launchAtLogin`; decision 2026-11-07): the daemon +
    /// app pair. nil means an older daemon.
    public var launchAtLogin: LaunchAtLoginInfo?
    /// "Settings → Notifications" (`GET /state.notifications`, `settings.json → notifications`; 2026-11-09): the master
    /// switch, kinds, quiet hours, security exceptions. nil means an older daemon.
    public var notifications: NotificationsInfo?
    /// Whether the computer can be shut down (`GET /state.idle`, event `idle.verdict`; the daemon's idle service). nil means no service
    /// or an older daemon: the icon and popover behave as before.
    public var idle: IdleVerdict?
    /// OAuth connections to external services (`GET /state.connections`, event `connections.changed`; the daemon's oauth
    /// service): those declared by installed plugins (`<agenthub.connection>`). nil means no service or an older daemon.
    public var connections: [ConnectionInfo]?
    /// Own plugins from local folders (`GET /state.ownPlugins`, plugins service, 2026-11-09): install requests waiting
    /// for a human in the app, and own plugins whose folder is gone or broken. nil means an older daemon.
    public var ownPlugins: OwnPluginsInfo?
    /// Sessions of other (non-Claude) agents that trusted plugins report (`GET /state.externalSessions`, event
    /// `sessions.external`; hub 0.1.3+). Only "Go to tab" applies to them. Empty — none or an older daemon.
    public var externalSessions: [ExternalSession] = []
    /// External daemon extensions waiting for or holding a human's approval (`GET /state.extensions`, event
    /// `extensions.changed`; G4). nil — an older daemon.
    public var extensions: ExtensionsInfo?
    /// State files the daemon could not read when it started and went on without (`GET /state.damagedFiles`). The fact
    /// stays until the daemon restarts. Empty — all read fine, or an older daemon.
    public var damagedFiles: [DamagedFile] = []
    /// Registries whose key in `config.json` is not the one the hub accepted (`GET /state.registryKeys`, event
    /// `plugins.registry-keys`; RegistryKeys.swift). Empty — nothing waits; nil — no plugins service or an older daemon.
    public var registryKeys: [RegistryKeyChange]? = nil
    /// Limits the shell shows next to what it starts (`GET /state.limits`). nil — an older daemon.
    public var limits: HubLimits? = nil
    /// The Claude Code hook as this hub sees it (`GET /state.hook`). nil — an older daemon: the shell says nothing.
    public var hook: HookInfo? = nil
    /// Connecting the hook with a button (`GET /state.hookSetup`, event `hook.setup`; HookSetup.swift). nil — an older
    /// daemon or no service: only the command to copy.
    public var hookSetup: HookSetupInfo? = nil
    /// Every built-in plugin with its on/off switch (`GET /state.builtinPlugins`, events `plugins.held` and `settings.changed`).
    /// nil — an older daemon: the Plugins page shows built-ins without switches.
    public var builtinPlugins: [BuiltinPluginInfo]? = nil
    /// Plugins found but not run — turned off or missing a declared requirement (`GET /state.heldPlugins`, event `plugins.held`).
    public var heldPlugins: [HeldPluginInfo] = []
    /// "Stay awake with the lid closed" (`GET /state.awake`, event `awake`; Awake.swift). nil — an older daemon: no
    /// switch anywhere, the same as a machine without a lid.
    public var awake: AwakeInfo? = nil

    public init(plugins: [PluginState] = [], sessions: [SessionInfo] = [], estop: Bool = false, seq: Int = 0) {
        self.version = nil; self.contract = nil; self.now = nil; self.pid = nil; self.seq = seq; self.estop = estop
        self.plugins = plugins; self.sessions = sessions; self.primitives = []; self.peer = nil; self.appPin = nil; self.lang = nil; self.hub = nil; self.bridge = nil; self.terminals = nil; self.pluginUpdates = nil
        self.hubUpdate = nil
        self.launchAtLogin = nil
        self.notifications = nil
        self.idle = nil
        self.connections = nil
        self.ownPlugins = nil
        self.status = HubStatus.worst(plugins.map(\.status))
        self.waitingSessions = sessions.filter(\.isWaiting).count
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try? c.decodeIfPresent(String.self, forKey: .version)
        contract = try? c.decodeIfPresent(Int.self, forKey: .contract)
        now = try? c.decodeIfPresent(String.self, forKey: .now)
        pid = try? c.decodeIfPresent(Int.self, forKey: .pid)
        seq = (try? c.decode(Int.self, forKey: .seq)) ?? 0
        estop = (try? c.decode(Bool.self, forKey: .estop)) ?? false
        plugins = (try? c.decode([PluginState].self, forKey: .plugins)) ?? []
        sessions = (try? c.decode([SessionInfo].self, forKey: .sessions)) ?? []
        primitives = (try? c.decode([PrimitiveInfo].self, forKey: .primitives)) ?? []
        peer = try? c.decodeIfPresent(PeerInfo.self, forKey: .peer)
        appPin = try? c.decodeIfPresent(AppPinInfo.self, forKey: .appPin)
        lang = try? c.decodeIfPresent(LangInfo.self, forKey: .lang)
        hub = try? c.decodeIfPresent(HubInfo.self, forKey: .hub)
        bridge = try? c.decodeIfPresent(BridgeInfo.self, forKey: .bridge)
        terminals = try? c.decodeIfPresent(TerminalsInfo.self, forKey: .terminals)
        pluginUpdates = try? c.decodeIfPresent(PluginUpdates.self, forKey: .pluginUpdates)
        hubUpdate = try? c.decodeIfPresent(HubUpdateInfo.self, forKey: .hubUpdate)
        launchAtLogin = try? c.decodeIfPresent(LaunchAtLoginInfo.self, forKey: .launchAtLogin)
        notifications = try? c.decodeIfPresent(NotificationsInfo.self, forKey: .notifications)
        idle = try? c.decodeIfPresent(IdleVerdict.self, forKey: .idle)
        connections = try? c.decodeIfPresent([ConnectionInfo].self, forKey: .connections)
        ownPlugins = try? c.decodeIfPresent(OwnPluginsInfo.self, forKey: .ownPlugins)
        externalSessions = c.lossyList(ExternalSession.self, forKey: .externalSessions) ?? []
        extensions = try? c.decodeIfPresent(ExtensionsInfo.self, forKey: .extensions)
        damagedFiles = c.lossyList(DamagedFile.self, forKey: .damagedFiles) ?? []
        registryKeys = c.lossyList(RegistryKeyChange.self, forKey: .registryKeys)
        limits = try? c.decodeIfPresent(HubLimits.self, forKey: .limits)
        hook = try? c.decodeIfPresent(HookInfo.self, forKey: .hook)
        hookSetup = try? c.decodeIfPresent(HookSetupInfo.self, forKey: .hookSetup)
        builtinPlugins = c.lossyList(BuiltinPluginInfo.self, forKey: .builtinPlugins)
        heldPlugins = c.lossyList(HeldPluginInfo.self, forKey: .heldPlugins) ?? []
        awake = try? c.decodeIfPresent(AwakeInfo.self, forKey: .awake)
        status = (try? c.decode(HubStatus.self, forKey: .status)) ?? HubStatus.worst(plugins.map(\.status))
        waitingSessions = (try? c.decode(Int.self, forKey: .waitingSessions)) ?? sessions.filter(\.isWaiting).count
    }

    /// Plugins for the menu: those needing attention first (by descending severity), otherwise in the daemon's order.
    public var pluginsByAttention: [PluginState] { Self.byAttention(plugins) }

    /// Those needing attention first (by descending severity), otherwise in the order given.
    public static func byAttention(_ plugins: [PluginState]) -> [PluginState] {
        plugins.enumerated()
            .sorted { a, b in
                a.element.status != b.element.status ? a.element.status > b.element.status : a.offset < b.offset
            }
            .map(\.element)
    }
}

/// `/state.limits`: `actionTimeoutMs` — how long one plugin action may run before the hub kills it
/// (`config.json` → `plugins.actionTimeoutMs`). A missing or non-positive number is no limit known.
public struct HubLimits: Codable, Sendable, Hashable {
    public var actionTimeoutMs: Double?

    public init(actionTimeoutMs: Double? = nil) { self.actionTimeoutMs = actionTimeoutMs }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        actionTimeoutMs = ((try? c.decodeIfPresent(Double.self, forKey: .actionTimeoutMs)) ?? nil).flatMap { $0 > 0 ? $0 : nil }
    }

    enum CodingKeys: String, CodingKey { case actionTimeoutMs }
}

/// `/state.hook`: whether a verified Claude Code hook event has ever reached this hub (`installed`), the last one at
/// `lastEventAt`; `reason` comes only with `installed: false` (`no-events`; new codes may be added). The hub does not
/// read Claude Code's settings, so "not installed" means "never heard from".
public struct HookInfo: Codable, Sendable, Hashable {
    public var installed: Bool
    public var lastEventAt: String?
    public var reason: String?
    /// The command that installs the hook, as the daemon gives it; nil — a daemon without the field.
    public var installCommand: String?

    public init(installed: Bool, lastEventAt: String? = nil, reason: String? = nil, installCommand: String? = nil) {
        self.installed = installed; self.lastEventAt = lastEventAt; self.reason = reason; self.installCommand = installCommand
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // without a readable `installed` there is no fact to show: the whole field is dropped (HubState: try?)
        installed = try c.decode(Bool.self, forKey: .installed)
        lastEventAt = try? c.decodeIfPresent(String.self, forKey: .lastEventAt)
        reason = try? c.decodeIfPresent(String.self, forKey: .reason)
        installCommand = try? c.decodeIfPresent(String.self, forKey: .installCommand)
    }

    enum CodingKeys: String, CodingKey { case installed, lastEventAt, reason, installCommand }
}

/// A state file the daemon found broken at start (`/state.damagedFiles[]`): `file` and `backup` are names inside the
/// hub directory (`backup` — the kept copy of the broken bytes, `<file>.bad`; nil — no copy could be made), `detail` —
/// what the parser said, `at` — when it was noticed.
public struct DamagedFile: Codable, Sendable, Hashable, Identifiable {
    public var file: String
    public var backup: String?
    public var detail: String?
    public var at: String?
    public var id: String { file }

    public init(file: String, backup: String? = nil, detail: String? = nil, at: String? = nil) {
        self.file = file; self.backup = backup; self.detail = detail; self.at = at
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        file = try c.decode(String.self, forKey: .file)
        backup = (try? c.decodeIfPresent(String.self, forKey: .backup)).flatMap { $0.isEmpty ? nil : $0 }
        detail = (try? c.decodeIfPresent(String.self, forKey: .detail)).flatMap { $0.isEmpty ? nil : $0 }
        at = try? c.decodeIfPresent(String.self, forKey: .at)
    }

    enum CodingKeys: String, CodingKey { case file, backup, detail, at }
}

/// A non-Claude agent session (`/state.externalSessions[]`): a trusted plugin's `agentSession=<id> pid=<pid>` line. No
/// signature check, so the only operation is `session.focus` (when `focusable`).
public struct ExternalSession: Codable, Sendable, Hashable, Identifiable {
    public var sessionId: String
    public var pid: Int?
    public var agent: String?
    public var name: String?
    /// The plugin that reports it.
    public var owner: String?
    public var terminal: String?
    public var focusable: Bool
    public var terminalInfo: SessionTerminal?
    /// busy | waiting | idle, the turn and the limit — when the plugin reports them (hub 0.1.22+).
    public var status: String?
    public var turn: SessionTurn?
    public var limit: SessionLimit?
    /// The working tree of the agent's folder, as in `SessionInfo.git`.
    public var git: SessionGit?
    public var id: String { sessionId }

    public init(sessionId: String, pid: Int? = nil, agent: String? = nil, name: String? = nil, owner: String? = nil, terminal: String? = nil,
                focusable: Bool = false, terminalInfo: SessionTerminal? = nil) {
        self.sessionId = sessionId; self.pid = pid; self.agent = agent; self.name = name; self.owner = owner; self.terminal = terminal
        self.focusable = focusable; self.terminalInfo = terminalInfo
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        pid = try? c.decodeIfPresent(Int.self, forKey: .pid)
        agent = (try? c.decodeIfPresent(String.self, forKey: .agent)).flatMap { $0?.isEmpty == false ? $0 : nil }
        name = (try? c.decodeIfPresent(String.self, forKey: .name)).flatMap { $0?.isEmpty == false ? $0 : nil }
        owner = try? c.decodeIfPresent(String.self, forKey: .owner)
        terminal = try? c.decodeIfPresent(String.self, forKey: .terminal)
        focusable = (try? c.decodeIfPresent(Bool.self, forKey: .focusable)) ?? false
        terminalInfo = try? c.decodeIfPresent(SessionTerminal.self, forKey: .terminalInfo)
        status = try? c.decodeIfPresent(String.self, forKey: .status)
        turn = try? c.decodeIfPresent(SessionTurn.self, forKey: .turn)
        limit = try? c.decodeIfPresent(SessionLimit.self, forKey: .limit)
        git = try? c.decodeIfPresent(SessionGit.self, forKey: .git)
    }

    enum CodingKeys: String, CodingKey { case sessionId, pid, agent, name, owner, terminal, focusable, terminalInfo, status, turn, limit, git }

    /// The row title: the name, else the agent and the short id.
    public var displayName: String { name ?? "\(agent ?? tr("агент", "agent")) · \(sessionId.prefix(8))" }
}

/// `sessions[].terminalInfo` in `/state`: the terminal the core found the session's tab in. `capabilities` — what the hub can do
/// there: focus, read-screen, send-text, send-esc, launch. `via == "bridge"` — operations run through the cmux bridge, so they
/// wait for it (`/state.bridge.online`).
public struct SessionTerminal: Codable, Sendable, Hashable {
    public var adapter: String
    public var label: String
    public var capabilities: [String]
    public var focusable: Bool
    public var via: String?

    public init(adapter: String, label: String? = nil, capabilities: [String], focusable: Bool? = nil, via: String? = nil) {
        self.adapter = adapter; self.label = label ?? adapter; self.capabilities = capabilities
        self.focusable = focusable ?? capabilities.contains("focus"); self.via = via
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        adapter = try c.decode(String.self, forKey: .adapter)
        label = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? adapter
        capabilities = (try? c.decode([String].self, forKey: .capabilities)) ?? []
        focusable = (try? c.decode(Bool.self, forKey: .focusable)) ?? capabilities.contains("focus")
        via = try? c.decodeIfPresent(String.self, forKey: .via)
    }

    enum CodingKeys: String, CodingKey { case adapter, label, capabilities, focusable, via }

    public func supports(_ capability: String) -> Bool { capabilities.contains(capability) }
    public var needsBridge: Bool { via == "bridge" }
}

/// `terminals` in `/state`: Settings → Terminal. `launch` — where `session.launch` opens a new tab right now and why
/// (`setting` — services.terminal.launch, `sessions` — most live sessions run there, `installed` — the first installed);
/// nil — no terminal can open one.
public struct TerminalsInfo: Codable, Sendable, Hashable {
    public struct Adapter: Codable, Sendable, Hashable, Identifiable {
        public var id: String
        public var label: String
        public var capabilities: [String]
        public var via: String?
        public var installed: Bool?
        public var available: Bool
        public var reason: String?
        public var sessions: Int
        /// The adapter's own text for `reason` in the hub language; nil — the shell's own text for the code.
        public var reasonText: String?
        /// A human must set something up first (`reasonText` is the setup hint).
        public var needsSetup: Bool = false
        /// `builtin` | `extension` (`<home>/Extensions/terminals`).
        public var source: String?
        public var isExtension: Bool { source == "extension" }

        public init(id: String, label: String? = nil, capabilities: [String], via: String? = nil, installed: Bool? = nil, available: Bool = true, reason: String? = nil, sessions: Int = 0,
                    reasonText: String? = nil, needsSetup: Bool = false, source: String? = nil) {
            self.id = id; self.label = label ?? id; self.capabilities = capabilities; self.via = via; self.installed = installed
            self.available = available; self.reason = reason; self.sessions = sessions
            self.reasonText = reasonText; self.needsSetup = needsSetup; self.source = source
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            label = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? id
            capabilities = (try? c.decode([String].self, forKey: .capabilities)) ?? []
            via = try? c.decodeIfPresent(String.self, forKey: .via)
            installed = try? c.decodeIfPresent(Bool.self, forKey: .installed)
            available = (try? c.decode(Bool.self, forKey: .available)) ?? true
            reason = try? c.decodeIfPresent(String.self, forKey: .reason)
            sessions = (try? c.decode(Int.self, forKey: .sessions)) ?? 0
            reasonText = ((try? c.decodeIfPresent(String.self, forKey: .reasonText)) ?? nil).flatMap { $0.isEmpty ? nil : $0 }
            needsSetup = (try? c.decodeIfPresent(Bool.self, forKey: .needsSetup)) ?? false
            source = try? c.decodeIfPresent(String.self, forKey: .source)
        }

        enum CodingKeys: String, CodingKey { case id, label, capabilities, via, installed, available, reason, sessions, reasonText, needsSetup, source }

        public func supports(_ capability: String) -> Bool { capabilities.contains(capability) }
    }

    public struct Launch: Codable, Sendable, Hashable {
        public var adapter: String
        public var why: String?
        public init(adapter: String, why: String? = nil) { self.adapter = adapter; self.why = why }
    }

    public var adapters: [Adapter]
    public var launch: Launch?
    public var prefer: String?

    public init(adapters: [Adapter], launch: Launch? = nil, prefer: String? = "auto") {
        self.adapters = adapters; self.launch = launch; self.prefer = prefer
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        adapters = (try? c.decode([Adapter].self, forKey: .adapters)) ?? []
        launch = try? c.decodeIfPresent(Launch.self, forKey: .launch)
        prefer = try? c.decodeIfPresent(String.self, forKey: .prefer)
    }

    enum CodingKeys: String, CodingKey { case adapters, launch, prefer }

    public func adapter(_ id: String?) -> Adapter? { id.flatMap { i in adapters.first { $0.id == i } } }
    public var launchAdapter: Adapter? { adapter(launch?.adapter) }
}

/// `bridge` in `/state`: the cmux bridge. `command` is the path to the bridge script; `home`/`defaultHome` say whether the command
/// needs `AGENTHUB_HOME` (the hub is not in the default directory).
public struct BridgeInfo: Codable, Sendable, Hashable {
    /// Operations on cmux tabs can run: directly or through the bridge.
    public var online: Bool
    /// cmux answers the hub itself ("Automation mode" in its settings): no bridge is needed.
    public var direct: Bool
    public var since: String?
    public var version: String?
    public var command: String?
    public var home: String?
    public var defaultHome: Bool

    public init(online: Bool, direct: Bool = false, since: String? = nil, version: String? = nil, command: String? = nil, home: String? = nil, defaultHome: Bool = true) {
        self.online = online; self.direct = direct; self.since = since; self.version = version; self.command = command; self.home = home; self.defaultHome = defaultHome
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        online = (try? c.decode(Bool.self, forKey: .online)) ?? false
        direct = (try? c.decode(Bool.self, forKey: .direct)) ?? false
        since = try? c.decodeIfPresent(String.self, forKey: .since)
        version = try? c.decodeIfPresent(String.self, forKey: .version)
        command = try? c.decodeIfPresent(String.self, forKey: .command)
        home = try? c.decodeIfPresent(String.self, forKey: .home)
        defaultHome = (try? c.decode(Bool.self, forKey: .defaultHome)) ?? true
    }

    enum CodingKeys: String, CodingKey { case online, direct, since, version, command, home, defaultHome }

    /// The bridge start command for a cmux tab (zsh): the path quoted if needed; `AGENTHUB_HOME=…` if the hub
    /// is not in the default directory.
    public var launchCommand: String {
        func q(_ v: String) -> String { v.range(of: #"^[A-Za-z0-9_./:@%+=-]+$"#, options: .regularExpression) != nil ? v : "'" + v.replacingOccurrences(of: "'", with: "'\\''") + "'" }
        let cmd = command.map(q) ?? "agenthub-bridge"
        if !defaultHome, let home { return "AGENTHUB_HOME=\(q(home)) \(cmd)" }
        return cmd
    }
}

/// `hub` in `/state`: the state directory, whether it is a test one (not the default directory), where built-in plugins come from:
/// `copy` (`<home>/Builtin`), `repo` (the repository working tree), `custom`.
public struct HubInfo: Codable, Sendable, Hashable {
    public var home: String?
    public var testMode: Bool
    public var builtinDir: String?
    public var builtin: String?
    /// Full path to the daemon's `agenthub` CLI, for hints with a command (`agenthub pin-app`); nil means an older daemon.
    public var cli: String?

    public init(home: String? = nil, testMode: Bool = false, builtinDir: String? = nil, builtin: String? = nil, cli: String? = nil) {
        self.home = home; self.testMode = testMode; self.builtinDir = builtinDir; self.builtin = builtin; self.cli = cli
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        home = try? c.decodeIfPresent(String.self, forKey: .home)
        testMode = (try? c.decode(Bool.self, forKey: .testMode)) ?? false
        builtinDir = try? c.decodeIfPresent(String.self, forKey: .builtinDir)
        builtin = try? c.decodeIfPresent(String.self, forKey: .builtin)
        cli = try? c.decodeIfPresent(String.self, forKey: .cli)
    }

    enum CodingKeys: String, CodingKey { case home, testMode, builtinDir, builtin, cli }
}

/// `launchAtLogin` in `/state`, `GET /settings` and the `PUT /settings/launch-at-login` response: "Launch at login" covers the
/// daemon + app pair (decision 2026-11-07). When off, a daemon started at login does not launch the app and
/// exits; an app opened by hand starts the daemon itself.
public struct LaunchAtLoginInfo: Codable, Sendable, Hashable {
    public var setting: Bool
    /// KeepAlive of the daemon job: `ok`, `outdated` (a plist from before 2026-11-06 with KeepAlive true, under which the disabled setting does not
    /// work: `agenthub install --apply` is needed), `missing`, `unknown`; nil means the daemon did not check.
    public var launchAgent: String?

    public init(setting: Bool, launchAgent: String? = nil) { self.setting = setting; self.launchAgent = launchAgent }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        setting = (try? c.decode(Bool.self, forKey: .setting)) ?? true
        launchAgent = try? c.decodeIfPresent(String.self, forKey: .launchAgent)
    }

    /// An old LaunchAgent: the toggle is disabled and the hint says to reinstall.
    public var agentOutdated: Bool { launchAgent == "outdated" }

    enum CodingKeys: String, CodingKey { case setting, launchAgent }
}

/// `notifications` in `/state`, `GET /settings`, the `PUT /settings/notifications` response and the `settings.changed` event:
/// "Settings → Notifications". A disabled kind does not arrive at all: no banner, no osascript fallback, no digest;
/// the event stays in the popover and the journal (`push-muted`). `security` lists the security exceptions: they arrive under any
/// toggles (hub events and trusted plugin rules with `kind="security"`).
public struct NotificationsInfo: Codable, Sendable, Hashable {
    /// Shared core kinds with toggles, in Settings order (like the daemon's `KINDS`, `daemon/lib/push/prefs.mjs`). Anything
    /// that belongs to a specific plugin is that plugin's own toggle (`plugins`); the daemon builds the row.
    public static let kinds = ["sessions", "finished", "updates", "problems", "other"]

    /// A plugin's own toggle (contract 2): the plugin declared `<agenthub.push kind="plugin">` rules. The title is in the
    /// hub language, the labels are its rules'; `legacy` means it was turned off by migrating an earlier setting and the person has not touched it.
    public struct PluginToggle: Codable, Sendable, Hashable, Identifiable {
        public var id: String
        public var title: String
        public var on: Bool
        public var labels: [String]
        public var legacy: Bool

        public init(id: String, title: String, on: Bool = true, labels: [String] = [], legacy: Bool = false) {
            self.id = id; self.title = title; self.on = on; self.labels = labels; self.legacy = legacy
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            title = (try? c.decode(String.self, forKey: .title)) ?? id
            on = (try? c.decode(Bool.self, forKey: .on)) ?? true
            labels = (try? c.decode([String].self, forKey: .labels)) ?? []
            legacy = (try? c.decode(Bool.self, forKey: .legacy)) ?? false
        }

        enum CodingKeys: String, CodingKey { case id, title, on, labels, legacy }
    }

    public struct Quiet: Codable, Sendable, Hashable {
        public var enabled: Bool
        public var start: String
        public var end: String
        /// Source: `settings` (set here), `config` (`services.push.quietStart/quietEnd` in config.json, as before
        /// 2026-11-09), `default` (23:00–08:00).
        public var from: String?
        /// The time zone the daemon uses for quiet hours (`services.push.timezone` or the system one); an older daemon gives nil.
        public var timezone: String?

        public init(enabled: Bool = true, start: String = "23:00", end: String = "08:00", from: String? = nil, timezone: String? = nil) {
            self.enabled = enabled; self.start = start; self.end = end; self.from = from; self.timezone = timezone
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? true
            start = (try? c.decode(String.self, forKey: .start)) ?? "23:00"
            end = (try? c.decode(String.self, forKey: .end)) ?? "08:00"
            from = try? c.decodeIfPresent(String.self, forKey: .from)
            timezone = try? c.decodeIfPresent(String.self, forKey: .timezone)
        }

        enum CodingKeys: String, CodingKey { case enabled, start, end, from, timezone }
    }

    /// A security exception: the rule key, the source (`@hub` is the hub itself, otherwise a plugin id), the label in the hub language.
    public struct SecurityItem: Codable, Sendable, Hashable, Identifiable {
        public var key: String
        public var plugin: String
        public var pluginTitle: String?
        public var label: String
        public var id: String { "\(plugin):\(key)" }

        public init(key: String, plugin: String = "@hub", pluginTitle: String? = nil, label: String = "") {
            self.key = key; self.plugin = plugin; self.pluginTitle = pluginTitle; self.label = label
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            key = (try? c.decode(String.self, forKey: .key)) ?? ""
            plugin = (try? c.decode(String.self, forKey: .plugin)) ?? "@hub"
            pluginTitle = try? c.decodeIfPresent(String.self, forKey: .pluginTitle)
            label = (try? c.decode(String.self, forKey: .label)) ?? ""
        }

        enum CodingKeys: String, CodingKey { case key, plugin, pluginTitle, label }
    }

    /// A delivery channel (re-review 70): `mac` (the banner, always) plus channels from `services.push.channels` in
    /// config.json (webhook, ntfy) and the ones services register. Names and kinds only: the daemon never sends a URL.
    public struct Channel: Codable, Sendable, Hashable, Identifiable {
        public var id: String
        /// mac | webhook | ntfy | service
        public var type: String
        public var label: String
        /// Also gets security exceptions.
        public var security: Bool
        /// Only these kinds or `<plugin>:<key>` patterns; nil — everything.
        public var events: [String]?

        public init(id: String, type: String, label: String = "", security: Bool = false, events: [String]? = nil) {
            self.id = id; self.type = type; self.label = label; self.security = security; self.events = events
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = (try? c.decode(String.self, forKey: .id)) ?? ""
            type = (try? c.decode(String.self, forKey: .type)) ?? ""
            label = (try? c.decode(String.self, forKey: .label)) ?? ""
            security = (try? c.decode(Bool.self, forKey: .security)) ?? false
            events = try? c.decodeIfPresent([String].self, forKey: .events)
        }

        enum CodingKeys: String, CodingKey { case id, type, label, security, events }
    }

    public var enabled: Bool
    public var kinds: [String: Bool]
    /// Own toggles of installed plugins (empty for an older daemon).
    public var plugins: [PluginToggle]
    public var quiet: Quiet
    public var security: [SecurityItem]
    /// The push service is running (`services.push.enabled` is not false in config.json).
    public var service: Bool
    /// Idle threshold after which the person counts as away from the Mac (`services.push.idleThresholdMs`): quiet hours then
    /// hold banners for the digest, a waiting session's banner waits for them; an older daemon gives nil.
    public var awayAfterMs: Int?
    /// Where notifications go (`mac` first); empty for an older daemon or with the push service off.
    public var channels: [Channel]

    public init(enabled: Bool = true, kinds: [String: Bool] = [:], plugins: [PluginToggle] = [], quiet: Quiet = Quiet(), security: [SecurityItem] = [], service: Bool = true, awayAfterMs: Int? = nil, channels: [Channel] = []) {
        self.enabled = enabled; self.kinds = kinds; self.plugins = plugins; self.quiet = quiet; self.security = security; self.service = service; self.awayAfterMs = awayAfterMs; self.channels = channels
    }

    /// Channels that take notifications off this Mac (everything but the banner).
    public var externalChannels: [Channel] { channels.filter { $0.type != "mac" && !$0.id.isEmpty } }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? true
        kinds = (try? c.decode([String: Bool].self, forKey: .kinds)) ?? [:]
        // a broken row does not break the rest
        plugins = ((try? c.decode([JSONValue].self, forKey: .plugins)) ?? []).compactMap { v in
            (try? JSONEncoder().encode(v)).flatMap { try? JSONDecoder().decode(PluginToggle.self, from: $0) }
        }
        quiet = (try? c.decode(Quiet.self, forKey: .quiet)) ?? Quiet()
        security = ((try? c.decode([SecurityItem].self, forKey: .security)) ?? []).filter { !$0.key.isEmpty }
        service = (try? c.decode(Bool.self, forKey: .service)) ?? true
        awayAfterMs = try? c.decodeIfPresent(Int.self, forKey: .awayAfterMs)
        // a broken row does not break the rest
        channels = ((try? c.decode([JSONValue].self, forKey: .channels)) ?? []).compactMap { v in
            (try? JSONEncoder().encode(v)).flatMap { try? JSONDecoder().decode(Channel.self, from: $0) }
        }.filter { !$0.id.isEmpty }
    }

    /// Whether a kind is on (missing from the response means on, as in the daemon's default).
    public func kindOn(_ kind: String) -> Bool { kinds[kind] ?? true }
    /// Whether a plugin's own toggle is on (no row means on).
    public func pluginOn(_ id: String) -> Bool { plugins.first { $0.id == id }?.on ?? true }

    enum CodingKeys: String, CodingKey { case enabled, kinds, plugins, quiet, security, service, awayAfterMs, channels }
}

/// `idle` in `/state` and the `idle.verdict` event: whether the computer can be shut down, one daemon answer for the popover and the icon
/// (docs/api.md). `quiet`: nothing is running; `quietNeedsOn`: quiet, but someone will need the computer later (a plugin's needsOn=
/// run at 04:30) or the hub does not know something; `busy`: work is in progress. Sessions waiting for an answer do not change
/// the verdict (decision 2026-11-09): they do nothing themselves, after sleep the question is still there, after shutdown there is `claude --resume`;
/// they get an informational `waiting` row.
public struct IdleVerdict: Codable, Sendable, Hashable {
    public enum Verdict: String, Codable, Sendable, Hashable {
        case quiet
        case quietNeedsOn = "quiet-needs-on"
        case busy
    }

    /// One row: `kind` is busy (work), waiting (waiting for an answer: informational, not a blocker), needs-on (the computer must stay on),
    /// unknown (the hub does not know: the sessions plugin did not answer, a participant failed or went silent); `text` is in the hub language (a
    /// plugin's own phrase as is, an untrusted one prefixed with "<title>: "); `target` is where to go: `sessions`,
    /// `settings`, `manager`, `plugin:<id>`; `plugin` is the plugin title (for plugin rows); `trusted` means the phrase comes from a
    /// built-in or official plugin: only such a phrase may be used as the card title.
    public struct Item: Codable, Sendable, Hashable {
        public enum Kind: String, Codable, Sendable, Hashable {
            case busy, waiting
            case needsOn = "needs-on"
            case unknown
            case other
        }
        public var source: String
        public var kind: Kind
        public var text: String
        public var target: String?
        public var plugin: String?
        public var trusted: Bool?

        public init(source: String, kind: Kind, text: String, target: String? = nil, plugin: String? = nil, trusted: Bool? = nil) {
            self.source = source; self.kind = kind; self.text = text; self.target = target; self.plugin = plugin; self.trusted = trusted
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            source = (try? c.decode(String.self, forKey: .source)) ?? ""
            kind = (try? c.decode(Kind.self, forKey: .kind)) ?? .other
            text = (try? c.decode(String.self, forKey: .text)) ?? ""
            target = try? c.decodeIfPresent(String.self, forKey: .target)
            plugin = try? c.decodeIfPresent(String.self, forKey: .plugin)
            trusted = try? c.decodeIfPresent(Bool.self, forKey: .trusted)
        }

        enum CodingKeys: String, CodingKey { case source, kind, text, target, plugin, trusted }
    }

    public var verdict: Verdict
    public var items: [Item]
    /// Names of sources where everything is fine ("Also checked: …").
    public var checked: [String]
    public var since: String?

    public init(verdict: Verdict, items: [Item] = [], checked: [String] = [], since: String? = nil) {
        self.verdict = verdict; self.items = items; self.checked = checked; self.since = since
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        verdict = try c.decode(Verdict.self, forKey: .verdict)
        items = (try? c.decode([Item].self, forKey: .items)) ?? []
        checked = (try? c.decode([String].self, forKey: .checked)) ?? []
        since = try? c.decodeIfPresent(String.self, forKey: .since)
        // a daemon before 2026-11-09 counted sessions waiting for an answer as "busy": busy without work rows, so recompute from blockers as the new one does
        if verdict == .busy, !items.contains(where: { $0.kind == .busy || $0.kind == .other }) {
            verdict = items.contains(where: { $0.kind == .needsOn || $0.kind == .unknown }) ? .quietNeedsOn : .quiet
        }
    }

    enum CodingKeys: String, CodingKey { case verdict, items, checked, since }
}

/// `pluginUpdates` in `/state` and the `plugins.updates` event: the daemon's background check of the registry index (every 6 h) and
/// what it found. Only the plugin manager installs updates (permission window: 428); this is just the list.
public struct PluginUpdates: Codable, Sendable, Hashable {
    /// The check is enabled (the "Check for plugin updates" setting and `services.plugins.checkUpdates`).
    public var enabled: Bool
    /// The app setting (`settings.json → checkPluginUpdates`).
    public var setting: Bool
    /// `services.plugins.checkUpdates` in the daemon's config.json (false means disabled by the config owner, which overrides the setting).
    public var config: Bool
    public var configured: Bool
    public var checkedAt: String?
    public var nextCheckAt: String?
    public var error: String?
    public var items: [PluginUpdate]

    public init(enabled: Bool = true, setting: Bool = true, config: Bool = true, configured: Bool = true, checkedAt: String? = nil, nextCheckAt: String? = nil, error: String? = nil, items: [PluginUpdate] = []) {
        self.enabled = enabled; self.setting = setting; self.config = config; self.configured = configured
        self.checkedAt = checkedAt; self.nextCheckAt = nextCheckAt; self.error = error; self.items = items
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? false
        setting = (try? c.decode(Bool.self, forKey: .setting)) ?? true
        config = (try? c.decode(Bool.self, forKey: .config)) ?? true
        configured = (try? c.decode(Bool.self, forKey: .configured)) ?? false
        checkedAt = try? c.decodeIfPresent(String.self, forKey: .checkedAt)
        nextCheckAt = try? c.decodeIfPresent(String.self, forKey: .nextCheckAt)
        error = try? c.decodeIfPresent(String.self, forKey: .error)
        // a broken entry does not break the rest
        let raw = (try? c.decode([JSONValue].self, forKey: .items)) ?? []
        items = raw.compactMap { v in (try? JSONEncoder().encode(v)).flatMap { try? JSONDecoder().decode(PluginUpdate.self, from: $0) } }
    }

    enum CodingKeys: String, CodingKey { case enabled, setting, config, configured, checkedAt, nextCheckAt, error, items }
}

/// A single update: an installed plugin and a new version in the signed catalog.
public struct PluginUpdate: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String?
    public var installed: String
    public var version: String
    /// The new version asks for more permissions: the manager will show the permission window with the diff.
    public var permissionsGrow: Bool
    /// The registry the update comes from (G19); nil label — only the default registry.
    public var registry: String? = nil
    public var registryLabel: String? = nil

    public init(id: String, title: String? = nil, installed: String, version: String, permissionsGrow: Bool = false) {
        self.id = id; self.title = title; self.installed = installed; self.version = version; self.permissionsGrow = permissionsGrow
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try? c.decodeIfPresent(String.self, forKey: .title)
        installed = (try? c.decode(String.self, forKey: .installed)) ?? "?"
        version = try c.decode(String.self, forKey: .version)
        permissionsGrow = (try? c.decode(Bool.self, forKey: .permissionsGrow)) ?? false
        registry = try? c.decodeIfPresent(String.self, forKey: .registry)
        registryLabel = RegistrySource.label(try? c.decodeIfPresent(String.self, forKey: .registryLabel))
    }

    enum CodingKeys: String, CodingKey { case id, title, installed, version, permissionsGrow, registry, registryLabel }
}

/// `lang` in `/state` and the `settings.changed` event.
public struct LangInfo: Codable, Sendable, Hashable {
    public var setting: String
    public var effective: String
    public var system: String?

    public init(setting: String, effective: String, system: String? = nil) {
        self.setting = setting; self.effective = effective; self.system = system
    }
}

/// A journal entry: type, time and metadata as is.
/// `id` is based on the entry content (time to the ms, type, fields) and its index among identical entries, counting from the oldest: `/journal`
/// returns a tail of the last N entries, so positions in the response shift with each new entry, but the content does not.
/// This keeps an expanded row and list animations on their entry after the journal is reloaded.
public struct JournalEntry: Sendable, Hashable, Identifiable {
    public var id: String
    public var type: String
    public var ts: String?
    public var fields: [String: JSONValue]

    public init(index: Int, raw: [String: JSONValue]) {
        self.init(id: "#\(index)", raw: raw)
    }

    init(id: String, raw: [String: JSONValue]) {
        self.id = id
        type = raw["type"]?.stringValue ?? "?"
        ts = raw["ts"]?.stringValue ?? raw["time"]?.stringValue
        fields = raw.filter { $0.key != "type" && $0.key != "ts" && $0.key != "time" }
    }

    /// Content key: JSON with sorted keys.
    static func contentKey(_ raw: [String: JSONValue]) -> String {
        let enc = JSONEncoder()
        enc.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return (try? enc.encode(raw)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    /// Entries of the `/journal` response (oldest to newest) with stable ids.
    static func list(_ raws: [[String: JSONValue]]) -> [JournalEntry] {
        var seen: [String: Int] = [:]
        return raws.map { raw in
            let key = contentKey(raw)
            let n = seen[key, default: 0]
            seen[key] = n + 1
            return JournalEntry(id: n == 0 ? key : "\(key)#\(n)", raw: raw)
        }
    }

    /// Metadata as one line: `key=value` sorted alphabetically.
    public var summary: String {
        fields.keys.sorted().map { "\($0)=\(fields[$0]!.display)" }.joined(separator: " ")
    }
}

public struct JournalResponse: Decodable, Sendable {
    public var entries: [JournalEntry]

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let raw = (try? c.decode([[String: JSONValue]].self, forKey: .entries)) ?? []
        entries = JournalEntry.list(raw)
    }

    enum CodingKeys: String, CodingKey { case entries }
}

/// A 428 response: confirmation is needed; the core writes the text and the cost.
/// The parts of a confirmation the shell lays out itself (its own confirmations: hub update, rollback): what changes in
/// one line, what's new as a list, warnings as separate blocks, how it will go. Never read from a core response.
public struct ConfirmLayout: Sendable, Hashable {
    public var subtitle: String?
    public var heading: String?
    public var points: [String]
    public var warnings: [String]
    public var note: String?
    public init(subtitle: String? = nil, heading: String? = nil, points: [String] = [], warnings: [String] = [], note: String? = nil) {
        self.subtitle = subtitle; self.heading = heading; self.points = points; self.warnings = warnings; self.note = note
    }
}

/// A plugin action's confirmation by parts (`parts` in a 428): the window lays these out itself — the action as the title,
/// the plugin, where the button is, the plugin's own warning apart from the hub's cost words, the command in small print.
public struct ConfirmParts: Decodable, Sendable, Hashable {
    public var plugin: String
    public var tier: String
    public var title: String?
    public var command: String
    public var arg: String?
    /// The row that carries the button and the row it hangs under (a child button "Fix" under a tab row).
    public var row: String?
    public var parentRow: String?
    /// The hub's words about network or quota — only for `confirm-cost`.
    public var costNet: String?
    /// The action's `cost=` words; `notePlugin` — they are a plugin author's, not the hub's.
    public var note: String?
    public var notePlugin: Bool
    public var input: String?
    public var background: Bool

    public init(plugin: String, tier: String, title: String? = nil, command: String, arg: String? = nil, row: String? = nil, parentRow: String? = nil,
                costNet: String? = nil, note: String? = nil, notePlugin: Bool = false, input: String? = nil, background: Bool = false) {
        self.plugin = plugin; self.tier = tier; self.title = title; self.command = command; self.arg = arg; self.row = row; self.parentRow = parentRow
        self.costNet = costNet; self.note = note; self.notePlugin = notePlugin; self.input = input; self.background = background
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        plugin = try c.decode(String.self, forKey: .plugin)
        tier = (try? c.decodeIfPresent(String.self, forKey: .tier)) ?? "?"
        title = try? c.decodeIfPresent(String.self, forKey: .title)
        command = (try? c.decodeIfPresent(String.self, forKey: .command)) ?? ""
        arg = try? c.decodeIfPresent(String.self, forKey: .arg)
        row = try? c.decodeIfPresent(String.self, forKey: .row)
        parentRow = try? c.decodeIfPresent(String.self, forKey: .parentRow)
        costNet = try? c.decodeIfPresent(String.self, forKey: .costNet)
        note = try? c.decodeIfPresent(String.self, forKey: .note)
        notePlugin = (try? c.decodeIfPresent(Bool.self, forKey: .notePlugin)) ?? false
        input = try? c.decodeIfPresent(String.self, forKey: .input)
        background = (try? c.decodeIfPresent(Bool.self, forKey: .background)) ?? false
    }

    enum CodingKeys: String, CodingKey { case plugin, tier, title, command, arg, row, parentRow, costNet, note, notePlugin, input, background }

    /// The window's title: the action's name is the plugin's words, so it is quoted and stripped of control and format
    /// characters (task 123) — a plugin can't make the hub's window say "Update the hub?" in the hub's own voice.
    public func windowTitle(actionLabel: String) -> String {
        let name = Self.clean(title ?? "").nonEmpty ?? Self.clean(actionLabel).nonEmpty ?? tr("Действие", "Action")
        return tr("«\(name)»", "\u{201C}\(name)\u{201D}")
    }

    /// The line under the title: whose action this is, always said by the hub.
    public var byline: String {
        let name = Self.clean(plugin).nonEmpty ?? "?"
        return tr("Действие плагина «\(name)» · \(tier)", "Action of the plugin \u{201C}\(name)\u{201D} · \(tier)")
    }

    /// Control, format and line-separator characters → one space; spaces collapsed; at most 80 characters.
    static func clean(_ s: String) -> String {
        let scalars = s.unicodeScalars.map { u -> String in
            switch u.properties.generalCategory {
            case .control, .format, .lineSeparator, .paragraphSeparator: return " "
            default: return String(u)
            }
        }.joined()
        let squeezed = scalars.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return squeezed.count > 80 ? String(squeezed.prefix(79)) + "…" : squeezed
    }

    /// Where the button is, in words: the tab of a session the argument names, else the row (the parent row when the
    /// button row only names the button). nil — nothing to add to the title.
    public func place(sessions: [SessionInfo], actionLabel: String) -> (value: String, note: String?)? {
        if let arg, let s = sessions.first(where: { $0.sessionId.caseInsensitiveCompare(arg) == .orderedSame }) {
            let project = s.folder.map { URL(fileURLWithPath: $0).lastPathComponent }.flatMap { $0.isEmpty ? nil : $0 }
            let name = s.name.map { tr("«\($0)»", "\"\($0)\"") } ?? s.displayName
            return (project.map { "\($0) · \(name)" } ?? name, s.terminalInfo?.label ?? s.terminal)
        }
        let candidates = [parentRow, row].compactMap { $0 }.filter { !$0.isEmpty && $0 != title && $0 != actionLabel }
        return candidates.first.map { ($0, nil) }
    }
}

public struct ConfirmRequest: Decodable, Sendable, Hashable {
    public var token: String
    public var level: ActionLevel
    public var text: String
    public var cost: String?
    public var expiresInMs: Int?
    /// Only for the app's own confirmations (hub update): the dialog title, the button label and
    /// "Details" in small print. Not read from core responses: the core's dialog stays generic.
    public var title: String? = nil
    public var button: String? = nil
    public var details: String? = nil
    /// The same confirmation by parts, for the shell's window; `text` stays the whole of it for a plain presenter.
    public var layout: ConfirmLayout? = nil
    /// G10: the sanitized title of the row that carries the button (≤ 120 graphemes). The core also quotes it at the end of
    /// `text` when it says more than the action title — `extraRow` tells whether the sheet still has to show it.
    public var row: String? = nil
    /// G1: the action takes typed text and none was sent yet — the sheet shows a field; the token accepts any valid text.
    public var input: OfferInput? = nil
    /// G6: pressing starts a background job.
    public var background: Bool? = nil
    /// A plugin action's confirmation by parts (the core sends it next to `text`); the window lays it out when present.
    public var parts: ConfirmParts? = nil
    /// Where the button is, resolved by the store against its sessions (`ConfirmParts.place`); never decoded.
    public var place: String? = nil
    public var placeNote: String? = nil

    public init(token: String, level: ActionLevel, text: String, cost: String? = nil, expiresInMs: Int? = nil, title: String? = nil, button: String? = nil, details: String? = nil,
                row: String? = nil, input: OfferInput? = nil) {
        self.token = token; self.level = level; self.text = text; self.cost = cost; self.expiresInMs = expiresInMs
        self.title = title; self.button = button; self.details = details; self.row = row; self.input = input
    }

    enum CodingKeys: String, CodingKey { case token, level, text, cost, expiresInMs, row, input, background, parts }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        token = try c.decode(String.self, forKey: .token)
        level = try c.decode(ActionLevel.self, forKey: .level)
        text = try c.decode(String.self, forKey: .text)
        cost = try? c.decodeIfPresent(String.self, forKey: .cost)
        expiresInMs = try? c.decodeIfPresent(Int.self, forKey: .expiresInMs)
        row = try? c.decodeIfPresent(String.self, forKey: .row)
        input = try? c.decodeIfPresent(OfferInput.self, forKey: .input)
        background = try? c.decodeIfPresent(Bool.self, forKey: .background)
        // task 124: parts this shell can't read (a daemon of another version) leave the whole `text` — the window opens
        // with it instead of the confirmation failing to decode
        parts = try? c.decodeIfPresent(ConfirmParts.self, forKey: .parts)
    }

    /// The same request with `place` filled from the store's sessions (a plugin action's confirmation only).
    public func placed(sessions: [SessionInfo], actionLabel: String) -> ConfirmRequest {
        guard let parts, let p = parts.place(sessions: sessions, actionLabel: actionLabel) else { return self }
        var r = self
        r.place = p.value
        r.placeNote = p.note
        return r
    }

    /// The row to show under the text: nil when the core already quoted it in `text`, or when it only repeats the
    /// button title (the core leaves it out of `text` then, and the window already names the button).
    public func extraRow(actionLabel: String) -> String? {
        guard let r = row?.trimmingCharacters(in: .whitespacesAndNewlines), !r.isEmpty else { return nil }
        if text.contains(r) || r == actionLabel { return nil }
        return r
    }
}

/// A daemon error `{"error": "<code>"}`.
public struct HubErrorBody: Decodable, Sendable {
    public var error: String
}

// MARK: - hub update

/// `hubUpdate` in `/state` and the `hub-update.status` event (docs/hub-updates.md §6): the current and previous versions, the release
/// check (vX.Y.Z tag in origin), the available version and install progress. Only the pinned build installs and rolls back.
public struct HubUpdateInfo: Codable, Sendable, Hashable {
    /// Release notes: the annotated tag message (subject and body). A lightweight tag or a build without a tag has none.
    public struct Notes: Codable, Sendable, Hashable {
        public var subject: String
        public var body: String?
        public init(subject: String, body: String? = nil) { self.subject = subject; self.body = body }
    }
    public struct Version: Codable, Sendable, Hashable {
        public var label: String
        public var version: String?
        public var tag: String?
        public var commit: String?
        public var builtAt: String?
        public var dirty: Bool?
        public var cdhash: String?
        public var notes: Notes?
        public init(label: String, version: String? = nil, tag: String? = nil, commit: String? = nil, builtAt: String? = nil, dirty: Bool? = nil, cdhash: String? = nil, notes: Notes? = nil) {
            self.label = label; self.version = version; self.tag = tag; self.commit = commit; self.builtAt = builtAt; self.dirty = dirty; self.cdhash = cdhash; self.notes = notes
        }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            label = try c.decode(String.self, forKey: .label)
            version = try? c.decodeIfPresent(String.self, forKey: .version)
            tag = try? c.decodeIfPresent(String.self, forKey: .tag)
            commit = try? c.decodeIfPresent(String.self, forKey: .commit)
            builtAt = try? c.decodeIfPresent(String.self, forKey: .builtAt)
            dirty = try? c.decodeIfPresent(Bool.self, forKey: .dirty)
            cdhash = try? c.decodeIfPresent(String.self, forKey: .cdhash)
            notes = try? c.decodeIfPresent(Notes.self, forKey: .notes)
        }
        enum CodingKeys: String, CodingKey { case label, version, tag, commit, builtAt, dirty, cdhash, notes }
    }
    public struct Available: Codable, Sendable, Hashable {
        /// This version's tag was moved to another commit after the hub saw it: it installs only with confirmation.
        public struct Moved: Codable, Sendable, Hashable {
            public var old: String
            public var new: String
            public init(old: String, new: String) { self.old = old; self.new = new }
        }
        public var version: String
        public var tag: String?
        public var commit: String?
        public var moved: Moved?
        public var notes: Notes?
        /// The version is in the Homebrew tree (no tag; built from there).
        public var brew: Bool?
        public init(version: String, tag: String? = nil, commit: String? = nil, moved: Moved? = nil, notes: Notes? = nil, brew: Bool? = nil) { self.version = version; self.tag = tag; self.commit = commit; self.moved = moved; self.notes = notes; self.brew = brew }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            version = try c.decode(String.self, forKey: .version)
            tag = try? c.decodeIfPresent(String.self, forKey: .tag)
            commit = try? c.decodeIfPresent(String.self, forKey: .commit)
            moved = try? c.decodeIfPresent(Moved.self, forKey: .moved)
            notes = try? c.decodeIfPresent(Notes.self, forKey: .notes)
            brew = try? c.decodeIfPresent(Bool.self, forKey: .brew)
        }
        enum CodingKeys: String, CodingKey { case version, tag, commit, moved, notes, brew }
    }
    public struct Install: Codable, Sendable, Hashable {
        /// idle | building | ready | switching | trial | rolling-back | done | failed | rolled-back
        public var phase: String
        /// install | rollback | migrate
        public var op: String?
        public var label: String?
        /// clone | build | verify | selftest | switch | restart | confirm
        public var step: String?
        public var error: String?
        public var detail: String?
        public var log: String?
        public var from: String?
        public var startedAt: String?
        public var finishedAt: String?
        /// phase = ready: how many are waiting for an answer now (the larger of cards and sessions).
        public var waiting: Int?
        /// phase = ready: the hub's PermissionRequest cards (a restart removes them) and sessions waiting for an answer; nil means an older
        /// daemon (then `waiting` counts cards).
        public var waitingCards: Int?
        public var waitingSessions: Int?
        public init(phase: String = "idle", op: String? = nil, label: String? = nil, step: String? = nil, error: String? = nil, detail: String? = nil, log: String? = nil, from: String? = nil, startedAt: String? = nil, finishedAt: String? = nil, waiting: Int? = nil, waitingCards: Int? = nil, waitingSessions: Int? = nil) {
            self.phase = phase; self.op = op; self.label = label; self.step = step; self.error = error; self.detail = detail; self.log = log; self.from = from; self.startedAt = startedAt; self.finishedAt = finishedAt; self.waiting = waiting
            self.waitingCards = waitingCards; self.waitingSessions = waitingSessions
        }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            phase = (try? c.decode(String.self, forKey: .phase)) ?? "idle"
            op = try? c.decodeIfPresent(String.self, forKey: .op)
            label = try? c.decodeIfPresent(String.self, forKey: .label)
            step = try? c.decodeIfPresent(String.self, forKey: .step)
            error = try? c.decodeIfPresent(String.self, forKey: .error)
            detail = try? c.decodeIfPresent(String.self, forKey: .detail)
            log = try? c.decodeIfPresent(String.self, forKey: .log)
            from = try? c.decodeIfPresent(String.self, forKey: .from)
            startedAt = try? c.decodeIfPresent(String.self, forKey: .startedAt)
            finishedAt = try? c.decodeIfPresent(String.self, forKey: .finishedAt)
            waiting = try? c.decodeIfPresent(Int.self, forKey: .waiting)
            waitingCards = try? c.decodeIfPresent(Int.self, forKey: .waitingCards)
            waitingSessions = try? c.decodeIfPresent(Int.self, forKey: .waitingSessions)
        }
        enum CodingKeys: String, CodingKey { case phase, op, label, step, error, detail, log, from, startedAt, finishedAt, waiting, waitingCards, waitingSessions }
    }

    /// The hub runs from a separate install (Versions/<label>); false means from a working folder (not migrated).
    public var installed: Bool
    /// VERSION of the running code.
    public var running: String?
    /// Label of the version the daemon runs from.
    public var label: String?
    public var current: Version?
    public var previous: Version?
    public var enabled: Bool
    public var setting: Bool
    public var config: Bool
    public var configured: Bool
    public var checkedAt: String?
    public var nextCheckAt: String?
    public var error: String?
    public var checking: Bool
    public var available: Available?
    public var install: Install
    /// Why install and rollback are unavailable: estop | not-installed | busy | nil.
    public var blocked: String?
    /// Where new versions come from: "git" (vX.Y.Z tags in origin) or "brew" (the Homebrew formula's tree; installed with
    /// `brew install` + `agenthub setup`, updated with `brew upgrade agent-hub`). nil — an older daemon (git).
    public var source: String?
    /// brew mode: the brew source directory (<prefix>/opt/agent-hub/libexec).
    public var brew: String?

    /// The hub follows Homebrew, not git tags.
    public var isBrew: Bool { source == "brew" }

    public init(installed: Bool = true, running: String? = nil, label: String? = nil, current: Version? = nil, previous: Version? = nil, enabled: Bool = true, setting: Bool = true, config: Bool = true, configured: Bool = true, checkedAt: String? = nil, nextCheckAt: String? = nil, error: String? = nil, checking: Bool = false, available: Available? = nil, install: Install = Install(), blocked: String? = nil, source: String? = nil, brew: String? = nil) {
        self.installed = installed; self.running = running; self.label = label; self.current = current; self.previous = previous
        self.enabled = enabled; self.setting = setting; self.config = config; self.configured = configured
        self.checkedAt = checkedAt; self.nextCheckAt = nextCheckAt; self.error = error; self.checking = checking
        self.available = available; self.install = install; self.blocked = blocked
        self.source = source; self.brew = brew
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        installed = (try? c.decode(Bool.self, forKey: .installed)) ?? false
        running = try? c.decodeIfPresent(String.self, forKey: .running)
        label = try? c.decodeIfPresent(String.self, forKey: .label)
        current = try? c.decodeIfPresent(Version.self, forKey: .current)
        previous = try? c.decodeIfPresent(Version.self, forKey: .previous)
        enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? false
        setting = (try? c.decode(Bool.self, forKey: .setting)) ?? true
        config = (try? c.decode(Bool.self, forKey: .config)) ?? true
        configured = (try? c.decode(Bool.self, forKey: .configured)) ?? false
        checkedAt = try? c.decodeIfPresent(String.self, forKey: .checkedAt)
        nextCheckAt = try? c.decodeIfPresent(String.self, forKey: .nextCheckAt)
        error = try? c.decodeIfPresent(String.self, forKey: .error)
        checking = (try? c.decode(Bool.self, forKey: .checking)) ?? false
        available = try? c.decodeIfPresent(Available.self, forKey: .available)
        install = (try? c.decode(Install.self, forKey: .install)) ?? Install()
        blocked = try? c.decodeIfPresent(String.self, forKey: .blocked)
        source = try? c.decodeIfPresent(String.self, forKey: .source)
        brew = try? c.decodeIfPresent(String.self, forKey: .brew)
    }

    enum CodingKeys: String, CodingKey {
        case installed, running, label, current, previous, enabled, setting, config, configured, checkedAt, nextCheckAt, error, checking, available, install, blocked, source, brew
    }
}

private extension String {
    /// nil for an empty string.
    var nonEmpty: String? { isEmpty ? nil : self }
}
