import AppKit

/// Recently opened folders, newest first, for File > Open Recent and the Dock menu.
enum RecentFolders {
    private static let key = "recentFolders"

    static var all: [String] {
        (UserDefaults.standard.stringArray(forKey: key) ?? []).filter { FileManager.default.fileExists(atPath: $0) }
    }

    static func note(_ path: String) {
        var list = all.filter { $0 != path }
        list.insert(path, at: 0)
        UserDefaults.standard.set(Array(list.prefix(12)), forKey: key)
    }

    static func clear() { UserDefaults.standard.removeObject(forKey: key) }
}

@MainActor
enum MainMenu {
    static func build() -> NSMenu {
        let main = NSMenu()
        let app = AppDelegate.shared

        let appMenu = submenu(main, "CoderImpact")
        appMenu.addItem(withTitle: "About CoderImpact", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        let services = NSMenuItem(title: "Services", action: nil, keyEquivalent: "")
        services.submenu = NSMenu()
        NSApp.servicesMenu = services.submenu
        appMenu.addItem(services)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide CoderImpact", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]))
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit CoderImpact", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let file = submenu(main, "File")
        file.addItem(item("New Window", #selector(AppDelegate.newWindowAction(_:)), "n", target: app))
        file.addItem(item("New Tab", #selector(AppDelegate.newTabAction(_:)), "t", target: app))
        file.addItem(item("Open…", #selector(AppDelegate.openFolderAction(_:)), "o", target: app))
        let recent = NSMenuItem(title: "Open Recent", action: nil, keyEquivalent: "")
        let recentMenu = NSMenu(title: "Open Recent")
        recentMenu.delegate = RecentMenuDelegate.shared
        recent.submenu = recentMenu
        file.addItem(recent)
        file.addItem(.separator())
        file.addItem(item("Print…", #selector(BrowserWindow.printDocument(_:)), "p"))
        file.addItem(.separator())
        file.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")

        // Standard selectors: WKWebView implements them, and the page sees ⌘Z, ⌘C… first.
        let edit = submenu(main, "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(item("Redo", Selector(("redo:")), "z", [.command, .shift]))
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        let view = submenu(main, "View")
        view.addItem(item("Reload Page", #selector(BrowserWindow.reloadPage(_:)), "r", [.command, .option]))
        view.addItem(.separator())
        view.addItem(withTitle: "Actual Size", action: #selector(BrowserWindow.actualSize(_:)), keyEquivalent: "0")
        view.addItem(withTitle: "Zoom In", action: #selector(BrowserWindow.zoomIn(_:)), keyEquivalent: "+")
        view.addItem(withTitle: "Zoom Out", action: #selector(BrowserWindow.zoomOut(_:)), keyEquivalent: "-")
        view.addItem(.separator())
        view.addItem(item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]))

        // WebStorm's Navigate keys. The menu sees them before the page, so it hands them on.
        let nav = submenu(main, "Navigate")
        nav.addItem(item("File…", #selector(BrowserWindow.navigateCommand(_:)), "o", [.command, .shift]))
        nav.addItem(item("Symbol…", #selector(BrowserWindow.navigateCommand(_:)), "o", [.command, .option]))
        nav.addItem(item("Recent Files…", #selector(BrowserWindow.navigateCommand(_:)), "e"))
        nav.addItem(item("Find in Files…", #selector(BrowserWindow.navigateCommand(_:)), "f", [.command, .shift]))
        for (i, it) in nav.items.enumerated() { it.tag = i }

        let go = submenu(main, "Go")
        go.addItem(withTitle: "Back", action: #selector(BrowserWindow.goBack(_:)), keyEquivalent: "[")
        go.addItem(withTitle: "Forward", action: #selector(BrowserWindow.goForward(_:)), keyEquivalent: "]")
        go.addItem(item("Start Page", #selector(BrowserWindow.goHome(_:)), "h", [.command, .shift]))

        let window = submenu(main, "Window")
        window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        window.addItem(.separator())
        window.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        NSApp.windowsMenu = window

        let help = submenu(main, "Help")
        help.addItem(item("CoderImpact Website", #selector(AppDelegate.openWebsite(_:)), "", target: app))
        NSApp.helpMenu = help
        return main
    }

    private static func submenu(_ main: NSMenu, _ title: String) -> NSMenu {
        let it = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        let m = NSMenu(title: title)
        it.submenu = m
        main.addItem(it)
        return m
    }

    private static func item(_ title: String, _ action: Selector, _ key: String, _ mods: NSEvent.ModifierFlags = [.command], target: AnyObject? = nil) -> NSMenuItem {
        let it = NSMenuItem(title: title, action: action, keyEquivalent: key)
        it.keyEquivalentModifierMask = mods
        it.target = target
        return it
    }
}

@MainActor
final class RecentMenuDelegate: NSObject, NSMenuDelegate {
    static let shared = RecentMenuDelegate()

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let folders = RecentFolders.all
        for path in folders {
            let url = URL(fileURLWithPath: path)
            let it = NSMenuItem(title: url.lastPathComponent, action: #selector(AppDelegate.openRecentFolder(_:)), keyEquivalent: "")
            it.target = AppDelegate.shared
            it.representedObject = url
            it.toolTip = path
            let icon = NSWorkspace.shared.icon(forFile: path)
            icon.size = NSSize(width: 16, height: 16)
            it.image = icon
            menu.addItem(it)
        }
        if !folders.isEmpty { menu.addItem(.separator()) }
        let clear = NSMenuItem(title: "Clear Menu", action: #selector(clearRecents(_:)), keyEquivalent: "")
        clear.target = self
        clear.isEnabled = !folders.isEmpty
        menu.addItem(clear)
    }

    @objc func clearRecents(_ sender: Any?) { RecentFolders.clear() }
}
