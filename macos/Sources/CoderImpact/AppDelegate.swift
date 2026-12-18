import AppKit
import WebKit

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    static let shared = AppDelegate()

    private var windows: [BrowserWindow] = []
    private lazy var schemeHandler = AppSchemeHandler(webRoot: Self.webRoot)
    /// Folders handed over before the first window exists (Finder, Dock, command line).
    private var pendingFolders: [URL] = []
    private var launched = false
    let automation = Automation.fromArguments()

    static var webRoot: URL {
        if let override = ProcessInfo.processInfo.environment["CODERIMPACT_WEB_ROOT"] { return URL(fileURLWithPath: override) }
        return Bundle.main.resourceURL!.appendingPathComponent("web")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = MainMenu.build()
        launched = true
        // Folders passed on the command line: `CoderImpact.app/Contents/MacOS/CoderImpact ~/code/project`.
        for arg in CommandLine.arguments.dropFirst() where !arg.hasPrefix("-") && automation?.consumes(arg) != true {
            if FileManager.default.fileExists(atPath: arg) { pendingFolders.append(URL(fileURLWithPath: arg)) }
        }
        if pendingFolders.isEmpty, automation == nil, WindowSession.restore(using: self) != nil {
            // Every window and tab as it was left.
        } else if pendingFolders.isEmpty {
            let route = automation?.route ?? UserDefaults.standard.string(forKey: "lastRoute") ?? "/"
            let w = newWindow(route: route.contains("open-folder=") ? "/" : route)
            automation?.attach(to: w)
        } else {
            let folders = pendingFolders
            pendingFolders = []
            for (i, url) in folders.enumerated() {
                let w = open(item: url)
                if i == 0 { automation?.attach(to: w) }
            }
        }
        NSApp.activate(ignoringOtherApps: true)
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        let items = urls.filter(\.isFileURL)
        guard launched else { return pendingFolders.append(contentsOf: items) }
        for url in items { open(item: url) }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { newWindow(route: "/") }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // Automation runs do not change the saved windows.
        if automation == nil { WindowSession.saveNow() }
        WindowSession.terminating = true
        return .terminateNow
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    // MARK: Windows

    @discardableResult
    func newWindow(route: String, tabbedWith: NSWindow? = nil) -> BrowserWindow {
        let w = BrowserWindow(schemeHandler: schemeHandler, route: route)
        w.applySavedZoom()
        w.onClose = { [weak self] closed in
            self?.windows.removeAll { $0 === closed }
            if self?.automation == nil { WindowSession.saveSoon() }
        }
        w.onChange = { [weak self] in if self?.automation == nil { WindowSession.saveSoon() } }
        windows.append(w)
        if let tabbedWith, let win = w.window {
            tabbedWith.addTabbedWindow(win, ordered: .above)
        } else {
            if windows.count == 1 {
                if w.window?.setFrameUsingName("CoderImpactMain") != true { w.window?.center() }
                w.window?.setFrameAutosaveName("CoderImpactMain")
            } else if let prev = windows.dropLast().last?.window {
                w.window?.setFrame(prev.frame.offsetBy(dx: 24, dy: -24), display: false)
            }
        }
        w.showWindow(nil)
        return w
    }

    /// Opens a folder: in the front window when it shows the start page, otherwise in a new window.
    @discardableResult
    func open(folder url: URL, file: String? = nil) -> BrowserWindow {
        let path = FileService.shared.allow(url)
        RecentFolders.note(path)
        let front = (NSApp.keyWindow?.windowController as? BrowserWindow) ?? windows.last
        let target = (front?.isOnStartPage == true ? front : nil) ?? newWindow(route: "/")
        target.openFolder(path: path, name: url.lastPathComponent, file: file)
        target.window?.makeKeyAndOrderFront(nil)
        return target
    }

    private var front: BrowserWindow? { NSApp.keyWindow?.windowController as? BrowserWindow }

    // MARK: Menu actions

    @objc func newWindowAction(_ sender: Any?) { newWindow(route: "/") }

    @objc func newTabAction(_ sender: Any?) { newWindow(route: "/", tabbedWith: NSApp.keyWindow) }

    @objc func openFolderAction(_ sender: Any?) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = true
        panel.prompt = "Open"
        panel.message = "Choose a folder or a file to read and edit in CoderImpact. Files stay on this Mac."
        let done: (NSApplication.ModalResponse) -> Void = { r in
            if r == .OK, let url = panel.url { self.open(item: url) }
        }
        if let w = NSApp.keyWindow { panel.beginSheetModal(for: w, completionHandler: done) } else { done(panel.runModal()) }
    }

    /** A folder opens as a project; a file opens in its project: the Git repository around it, else its folder. */
    @discardableResult
    func open(item url: URL) -> BrowserWindow {
        var isDir: ObjCBool = false
        FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir)
        if isDir.boolValue { return open(folder: url) }
        let parent = url.deletingLastPathComponent()
        var root = parent
        var probe = parent
        while probe.path != "/" {
            if FileManager.default.fileExists(atPath: probe.appendingPathComponent(".git").path) { root = probe; break }
            probe = probe.deletingLastPathComponent()
        }
        let rel = String(url.standardizedFileURL.path.dropFirst(root.standardizedFileURL.path.count + 1))
        return open(folder: root, file: rel)
    }

    @objc func openWebsite(_ sender: Any?) { NSWorkspace.shared.open(URL(string: "https://coderimpact.com")!) }

    @objc func openRecentFolder(_ sender: NSMenuItem) {
        if let url = sender.representedObject as? URL { open(folder: url) }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool { true }
}
