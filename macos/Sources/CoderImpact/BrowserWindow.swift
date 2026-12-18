import AppKit
import WebKit

/// One app window: a WKWebView showing coderimpact://app/<route>. Links to
/// other sites open in the default browser.
@MainActor
final class BrowserWindow: NSWindowController, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    let webView: WKWebView
    private let bridge: NativeBridge
    private var titleObservation: NSKeyValueObservation?
    private var urlObservation: NSKeyValueObservation?
    var onClose: ((BrowserWindow) -> Void)?
    var onFirstLoad: ((BrowserWindow) -> Void)?
    /// The page, size, position or tab changed: the window session is saved.
    var onChange: (() -> Void)?
    private var requestedRoute = "/"

    /// The page shown (or being opened), as a route: path, query and line.
    var currentRoute: String {
        if let u = webView.url, u.scheme == AppSchemeHandler.scheme { return Self.route(of: u) }
        return requestedRoute
    }

    static func configuration(schemeHandler: AppSchemeHandler, bridge: NativeBridge) -> WKWebViewConfiguration {
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(schemeHandler, forURLScheme: AppSchemeHandler.scheme)
        config.websiteDataStore = .default()
        config.userContentController.addUserScript(NativeBridge.userScript)
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: NativeBridge.name)
        config.preferences.isElementFullscreenEnabled = true
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.suppressesIncrementalRendering = false
        return config
    }

    init(schemeHandler: AppSchemeHandler, route: String) {
        let bridge = NativeBridge()
        self.bridge = bridge
        let config = Self.configuration(schemeHandler: schemeHandler, bridge: bridge)
        webView = DropWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 820), configuration: config)
        webView.isInspectable = true
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsMagnification = false
        webView.setValue(false, forKey: "drawsBackground") // no white flash in dark mode

        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        window.title = "CoderImpact"
        window.minSize = NSSize(width: 520, height: 380)
        window.titlebarAppearsTransparent = true
        window.backgroundColor = .windowBackgroundColor
        window.tabbingMode = .preferred
        window.tabbingIdentifier = "CoderImpact"
        window.contentView = webView
        window.isReleasedWhenClosed = false
        super.init(window: window)
        bridge.window = window
        bridge.webView = webView
        window.delegate = self
        webView.navigationDelegate = self
        webView.uiDelegate = self
        titleObservation = webView.observe(\.title, options: [.new]) { [weak self] wv, _ in
            MainActor.assumeIsolated {
                let t = wv.title ?? ""
                self?.window?.title = t.isEmpty ? "CoderImpact" : t
            }
        }
        urlObservation = webView.observe(\.url, options: [.new]) { [weak self] wv, _ in
            MainActor.assumeIsolated {
                if let u = wv.url, u.scheme == AppSchemeHandler.scheme { UserDefaults.standard.set(Self.route(of: u), forKey: "lastRoute") }
                self?.onChange?()
            }
        }
        load(route: route)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    static func route(of url: URL) -> String {
        var s = url.path.isEmpty ? "/" : url.path
        if let q = url.query { s += "?" + q }
        if let f = url.fragment { s += "#" + f }
        return s
    }

    func load(route: String) {
        let r = route.hasPrefix("/") ? route : "/" + route
        requestedRoute = r
        if let url = URL(string: AppSchemeHandler.origin + r) { webView.load(URLRequest(url: url)) }
    }

    /// Opens a folder in this window: the page registers it and shows its tree.
    func openFolder(path: String, name: String, file: String? = nil) {
        var c = URLComponents()
        c.path = "/"
        c.queryItems = [URLQueryItem(name: "open-folder", value: path), URLQueryItem(name: "name", value: name)]
        if let file { c.queryItems?.append(URLQueryItem(name: "file", value: file)) }
        load(route: c.string ?? "/")
    }

    var isOnStartPage: Bool {
        guard let u = webView.url else { return true }
        return u.path == "/" || u.path.isEmpty
    }

    // MARK: Navigation

    private var loadedOnce = false

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if !loadedOnce {
            loadedOnce = true
            onFirstLoad?(self)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if url.scheme == AppSchemeHandler.scheme || url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" {
            return decisionHandler(.allow)
        }
        if action.targetFrame?.isMainFrame == false { return decisionHandler(.allow) }
        if ["http", "https", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    /// window.open and target=_blank: our own routes in a new tab, other sites in the browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if url.scheme == AppSchemeHandler.scheme { AppDelegate.shared.newWindow(route: Self.route(of: url), tabbedWith: window) }
            else { NSWorkspace.shared.open(url) }
        }
        return nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window!) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.beginSheetModal(for: window!) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window!) { completionHandler($0 == .alertFirstButtonReturn ? field.stringValue : nil) }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window!) { completionHandler($0 == .OK ? panel.urls : nil) }
    }

    // MARK: Window

    func windowWillClose(_ notification: Notification) {
        onClose?(self)
    }

    func windowDidMove(_ notification: Notification) { onChange?() }
    func windowDidResize(_ notification: Notification) { onChange?() }
    func windowDidBecomeKey(_ notification: Notification) { onChange?() }
    func windowDidEnterFullScreen(_ notification: Notification) { onChange?() }
    func windowDidExitFullScreen(_ notification: Notification) { onChange?() }

    /** File > Print (⌘P): the page prints the open document. */
    @objc func printDocument(_ sender: Any?) {
        webView.callAsyncJavaScript("return typeof window.coderimpactCommand === 'function' ? !!window.coderimpactCommand('print') : false", arguments: [:], in: nil, in: .page) { result in
            if ((try? result.get()) as? Bool) != true { NSSound.beep() }
        }
    }

    /** Navigate menu: runs the page's command; on a page without a project, ⌘O opens a folder. */
    @objc func navigateCommand(_ sender: NSMenuItem) {
        let names = ["go-to-file", "go-to-symbol", "recent-files", "find-in-files"]
        guard sender.tag < names.count else { return }
        let name = names[sender.tag]
        webView.callAsyncJavaScript(
            "return typeof window.coderimpactCommand === 'function' ? !!window.coderimpactCommand(name) : false",
            arguments: ["name": name], in: nil, in: .page
        ) { result in
            let handled = (try? result.get()) as? Bool ?? false
            if !handled && sender.tag <= 1 { AppDelegate.shared.openFolderAction(nil) }
        }
    }

    @objc func goBack(_ sender: Any?) { webView.goBack() }
    @objc func goForward(_ sender: Any?) { webView.goForward() }
    @objc func goHome(_ sender: Any?) { load(route: "/") }
    @objc func reloadPage(_ sender: Any?) { webView.reload() }
    @objc func actualSize(_ sender: Any?) { setZoom(1) }
    @objc func zoomIn(_ sender: Any?) { setZoom(min(webView.pageZoom + 0.1, 3)) }
    @objc func zoomOut(_ sender: Any?) { setZoom(max(webView.pageZoom - 0.1, 0.5)) }

    private func setZoom(_ z: CGFloat) {
        webView.pageZoom = z
        UserDefaults.standard.set(Double(z), forKey: "pageZoom")
    }

    func applySavedZoom() {
        let z = UserDefaults.standard.double(forKey: "pageZoom")
        if z > 0 { webView.pageZoom = z }
    }
}

/// Notes the files of a drop while it happens: the page only sees their names
/// and bytes, and copies them by asking for the "drag" source afterwards.
final class DropWebView: WKWebView {
    private(set) static var dropped: [String] = []

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        Self.dropped = FileClipboard.files(sender.draggingPasteboard)
        return super.performDragOperation(sender)
    }

    /// The files of the last drop, once.
    static func take() -> [String] {
        defer { dropped = [] }
        return dropped
    }
}
