import Foundation

/// The order and the search of the plugin manager's lists (Installed and Catalog): grouped by tier — built-in, official,
/// own, community, local — and alphabetical by title inside a group (as Finder sorts), then by id for equal titles.
/// The sidebar keeps its own order (`PluginOrder`): there the human arranges plugins by hand.
public enum PluginListing {
    /// The place of a tier in the list: the more the hub vouches for a plugin, the higher it is.
    public static func rank(_ tier: PluginTier) -> Int {
        switch tier {
        case .builtin: return 0
        case .official: return 1
        case .own: return 2
        case .community: return 3
        case .local: return 4
        }
    }

    /// Items grouped by tier, alphabetical by title inside a group.
    public static func sorted<T>(_ items: [T], tier: (T) -> PluginTier, title: (T) -> String, id: (T) -> String) -> [T] {
        items.sorted { a, b in
            let ra = rank(tier(a)), rb = rank(tier(b))
            if ra != rb { return ra < rb }
            let c = title(a).localizedStandardCompare(title(b))
            return c != .orderedSame ? c == .orderedAscending : id(a) < id(b)
        }
    }

    /// Whether a plugin matches the search query: every word of the query is found in one of the fields (title, id,
    /// description…), ignoring case and diacritics: "mail queue" finds a plugin titled "Mail" whose id is "mail-queue".
    /// An empty or blank query matches everything.
    public static func matches(_ query: String, _ fields: [String?]) -> Bool {
        let words = query.split(whereSeparator: \.isWhitespace)
        guard !words.isEmpty else { return true }
        let haystack = fields.compactMap { $0 }
        return words.allSatisfy { w in
            haystack.contains { $0.range(of: w, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
        }
    }
}
