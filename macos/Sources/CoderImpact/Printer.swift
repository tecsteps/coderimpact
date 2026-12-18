import AppKit
import PDFKit
import WebKit

/// Prints what the page hands over (File > Print, ⌘P): an HTML document laid
/// out for paper in a hidden web view, or a PDF as it is. The system print
/// panel shows as a sheet on the window.
@MainActor
final class Printer: NSObject, WKNavigationDelegate {
    private var webView: WKWebView?
    /// The hidden view sits in an off-screen window: outside a window, WebKit's pagination never ends.
    private var holder: NSWindow?
    private var window: NSWindow?
    private var title = ""
    private var done: ((String?) -> Void)?
    /// Kept alive until its print panel is closed.
    private static var active = Set<Printer>()

    /// Tests: CODERIMPACT_PRINT_TO=/path/out.pdf saves the job there instead of showing the print panel.
    private static func testTarget(_ info: NSPrintInfo, _ op: NSPrintOperation, window: NSWindow) -> Bool {
        guard let path = ProcessInfo.processInfo.environment["CODERIMPACT_PRINT_TO"] else { return false }
        info.jobDisposition = .save
        info.dictionary()[NSPrintInfo.AttributeKey.jobSavingURL] = URL(fileURLWithPath: path)
        op.printInfo = info
        op.showsPrintPanel = false
        op.showsProgressPanel = false
        // Like the real path: WebKit lays out the pages asynchronously.
        op.runModal(for: window, delegate: nil, didRun: nil, contextInfo: nil)
        return true
    }

    static func printHTML(_ html: String, title: String, window: NSWindow, done: @escaping (String?) -> Void) {
        let p = Printer()
        active.insert(p)
        p.window = window
        p.title = title
        p.done = done
        // A page the size of a sheet: the print operation lays it out again for the paper chosen.
        let frame = NSRect(x: 0, y: 0, width: 794, height: 1123)
        let wv = WKWebView(frame: frame)
        wv.navigationDelegate = p
        p.webView = wv
        let holder = NSWindow(contentRect: frame.offsetBy(dx: -20_000, dy: -20_000), styleMask: [.borderless], backing: .buffered, defer: false)
        holder.isReleasedWhenClosed = false
        holder.contentView = wv
        holder.orderBack(nil)
        p.holder = holder
        wv.loadHTMLString(html, baseURL: nil)
    }

    static func printPDF(_ data: Data, title: String, window: NSWindow) -> String? {
        guard let doc = PDFDocument(data: data) else { return "The PDF could not be read." }
        let info = NSPrintInfo.shared.copy() as! NSPrintInfo
        info.jobDisposition = .spool
        guard let op = doc.printOperation(for: info, scalingMode: .pageScaleDownToFit, autoRotate: true) else { return "The PDF cannot be printed." }
        op.jobTitle = title
        if testTarget(info, op, window: window) { return nil }
        op.showsPrintPanel = true
        op.showsProgressPanel = true
        op.runModal(for: window, delegate: nil, didRun: nil, contextInfo: nil)
        return nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        // Fonts and images settle first.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [self] in
            guard let window else { return finish("No window to print from.") }
            let info = NSPrintInfo.shared.copy() as! NSPrintInfo
            info.horizontalPagination = .automatic
            info.verticalPagination = .automatic
            info.isHorizontallyCentered = false
            info.isVerticallyCentered = false
            let op = webView.printOperation(with: info)
            op.jobTitle = title
            op.showsPrintPanel = true
            op.showsProgressPanel = true
            // Without a frame the web view prints empty pages.
            op.view?.frame = webView.bounds
            if Printer.testTarget(info, op, window: window) { return finish(nil) }
            op.runModal(for: window, delegate: self, didRun: #selector(printed(_:success:contextInfo:)), contextInfo: nil)
            done?(nil)
            done = nil
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finish(error.localizedDescription)
    }

    @objc private func printed(_ op: NSPrintOperation, success: Bool, contextInfo: UnsafeMutableRawPointer?) {
        finish(nil)
    }

    private func finish(_ error: String?) {
        done?(error)
        done = nil
        webView = nil
        holder?.orderOut(nil)
        holder?.close()
        holder = nil
        Printer.active.remove(self)
    }
}

/// Open With: the apps that can open a file, and opening it in one of them.
@MainActor
enum OpenWith {
    private static var iconCache: [String: String] = [:]

    /// The apps for a file or folder, the default app first; each with a small icon as a PNG data URL.
    static func apps(for url: URL) -> [[String: Any]] {
        let ws = NSWorkspace.shared
        let def = ws.urlForApplication(toOpen: url)
        var urls = ws.urlsForApplications(toOpen: url)
        if let def { urls.removeAll { $0 == def }; urls.insert(def, at: 0) }
        var seen = Set<String>()
        return urls.prefix(30).compactMap { app in
            let name = FileManager.default.displayName(atPath: app.path).replacingOccurrences(of: ".app", with: "")
            guard seen.insert(name).inserted else { return nil }
            return ["name": name, "path": app.path, "icon": icon(app.path), "isDefault": app == def]
        }
    }

    private static func icon(_ path: String) -> String {
        if let hit = iconCache[path] { return hit }
        let img = NSWorkspace.shared.icon(forFile: path)
        let size = NSSize(width: 32, height: 32)
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 32, pixelsHigh: 32, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        img.draw(in: NSRect(origin: .zero, size: size))
        NSGraphicsContext.restoreGraphicsState()
        let url = "data:image/png;base64," + (rep.representation(using: .png, properties: [:])?.base64EncodedString() ?? "")
        iconCache[path] = url
        return url
    }

    static func open(_ url: URL, app: URL) {
        NSWorkspace.shared.open([url], withApplicationAt: app, configuration: NSWorkspace.OpenConfiguration())
    }

    /// "Other…": choose any app.
    static func chooseApp(for url: URL, window: NSWindow?, done: @escaping (Bool) -> Void) {
        let panel = NSOpenPanel()
        panel.directoryURL = URL(fileURLWithPath: "/Applications")
        panel.allowedContentTypes = [.application]
        panel.canChooseDirectories = false
        panel.prompt = "Open"
        panel.message = "Choose an app to open \(url.lastPathComponent) with."
        let handle: (NSApplication.ModalResponse) -> Void = { r in
            guard r == .OK, let app = panel.url else { return done(false) }
            open(url, app: app)
            done(true)
        }
        if let window { panel.beginSheetModal(for: window, completionHandler: handle) } else { handle(panel.runModal()) }
    }
}
