import Foundation
import WebKit
import UniformTypeIdentifiers

/// Serves the app at coderimpact://app/ from the bundled build, local files at
/// /__fs/read, and forwards /api/ to GitHub (Git) and coderimpact.com (explanations).
/// A native origin needs no CORS workarounds: the Git protocol goes straight to github.com.
@MainActor
final class AppSchemeHandler: NSObject, WKURLSchemeHandler {
    static let scheme = "coderimpact"
    static let origin = "coderimpact://app"

    private let webRoot: URL
    private let site = URL(string: "https://coderimpact.com")!
    private var running = Set<ObjectIdentifier>()
    private let cache = NSCache<NSString, NSData>()
    private lazy var proxy = Proxy(owner: self)

    init(webRoot: URL) {
        self.webRoot = webRoot.standardizedFileURL
        cache.totalCostLimit = 96 << 20
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        running.insert(ObjectIdentifier(task))
        guard let url = task.request.url else { return fail(task, 400, "Bad request") }
        let path = url.path
        if path.hasPrefix("/api/") {
            proxy.start(task, path: path, query: url.query)
        } else if path == "/__fs/read" {
            serveLocal(task, url: url)
        } else {
            serveStatic(task, path: path)
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        running.remove(ObjectIdentifier(task))
        proxy.cancel(task)
    }

    // MARK: Replies (only to tasks WebKit has not stopped)

    func isRunning(_ task: any WKURLSchemeTask) -> Bool { running.contains(ObjectIdentifier(task)) }

    func respond(_ task: any WKURLSchemeTask, status: Int, headers: [String: String]) {
        guard isRunning(task), let url = task.request.url else { return }
        let res = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        task.didReceive(res)
    }

    func send(_ task: any WKURLSchemeTask, _ data: Data) {
        guard isRunning(task), !data.isEmpty else { return }
        task.didReceive(data)
    }

    func finish(_ task: any WKURLSchemeTask) {
        guard isRunning(task) else { return }
        running.remove(ObjectIdentifier(task))
        task.didFinish()
    }

    func reply(_ task: any WKURLSchemeTask, status: Int = 200, type: String, data: Data, extra: [String: String] = [:]) {
        var headers = ["Content-Type": type, "Content-Length": String(data.count), "Cache-Control": "no-cache"]
        headers.merge(extra) { _, new in new }
        respond(task, status: status, headers: headers)
        send(task, data)
        finish(task)
    }

    func fail(_ task: any WKURLSchemeTask, error: any Error) {
        guard isRunning(task) else { return }
        running.remove(ObjectIdentifier(task))
        task.didFailWithError(error)
    }

    func fail(_ task: any WKURLSchemeTask, _ status: Int, _ message: String) {
        let body = "{\"error\":{\"message\":\(jsonString(message))}}"
        reply(task, status: status, type: "application/json", data: Data(body.utf8))
    }

    // MARK: The app

    private func serveStatic(_ task: any WKURLSchemeTask, path: String) {
        let rel = path.split(separator: "/").filter { $0 != ".." && $0 != "." }.joined(separator: "/")
        var candidates: [String] = []
        if !rel.isEmpty {
            candidates.append(rel)
            candidates.append(rel + "/index.html")
            candidates.append(rel + ".html") // /imprint -> imprint.html
        }
        for c in candidates {
            let url = webRoot.appendingPathComponent(c)
            var isDir: ObjCBool = false
            if FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue, let data = load(url) {
                return reply(task, type: mimeType(url.pathExtension), data: data, extra: c.hasPrefix("assets/") ? ["Cache-Control": "max-age=31536000, immutable"] : [:])
            }
        }
        // Static files that do not exist are 404; every other path is a route of the single-page app.
        let segments = rel.split(separator: "/")
        if ["assets", "grammars", "illustrations"].contains(segments.first.map(String.init) ?? "") || (segments.count == 1 && rel.contains(".")) {
            return fail(task, 404, "Not found")
        }
        guard let index = load(webRoot.appendingPathComponent("index.html")) else { return fail(task, 500, "The app is missing from the bundle.") }
        reply(task, type: "text/html; charset=utf-8", data: index)
    }

    private func load(_ url: URL) -> Data? {
        let key = url.path as NSString
        if let hit = cache.object(forKey: key) { return hit as Data }
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return nil }
        cache.setObject(data as NSData, forKey: key, cost: data.count)
        return data
    }

    private func mimeType(_ ext: String) -> String {
        switch ext.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json", "webmanifest": return "application/json"
        case "wasm": return "application/wasm"
        case "svg": return "image/svg+xml"
        case "woff2": return "font/woff2"
        case "woff": return "font/woff"
        case "pdf": return "application/pdf"
        default: return UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
        }
    }

    // MARK: Local files

    /// /__fs/read?root=<absolute folder>&path=<relative path>: bytes plus size and modification time headers.
    private func serveLocal(_ task: any WKURLSchemeTask, url: URL) {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let root = items.first { $0.name == "root" }?.value ?? ""
        let rel = items.first { $0.name == "path" }?.value ?? ""
        let ext = (rel as NSString).pathExtension
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { try FileService.shared.read(root: root, rel: rel) }
            DispatchQueue.main.async {
                switch result {
                case .success(let file):
                    let type = ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp", "avif", "pdf"].contains(ext.lowercased()) ? self.mimeType(ext) : "application/octet-stream"
                    self.reply(task, type: type, data: file.data, extra: ["X-Size": String(file.data.count), "X-Last-Modified": String(Int64(file.mtime))])
                case .failure(let e as FileService.Failure):
                    if case .notAllowed = e { self.fail(task, 403, e.description) } else { self.fail(task, 404, e.description) }
                case .failure(let e):
                    self.fail(task, 500, e.localizedDescription)
                }
            }
        }
    }

    // MARK: Network

    /// The upstream URL for an /api/ request, or nil when it is not allowed.
    func upstream(path: String, query: String?, method: String) -> URL? {
        if path.hasPrefix("/api/git/") {
            // /api/git/<owner>/<repo>/(info/refs|git-upload-pack), read-only, like relay/gitRelay.mjs.
            let parts = path.dropFirst("/api/git/".count).split(separator: "/").map(String.init)
            guard parts.count >= 3 else { return nil }
            let name = #"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$"#
            let owner = parts[0], repo = parts[1].replacingOccurrences(of: ".git", with: "")
            guard owner.range(of: name, options: .regularExpression) != nil, repo.range(of: name, options: .regularExpression) != nil else { return nil }
            let op = parts[2...].joined(separator: "/")
            if op == "info/refs", method == "GET", query == "service=git-upload-pack" {
                return URL(string: "https://github.com/\(owner)/\(repo).git/info/refs?service=git-upload-pack")
            }
            if op == "git-upload-pack", method == "POST" { return URL(string: "https://github.com/\(owner)/\(repo).git/git-upload-pack") }
            return nil
        }
        var c = URLComponents(url: site, resolvingAgainstBaseURL: false)!
        c.path = path
        c.query = query
        return c.url
    }
}

/// Streams /api/ requests to their upstream and the answers back to WebKit.
@MainActor
private final class Proxy: NSObject, URLSessionDataDelegate {
    unowned let owner: AppSchemeHandler
    private var byTask: [Int: any WKURLSchemeTask] = [:]
    private var byScheme: [ObjectIdentifier: URLSessionDataTask] = [:]
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 60
        config.httpAdditionalHeaders = ["User-Agent": "CoderImpact-Mac"]
        return URLSession(configuration: config, delegate: self, delegateQueue: .main)
    }()

    init(owner: AppSchemeHandler) { self.owner = owner }

    func start(_ task: any WKURLSchemeTask, path: String, query: String?) {
        let method = task.request.httpMethod ?? "GET"
        guard let target = owner.upstream(path: path, query: query, method: method) else {
            return owner.fail(task, 405, "Only reading repositories is supported.")
        }
        var req = URLRequest(url: target)
        req.httpMethod = method
        req.httpBody = body(of: task.request)
        let incoming = task.request.allHTTPHeaderFields ?? [:]
        for (k, v) in incoming where ["content-type", "accept", "authorization"].contains(k.lowercased()) { req.setValue(v, forHTTPHeaderField: k) }
        if path.hasPrefix("/api/git/") {
            req.setValue("git/2.47.0 (coderimpact-mac)", forHTTPHeaderField: "User-Agent")
            req.setValue("version=2", forHTTPHeaderField: "Git-Protocol")
        } else {
            // The explanation backend serves only CoderImpact's own pages.
            req.setValue("https://coderimpact.com", forHTTPHeaderField: "Origin")
            req.setValue("https://coderimpact.com/", forHTTPHeaderField: "Referer")
        }
        let dataTask = session.dataTask(with: req)
        byTask[dataTask.taskIdentifier] = task
        byScheme[ObjectIdentifier(task)] = dataTask
        dataTask.resume()
    }

    func cancel(_ task: any WKURLSchemeTask) {
        guard let t = byScheme.removeValue(forKey: ObjectIdentifier(task)) else { return }
        byTask.removeValue(forKey: t.taskIdentifier)
        t.cancel()
    }

    private func body(of request: URLRequest) -> Data? {
        if let b = request.httpBody { return b }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buf = [UInt8](repeating: 0, count: 64 * 1024)
        while stream.hasBytesAvailable {
            let n = stream.read(&buf, maxLength: buf.count)
            if n <= 0 { break }
            data.append(buf, count: n)
        }
        return data
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil) // never follow redirects (a moved repository answers 404 below)
    }

    nonisolated func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        let id = dataTask.taskIdentifier
        let http = response as? HTTPURLResponse
        let status = http?.statusCode ?? 502
        let type = http?.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream"
        MainActor.assumeIsolated {
            guard let task = byTask[id] else { return completionHandler(.cancel) }
            if (300..<400).contains(status) {
                owner.fail(task, 404, "Repository not found.")
                return completionHandler(.cancel)
            }
            owner.respond(task, status: status, headers: ["Content-Type": type, "Cache-Control": "no-store"])
            completionHandler(.allow)
        }
    }

    nonisolated func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let id = dataTask.taskIdentifier
        MainActor.assumeIsolated {
            if let task = byTask[id] { owner.send(task, data) }
        }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let id = task.taskIdentifier
        MainActor.assumeIsolated {
            guard let scheme = byTask.removeValue(forKey: id) else { return }
            byScheme.removeValue(forKey: ObjectIdentifier(scheme))
            if let error, (error as NSError).code != NSURLErrorCancelled {
                owner.fail(scheme, error: error)
            } else {
                owner.finish(scheme)
            }
        }
    }
}
