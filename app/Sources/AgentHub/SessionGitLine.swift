import AgentHubKit
import SwiftUI

/// The git line of a session row: the branch, what isn't committed or pushed, and an orange mark when another live session
/// works in the same folder. Quiet when there's nothing to do: the branch alone, the rest is in the tooltip. Nothing at all
/// without a repository.
struct SessionGitLine: View {
    let store: HubStore
    let git: SessionGit?

    private static let font = Font.system(size: 11)

    var body: some View {
        if let git {
            let names = store.neighbours(of: git)
            // from the widest to the narrowest: the mark moves to a line of its own, the branch gets shorter and then goes;
            // what isn't committed or pushed stays
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { state(git, git.branchText); shared(git, names) }
                stacked(git, git.branchText, names)
                stacked(git, git.branchText(max: 24), names)
                stacked(git, git.branchText(max: 12), names)
                stacked(git, git.notes.isEmpty ? git.branchText : nil, names)
            }
            // no minimum width of its own: in the narrowest panel the row must not grow because of it
            .frame(minWidth: 0, alignment: .leading)
            .clipped()
        }
    }

    private func stacked(_ git: SessionGit, _ branch: String?, _ names: [String]) -> some View {
        // the mark is no reason to shorten the branch: it is cut by itself
        VStack(alignment: .leading, spacing: 1) {
            state(git, branch)
            shared(git, names).frame(idealWidth: 0, maxWidth: .infinity, alignment: .leading)
        }
    }

    private func state(_ git: SessionGit, _ branch: String?) -> some View {
        HStack(spacing: 4) {
            Image(systemName: "arrow.triangle.branch").font(.system(size: 9))
            if let branch { Text(branch).lineLimit(1).truncationMode(.middle) }
            if !git.notes.isEmpty {
                Text((branch == nil ? "" : "· ") + git.notes.joined(separator: " · ")).lineLimit(1).foregroundStyle(.white.opacity(0.7))
            }
        }
        .font(Self.font).foregroundStyle(.white.opacity(0.42))
        .tip(git.details)
    }

    @ViewBuilder private func shared(_ git: SessionGit, _ names: [String]) -> some View {
        if let text = git.sharedText(names: names) {
            HStack(spacing: 4) {
                Image(systemName: "folder.fill.badge.person.crop").font(.system(size: 9))
                Text(text).lineLimit(1).truncationMode(.tail)
            }
            .font(Self.font).foregroundStyle(hexColor(0xFFB340, 0.9))
            .tip(git.sharedDetails(names: names))
        }
    }
}
