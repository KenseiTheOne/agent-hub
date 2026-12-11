import Foundation
import Testing
@testable import AgentHubKit

// Task 143: the manager lists plugins grouped by tier (built-in, official, own, community, local), alphabetical inside.
// Task 144: the manager's search field.

private struct Item { var id: String; var title: String; var tier: PluginTier }

private func sort(_ items: [Item]) -> [String] {
    PluginListing.sorted(items, tier: \.tier, title: \.title, id: \.id).map(\.id)
}

@Suite struct PluginListingTests {
    @Test func groupsByTierThenAlphabetical() {
        let items = [
            Item(id: "mine", title: "Zeta", tier: .own),
            Item(id: "dev", title: "Alpha", tier: .local),
            Item(id: "quota", title: "Quota", tier: .builtin),
            Item(id: "tracker", title: "Tracker", tier: .official),
            Item(id: "comm", title: "Beta", tier: .community),
            Item(id: "agents", title: "background agents", tier: .builtin),
            Item(id: "mail", title: "Mail", tier: .official),
            Item(id: "notes", title: "Notes", tier: .own),
        ]
        #expect(sort(items) == ["agents", "quota", "mail", "tracker", "notes", "mine", "comm", "dev"])
    }

    @Test func alphabeticalLikeFinderInsideAGroup() {
        // case-insensitive, numbers by value ("Agent 9" before "Agent 10"), equal titles — by id
        let items = [
            Item(id: "a10", title: "Agent 10", tier: .builtin),
            Item(id: "b", title: "agent 9", tier: .builtin),
            Item(id: "a", title: "agent 9", tier: .builtin),
        ]
        #expect(sort(items) == ["a", "b", "a10"])
    }

    @Test func emptyQueryMatchesEverything() {
        #expect(PluginListing.matches("", ["Quota"]))
        #expect(PluginListing.matches("   ", ["Quota"]))
    }

    @Test func everyWordMustBeFoundInSomeField() {
        let fields: [String?] = ["Mail: очередь", "mail-queue", nil]
        #expect(PluginListing.matches("mail queue", fields))       // one word in the title, the other in the id
        #expect(PluginListing.matches("ОЧЕРЕДЬ", fields))          // case-insensitive
        #expect(!PluginListing.matches("mail spend", fields))      // "spend" is nowhere
    }

    @Test func ignoresDiacritics() {
        #expect(PluginListing.matches("cafe", ["Café"]))
        #expect(PluginListing.matches("ёлка", ["Елка"]))
    }
}
