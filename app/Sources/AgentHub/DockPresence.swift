import AgentHubKit
import AppKit

/// The app in the Dock and in ⌘Tab while the panel is open. The hub is a menu bar app (LSUIElement), so a panel that
/// went under other windows had no way back except the menu bar icon; with the Dock icon it is switched to, minimized
/// and brought back like any window. Once the panel is closed the hub is only in the menu bar again.
/// Diagnostic launches (snapshots, self-checks) never show up in the Dock.
@MainActor
enum DockPresence {
    private(set) static weak var panel: NSWindow?
    private static var tokens: [NSObjectProtocol] = []

    /// The panel's window, as soon as its content is in it. SwiftUI may bring a new window for the same scene.
    static func watch(_ w: NSWindow) {
        guard panel !== w else { return }
        tokens.forEach { NotificationCenter.default.removeObserver($0) }
        panel = w
        let on = { (name: Notification.Name, run: @escaping @MainActor () -> Void) in
            NotificationCenter.default.addObserver(forName: name, object: w, queue: .main) { _ in MainActor.assumeIsolated { run() } }
        }
        tokens = [
            on(NSWindow.didBecomeKeyNotification) { show() },
            // the window is still visible while it closes: look once it is gone
            on(NSWindow.willCloseNotification) { DispatchQueue.main.async { hideIfClosed() } },
        ]
        if w.isVisible { show() }
    }

    /// Before the panel is shown and activated: a policy changed after that leaves the menu bar without the app's menu.
    static func show() {
        guard !QuitPolicy.isDiagnostic(arguments: CommandLine.arguments), NSApp.activationPolicy() != .regular else { return }
        NSApp.setActivationPolicy(.regular)
    }

    private static func hideIfClosed() {
        if let w = panel, w.isVisible || w.isMiniaturized { return }
        guard NSApp.activationPolicy() == .regular else { return }
        NSApp.setActivationPolicy(.accessory)
    }
}
