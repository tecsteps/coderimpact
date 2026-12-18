import AppKit

/// Every window and tab as it was left: its page (path, query and line), size,
/// position, tab order, the selected tab and which window was in front. Saved on
/// each change, restored on the next start.
@MainActor
enum WindowSession {
    struct Group: Codable {
        var frame: String
        var tabs: [String]
        var selected: Int
        var key: Bool
        var fullScreen: Bool
    }

    private static let defaultsKey = "windowSession"
    /// While quitting, windows that close are not "closed by the user".
    static var terminating = false
    private static var pending = false

    /// Saves soon (several changes in a row are saved once).
    static func saveSoon() {
        guard !terminating, !pending else { return }
        pending = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            pending = false
            saveNow()
        }
    }

    static func saveNow() {
        var seen = Set<ObjectIdentifier>()
        var groups: [Group] = []
        // Front to back.
        for win in NSApp.orderedWindows where win.windowController is BrowserWindow {
            let members = win.tabGroup?.windows ?? [win]
            guard let first = members.first, seen.insert(ObjectIdentifier(first)).inserted else { continue }
            let controllers = members.compactMap { $0.windowController as? BrowserWindow }
            guard !controllers.isEmpty else { continue }
            let selectedWindow = win.tabGroup?.selectedWindow ?? win
            groups.append(Group(
                frame: NSStringFromRect(selectedWindow.frame),
                tabs: controllers.map(\.currentRoute),
                selected: members.firstIndex(of: selectedWindow) ?? 0,
                key: members.contains { $0.isKeyWindow },
                fullScreen: selectedWindow.styleMask.contains(.fullScreen)))
        }
        if let data = try? JSONEncoder().encode(groups) { UserDefaults.standard.set(data, forKey: defaultsKey) }
    }

    static func load() -> [Group] {
        guard let data = UserDefaults.standard.data(forKey: defaultsKey) else { return [] }
        return (try? JSONDecoder().decode([Group].self, from: data)) ?? []
    }

    /// Opens the saved windows, back to front, so the one that was in front ends up in front.
    static func restore(using app: AppDelegate) -> BrowserWindow? {
        let groups = load()
        guard !groups.isEmpty else { return nil }
        var keyWindow: BrowserWindow?
        var front: BrowserWindow?
        for g in groups.reversed() where !g.tabs.isEmpty {
            let first = app.newWindow(route: g.tabs[0])
            first.window?.setFrame(NSRectFromString(g.frame), display: false)
            var members = [first]
            for route in g.tabs.dropFirst() {
                // Each tab goes right after the one before, so the order stays.
                members.append(app.newWindow(route: route, tabbedWith: members.last?.window))
            }
            let selected = members[min(max(g.selected, 0), members.count - 1)]
            selected.window?.makeKeyAndOrderFront(nil)
            if g.fullScreen { selected.window?.toggleFullScreen(nil) }
            if g.key { keyWindow = selected }
            front = selected
        }
        (keyWindow ?? front)?.window?.makeKeyAndOrderFront(nil)
        return keyWindow ?? front
    }
}
