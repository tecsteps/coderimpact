import AppKit
import WebKit

/// Smoke tests and screenshots without a person at the keyboard:
///
///   CoderImpact --automation check.js [--route /path] [--snapshot out.png] [folder]
///
/// Waits for the first page load, runs check.js as the body of an async
/// function in the page (it may `await`), prints its JSON result to stdout,
/// optionally saves a screenshot of the window, then quits. Exit code 1 when
/// the script throws.
@MainActor
final class Automation {
    let script: String
    let route: String?
    let snapshot: String?
    private var consumed: Set<String> = []

    private init(script: String, route: String?, snapshot: String?, consumed: Set<String>) {
        self.script = script
        self.route = route
        self.snapshot = snapshot
        self.consumed = consumed
    }

    static func fromArguments() -> Automation? {
        let args = CommandLine.arguments
        func value(_ flag: String) -> String? {
            guard let i = args.firstIndex(of: flag), i + 1 < args.count else { return nil }
            return args[i + 1]
        }
        guard let file = value("--automation"), let script = try? String(contentsOfFile: file, encoding: .utf8) else { return nil }
        let route = value("--route"), snapshot = value("--snapshot")
        return Automation(script: script, route: route, snapshot: snapshot, consumed: Set([file, route, snapshot].compactMap { $0 }))
    }

    func consumes(_ arg: String) -> Bool { consumed.contains(arg) }

    func attach(to window: BrowserWindow) {
        window.onFirstLoad = { [weak self] w in self?.run(in: w) }
    }

    private func run(in window: BrowserWindow) {
        window.webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
            MainActor.assumeIsolated {
                var code: Int32 = 0
                switch result {
                case .success(let value):
                    if JSONSerialization.isValidJSONObject(value), let data = try? JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys]) {
                        print(String(decoding: data, as: UTF8.self))
                    } else {
                        print(String(describing: value))
                    }
                case .failure(let error):
                    let info = (error as NSError).userInfo
                    FileHandle.standardError.write(Data("automation failed: \(info["WKJavaScriptExceptionMessage"] ?? error.localizedDescription)\n".utf8))
                    code = 1
                }
                self.finish(window: window, code: code)
            }
        }
    }

    private func finish(window: BrowserWindow, code: Int32) {
        guard let snapshot else { exit(code) }
        window.webView.takeSnapshot(with: nil) { image, _ in
            MainActor.assumeIsolated {
                if let image, let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) {
                    try? png.write(to: URL(fileURLWithPath: snapshot))
                }
                exit(code)
            }
        }
    }
}
