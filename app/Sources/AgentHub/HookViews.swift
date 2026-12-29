import AgentHubKit
import AppKit
import SwiftUI

// The hook: the panel row "the hub hasn't heard from it" and the block in Settings → Hub service. Both offer the buttons
// that connect it (AgentHubKit/HookSetup.swift) and keep the command to copy.

/// "Connect" / "Disconnect" for one agent. The core asks before anything runs; while the hub is paused or this copy of the
/// app isn't pinned the button is off and says why.
struct HookButton: View {
    let store: HubStore
    let agent: HookAgent
    var primary = false

    var body: some View {
        let op = agent.next
        let block = store.gate(primitive: "hook.\(op.rawValue)", needsBridge: false)
        let on = primary && op == .connect
        Button(HookSetupText.button(agent)) { Task { await store.setupHook(agent, op) } }
            .buttonStyle(CapsuleStyle(fill: on ? .white : .white.opacity(0.12), stroke: on ? .clear : .white.opacity(0.14), text: on ? .black : .white, height: 26, expand: false))
            .disabled(block != nil || !agent.found || agent.busy != nil || store.busyAction != nil)
            .tip(block?.help ?? "")
    }
}

/// The command, whole and selectable, with "Copy".
struct HookCommand: View {
    let command: String
    var primary = false
    private let copiedStore = State(initialValue: false)

    init(_ command: String, primary: Bool = false) { self.command = command; self.primary = primary }

    var body: some View {
        HStack(spacing: 8) {
            Text(command).font(.system(size: 11.5, design: .monospaced)).foregroundStyle(.white.opacity(0.85))
                .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 8).fill(Color.black.opacity(0.25)))
            Button(copiedStore.wrappedValue ? tr("Скопировано", "Copied") : tr("Скопировать", "Copy")) {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(command, forType: .string)
                copiedStore.wrappedValue = true
            }
            .buttonStyle(CapsuleStyle(fill: primary ? .white : .white.opacity(0.12), stroke: primary ? .clear : .white.opacity(0.14), text: primary ? .black : .white, height: 26, expand: false))
        }
        .onChange(of: command) { copiedStore.wrappedValue = false }
    }
}

/// The panel row. Not connected — what it means, a button per agent found on this Mac and the command; connected and not
/// heard from yet — what to do for it to start working. "Dismiss" hides it for this hub.
struct HookNotice: View {
    let store: HubStore
    let hook: HookInfo?
    let hide: () -> Void

    var body: some View {
        let setup = store.state?.hookSetup
        let found = setup?.agents.filter(\.found) ?? []
        let waiting = setup?.waiting ?? []
        // connected agents wait for their first event: the row offers only what is left to connect
        let offered = found.filter { $0.next == .connect }
        let failed = found.first { $0.failure != nil }
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: waiting.isEmpty ? "link.badge.plus" : "checkmark.circle").font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(waiting.isEmpty ? .white.opacity(0.7) : hexColor(0x7EE29B))
                    .frame(width: 14)
                VStack(alignment: .leading, spacing: 2) {
                    Text(HookSetupText.title(setup)).font(.system(size: 12.5, weight: .semibold)).fixedSize(horizontal: false, vertical: true)
                    Text(HookSetupText.detail(setup, hook: hook)).font(.system(size: 11.5)).foregroundStyle(.white.opacity(0.6)).fixedSize(horizontal: false, vertical: true)
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                if let failed, let text = HookSetupText.failure(failed) {
                    Text(text).font(.system(size: 11.5)).foregroundStyle(hexColor(0xFFC56B)).fixedSize(horizontal: false, vertical: true)
                }
                if let failed {
                    HookCommand(HookSetupText.command(failed))
                } else if waiting.isEmpty {
                    HookCommand(HookText.command(hook), primary: found.isEmpty)
                }
                HStack(spacing: 8) {
                    ForEach(offered) { a in HookButton(store: store, agent: a, primary: waiting.isEmpty && a.id == offered.first?.id) }
                    Spacer(minLength: 0)
                    Button(NotifyPermissionText.hide, action: hide)
                        .buttonStyle(CapsuleStyle(fill: Color.white.opacity(0.14), stroke: .clear, text: .white, height: 26, expand: false))
                }
            }
            .padding(.leading, 24)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 14).fill(Color.white.opacity(0.06)))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Color.white.opacity(0.1), lineWidth: 0.5))
    }
}

/// Settings → Hub service: when the hook was last heard from, then a line and a button per agent. An older daemon — the
/// command only.
struct HookSettings: View {
    let store: HubStore
    let hook: HookInfo

    var body: some View {
        let setup = store.state?.hookSetup
        VStack(alignment: .leading, spacing: 6) {
            if let line = HookText.lastEvent(hook) {
                Text(line).font(.system(size: 12)).foregroundStyle(.white.opacity(0.7))
            } else if HookText.shows(hook) {
                Text(HookSetupText.title(setup)).font(.system(size: 12, weight: .semibold))
                if setup?.waiting.isEmpty ?? true {
                    Text(HookSetupText.detail(setup, hook: hook)).font(.system(size: 11.5)).foregroundStyle(.white.opacity(0.6)).fixedSize(horizontal: false, vertical: true)
                }
            }
            if let setup {
                ForEach(setup.shown) { a in row(a) }
            } else if HookText.shows(hook) {
                HookCommand(HookText.command(hook))
            }
        }
    }

    @ViewBuilder private func row(_ a: HookAgent) -> some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 1) {
                Text(a.title).font(.system(size: 12, weight: .medium))
                Text(HookSetupText.status(a)).font(.system(size: 11.5)).foregroundStyle(.white.opacity(0.55)).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            if a.found { HookButton(store: store, agent: a) }
        }
        .padding(.top, 2)
        if let text = HookSetupText.failure(a) {
            Text(text).font(.system(size: 11.5)).foregroundStyle(hexColor(0xFFC56B)).fixedSize(horizontal: false, vertical: true)
        }
        // the command stays the other way: to connect what isn't connected, or to finish what failed
        if a.busy == nil, a.failure != nil || a.next == .connect { HookCommand(HookSetupText.command(a)) }
    }
}
