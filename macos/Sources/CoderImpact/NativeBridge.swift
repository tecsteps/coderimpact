import AppKit
import WebKit

/// `window.coderimpactNative.call(cmd, args)` in the page: folder picking and
/// file access for local folders. Replies are JSON-compatible values; big
/// listings come back as one JSON string, which the page parses faster than
/// bridged arrays.
@MainActor
final class NativeBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "coderimpact"

    /// Defines window.coderimpactNative before the app's scripts run.
    static let userScript = WKUserScript(source: """
    (() => {
      const h = window.webkit.messageHandlers.\(name);
      window.coderimpactNative = Object.freeze({
        platform: "mac",
        version: \(jsonString(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev")),
        call: (cmd, args) => h.postMessage({ cmd, args: args ?? {} }),
      });
      document.documentElement.classList.add("native-mac");
    })();
    """, injectionTime: .atDocumentStart, forMainFrameOnly: true)

    weak var window: NSWindow?
    weak var webView: WKWebView?
    /// Live watchers of this window's page, by project root.
    private var watchers: [String: FileWatcher] = [:]

    /// Pushes a batch of changed files to the page as a `coderimpact-fs` event.
    private func push(root: String, batch: FileWatcher.Batch) {
        webView?.callAsyncJavaScript(
            "window.dispatchEvent(new CustomEvent('coderimpact-fs', { detail: { root, paths, git, overflow } }))",
            arguments: ["root": root, "paths": batch.paths, "git": batch.git, "overflow": batch.overflow],
            in: nil, in: .page, completionHandler: nil)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame,
              message.frameInfo.securityOrigin.protocol == AppSchemeHandler.scheme,
              let body = message.body as? [String: Any], let cmd = body["cmd"] as? String
        else { return replyHandler(nil, "Refused.") }
        let args = body["args"] as? [String: Any] ?? [:]
        let root = args["root"] as? String ?? ""
        let path = args["path"] as? String ?? ""
        let fs = FileService.shared

        switch cmd {
        case "pickFolder":
            pickFolder { url in
                guard let url else { return replyHandler(NSNull(), nil) }
                let p = fs.allow(url)
                RecentFolders.note(p)
                replyHandler(["path": p, "name": url.lastPathComponent], nil)
            }
        case "hasRoot":
            var isDir: ObjCBool = false
            replyHandler(fs.isAllowed(root: root) && FileManager.default.fileExists(atPath: root, isDirectory: &isDir) && isDir.boolValue, nil)
        case "list":
            background(replyHandler) {
                let entries = try fs.list(root: root, dir: path)
                return String(decoding: try JSONEncoder().encode(entries), as: UTF8.self)
            }
        case "walk":
            let lazy = Set(args["lazyNames"] as? [String] ?? [])
            let hidden = Set(args["hidden"] as? [String] ?? [])
            let lazyAtTop = args["lazyAtTop"] as? Bool ?? true
            let max = args["max"] as? Int ?? 150_000
            background(replyHandler) { try fs.walk(root: root, dir: path, lazyNames: lazy, hidden: hidden, lazyAtTop: lazyAtTop, max: max) }
        case "stat":
            background(replyHandler) {
                let s = try fs.stat(root: root, rel: path)
                return ["size": s.size, "lastModified": s.mtime]
            }
        case "write":
            let text = args["text"] as? String ?? ""
            background(replyHandler) {
                let s = try fs.write(root: root, rel: path, text: text)
                return ["size": s.size, "lastModified": s.mtime]
            }
        case "printHTML":
            guard let window else { return replyHandler(nil, "No window.") }
            Printer.printHTML(args["html"] as? String ?? "", title: args["title"] as? String ?? "CoderImpact", window: window) { error in
                replyHandler(error == nil, error)
            }
        case "printPDF":
            guard let window, let data = Data(base64Encoded: args["data"] as? String ?? "") else { return replyHandler(nil, "No PDF data.") }
            let error = Printer.printPDF(data, title: args["title"] as? String ?? "PDF", window: window)
            replyHandler(error == nil, error)
        case "appsFor":
            guard let abs = try? fs.resolve(root: root, rel: path) else { return replyHandler(nil, "not-allowed") }
            replyHandler(OpenWith.apps(for: URL(fileURLWithPath: abs)), nil)
        case "openWith":
            guard let abs = try? fs.resolve(root: root, rel: path) else { return replyHandler(nil, "not-allowed") }
            let file = URL(fileURLWithPath: abs)
            if let app = args["app"] as? String, !app.isEmpty {
                OpenWith.open(file, app: URL(fileURLWithPath: app))
                replyHandler(true, nil)
            } else {
                OpenWith.chooseApp(for: file, window: window) { replyHandler($0, nil) }
            }
        case "create":
            let directory = (args["kind"] as? String) == "dir"
            background(replyHandler) { try fs.create(root: root, rel: path, directory: directory) }
        case "rename":
            let name = args["name"] as? String ?? ""
            background(replyHandler) { try fs.rename(root: root, rel: path, to: name) }
        case "trash":
            let paths = args["paths"] as? [String] ?? []
            background(replyHandler) { try TransferService.shared.trash(root: root, paths: paths) }
        case "clipboardWrite":
            // Files copied in the tree can be pasted in Finder too.
            let paths = (args["paths"] as? [String] ?? []).compactMap { try? fs.resolve(root: root, rel: $0) }
            replyHandler(FileClipboard.write(paths, cut: args["cut"] as? Bool ?? false), nil)
        case "clipboardText":
            FileClipboard.pasteboard.clearContents()
            FileClipboard.pasteboard.setString(args["text"] as? String ?? "", forType: .string)
            replyHandler(true, nil)
        case "clipboardState":
            replyHandler(FileClipboard.state(), nil)
        case "clipboardClear":
            // After cut files were moved; not when something else was copied since.
            if FileClipboard.pasteboard.changeCount == args["count"] as? Int { FileClipboard.pasteboard.clearContents() }
            replyHandler(true, nil)
        case "stash":
            let id = args["id"] as? String, name = args["name"] as? String ?? ""
            guard let data = Data(base64Encoded: args["data"] as? String ?? "") else { return replyHandler(nil, "No data.") }
            background(replyHandler) { try TransferService.shared.stash(id: id, name: name, data: data) }
        case "transferPlan":
            // The files come from the pasteboard or the drop itself (read here, not named by the page),
            // from an opened folder, or from bytes stashed before.
            let dir = args["dir"] as? String ?? ""
            let move = args["move"] as? Bool ?? false
            let transfer = TransferService.shared
            var sources: [String] = []
            var temporary = false
            do {
                switch args["source"] as? String {
                case "clipboard":
                    sources = FileClipboard.files(FileClipboard.pasteboard)
                    if sources.isEmpty, let png = FileClipboard.image() {
                        sources = transfer.stashedPaths([try transfer.stash(id: nil, name: "Pasted image.png", data: png)])
                        temporary = true
                    }
                case "drag":
                    sources = DropWebView.take()
                    // Tests simulate the drop in the page and put its files on their own pasteboard.
                    if sources.isEmpty, FileClipboard.isTest { sources = FileClipboard.files(FileClipboard.pasteboard) }
                case "stash":
                    sources = transfer.stashedPaths(args["ids"] as? [String] ?? [])
                    temporary = true
                default:
                    let from = args["from"] as? String ?? root
                    sources = try (args["paths"] as? [String] ?? []).map { try fs.resolve(root: from, rel: $0) }
                }
            } catch { return replyHandler(nil, "\(error)") }
            let (files, isTemporary) = (sources, temporary)
            background(replyHandler) { try transfer.plan(sources: files, root: root, dir: dir, move: move && !isTemporary, temporary: isTemporary) }
        case "transferRun":
            let id = args["id"] as? String ?? "", index = args["index"] as? Int ?? -1, replace = args["replace"] as? Bool ?? false
            background(replyHandler) { try TransferService.shared.run(id: id, index: index, replace: replace) }
        case "transferUndo":
            let id = args["id"] as? String ?? ""
            background(replyHandler) {
                try TransferService.shared.undo(id: id)
                return true
            }
        case "watch":
            // One watcher per project root and window; a new page (reload) asks again and gets the same one.
            guard fs.isAllowed(root: root) else { return replyHandler(nil, "not-allowed") }
            if watchers[root] == nil {
                watchers[root] = FileWatcher(root: root) { [weak self] batch in self?.push(root: root, batch: batch) }
            }
            replyHandler(watchers[root] != nil, nil)
        case "unwatch":
            watchers[root]?.stop()
            watchers[root] = nil
            replyHandler(true, nil)
        case "agentRun":
            // An explanation from a local coding agent, run in the project folder.
            // A GitHub repository has no folder here: the agent runs in a temporary folder.
            guard root.isEmpty || fs.isAllowed(root: root) else { return replyHandler(nil, "not-allowed") }
            let cwd = root.isEmpty ? NSTemporaryDirectory() : root
            let agent = args["agent"] as? String ?? ""
            let model = args["model"] as? String ?? ""
            let custom = args["command"] as? String ?? ""
            let prompt = args["prompt"] as? String ?? ""
            background(replyHandler) {
                do { return try AgentRunner.run(agent: agent, model: model, custom: custom, prompt: prompt, cwd: cwd) }
                catch let e as AgentRunner.Failure { throw FileService.Failure.message(e.description) }
            }
        case "gitStatus":
            background(replyHandler) { try GitService.status(root: root) }
        case "open":
            // Opens a file with its default app (a PDF in Preview).
            guard let abs = try? fs.resolve(root: root, rel: path) else { return replyHandler(nil, "not-allowed") }
            replyHandler(NSWorkspace.shared.open(URL(fileURLWithPath: abs)), nil)
        case "reveal":
            if let abs = try? fs.resolve(root: root, rel: path) {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: abs)])
            }
            replyHandler(true, nil)
        default:
            replyHandler(nil, "Unknown command \(cmd).")
        }
    }

    private func background(_ reply: @escaping @MainActor (Any?, String?) -> Void, _ work: @escaping @Sendable () throws -> Any) {
        DispatchQueue.global(qos: .userInitiated).async {
            let result: Result<Any, any Error> = Result { try work() }
            nonisolated(unsafe) let r = result
            DispatchQueue.main.async {
                switch r {
                case .success(let v): reply(v, nil)
                case .failure(let e): reply(nil, (e as? FileService.Failure)?.description ?? e.localizedDescription)
                }
            }
        }
    }

    private func pickFolder(_ done: @escaping @MainActor (URL?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Open"
        panel.message = "Choose a folder to read and edit in CoderImpact. Files stay on this Mac."
        if let window {
            panel.beginSheetModal(for: window) { r in done(r == .OK ? panel.url : nil) }
        } else {
            done(panel.runModal() == .OK ? panel.url : nil)
        }
    }
}
