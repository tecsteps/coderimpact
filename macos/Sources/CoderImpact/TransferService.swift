import AppKit
import Darwin

/// Copies and moves files into an opened folder: from the tree, the system
/// pasteboard (Finder), a drop, or bytes the page received. The page asks for a
/// plan first (what is there, what clashes), then runs it item by item, so it
/// can ask about clashes, show progress and stop. Every plan can be undone.
/// Absolute paths from outside the opened folders never come from the page.
final class TransferService: @unchecked Sendable {
    static let shared = TransferService()

    private enum Step {
        case copied(String)
        case moved(from: String, to: String)
        /// Moved to the Trash (deleted, or replaced by a transfer).
        case trashed(from: String, to: String)
    }

    private final class Plan {
        let sources: [String]
        let root: String
        let dir: String
        let dirPath: String
        let move: Bool
        /// Temporary files made from bytes: removed once they are copied.
        let temporary: Bool
        var steps: [Step] = []
        init(sources: [String], root: String, dir: String, dirPath: String, move: Bool, temporary: Bool) {
            (self.sources, self.root, self.dir, self.dirPath, self.move, self.temporary) = (sources, root, dir, dirPath, move, temporary)
        }
    }

    private let lock = NSLock()
    private var plans: [String: Plan] = [:]
    private var order: [String] = []
    private var stashed: [String: String] = [:]
    private let fm = FileManager.default
    private typealias Failure = FileService.Failure

    private func keep(_ plan: Plan) -> String {
        let id = UUID().uuidString
        lock.lock()
        defer { lock.unlock() }
        plans[id] = plan
        order.append(id)
        if order.count > 100 { plans[order.removeFirst()] = nil }
        return id
    }

    private func plan(_ id: String) throws -> Plan {
        lock.lock()
        defer { lock.unlock() }
        guard let p = plans[id] else { throw Failure.message("This can no longer be done.") }
        return p
    }

    // MARK: Plan and run

    func plan(sources: [String], root: String, dir: String, move: Bool, temporary: Bool = false) throws -> [String: Any] {
        let dirPath = try FileService.shared.resolve(root: root, rel: dir)
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: dirPath, isDirectory: &isDir), isDir.boolValue else { throw Failure.message("The folder “\(dir)” no longer exists.") }
        var names = Set<String>()
        let items: [[String: Any]] = sources.map { src in
            let name = (src as NSString).lastPathComponent
            var item: [String: Any] = ["name": name, "isDir": isFolder(src)]
            if src.hasPrefix(root + "/") { item["from"] = String(src.dropFirst(root.count + 1)) }
            let here = same((src as NSString).deletingLastPathComponent, dirPath)
            item["sameFolder"] = here
            if !exists(src) { item["problem"] = "“\(name)” no longer exists." }
            else if isInside(dirPath, src) { item["problem"] = "The folder “\(name)” cannot be put into itself." }
            else if !here && exists(dirPath + "/" + name) {
                item["conflict"] = true
                // Replacing a folder that holds the source would delete the source.
                item["canReplace"] = !isInside(src, dirPath + "/" + name)
            }
            // A second item of the same name never replaces the first one: it gets a free name.
            if !names.insert(name.lowercased()).inserted { item["conflict"] = false }
            return item
        }
        return ["id": keep(Plan(sources: sources, root: root, dir: dir, dirPath: dirPath, move: move, temporary: temporary)), "items": items]
    }

    /// Transfers one item; `replace` puts an item of the same name in the Trash first. Returns the new relative path.
    func run(id: String, index: Int, replace: Bool) throws -> String {
        let p = try plan(id)
        guard p.sources.indices.contains(index) else { throw Failure.message("Unknown item.") }
        let src = p.sources[index]
        var name = (src as NSString).lastPathComponent
        guard exists(src) else { throw Failure.message("“\(name)” no longer exists.") }
        if isInside(p.dirPath, src) { throw Failure.message("The folder “\(name)” cannot be put into itself.") }
        let wanted = p.dirPath + "/" + name
        let here = same((src as NSString).deletingLastPathComponent, p.dirPath)
        if here && p.move { return p.dir.isEmpty ? name : p.dir + "/" + name }
        var replaced: Step?
        if exists(wanted) {
            if replace && !here && !isInside(src, wanted) { replaced = try toTrash(wanted) } else { name = freeName(name, in: p.dirPath) }
        }
        let dst = p.dirPath + "/" + name
        do {
            if p.move { try fm.moveItem(atPath: src, toPath: dst) } else { try fm.copyItem(atPath: src, toPath: dst) }
        } catch {
            // A half-made copy goes; what was replaced comes back.
            if !p.move, exists(dst) { try? fm.removeItem(atPath: dst) }
            if let replaced { try? undo(replaced) }
            throw Failure.message("“\(name)”: \(error.localizedDescription)")
        }
        if p.temporary { try? fm.removeItem(atPath: (src as NSString).deletingLastPathComponent) }
        if let replaced { p.steps.append(replaced) }
        p.steps.append(p.move ? .moved(from: src, to: dst) : .copied(dst))
        return p.dir.isEmpty ? name : p.dir + "/" + name
    }

    // MARK: Delete and undo

    /// Moves files to the Trash; returns a plan id to undo it with, and what went wrong.
    func trash(root: String, paths: [String]) throws -> [String: Any] {
        let p = Plan(sources: [], root: root, dir: "", dirPath: root, move: false, temporary: false)
        var removed: [String] = []
        var problems: [String] = []
        for rel in paths {
            do {
                if rel.isEmpty { throw Failure.message("The opened folder itself cannot be deleted here.") }
                p.steps.append(try toTrash(try FileService.shared.resolve(root: root, rel: rel)))
                removed.append(rel)
            } catch { problems.append((error as? Failure)?.description ?? error.localizedDescription) }
        }
        return ["id": keep(p), "removed": removed, "problems": problems]
    }

    /// Takes a plan back, last step first. Copies go to the Trash: they may have been edited since.
    func undo(id: String) throws {
        let p = try plan(id)
        while let step = p.steps.last {
            try undo(step)
            p.steps.removeLast()
        }
    }

    private func undo(_ step: Step) throws {
        switch step {
        case .copied(let path):
            if exists(path) { _ = try toTrash(path) }
        case .moved(let from, let to), .trashed(let from, let to):
            let name = (from as NSString).lastPathComponent
            guard exists(to) else { throw Failure.message("“\(name)” is no longer where it was put, so it cannot be brought back.") }
            if exists(from) { throw Failure.message("“\(name)” exists again at its old place, so it cannot be brought back.") }
            do { try fm.moveItem(atPath: to, toPath: from) } catch { throw Failure.message(error.localizedDescription) }
        }
    }

    private func toTrash(_ path: String) throws -> Step {
        var out: NSURL?
        do { try fm.trashItem(at: URL(fileURLWithPath: path), resultingItemURL: &out) } catch { throw Failure.message(error.localizedDescription) }
        return .trashed(from: path, to: (out as URL?)?.path ?? "")
    }

    // MARK: Bytes from the page (a picture dragged from a browser, an attachment)

    /// Adds bytes to a temporary file, created on the first call; returns its id.
    func stash(id: String?, name: String, data: Data) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        if let id, let path = stashed[id] {
            let h = try FileHandle(forWritingTo: URL(fileURLWithPath: path))
            defer { try? h.close() }
            try h.seekToEnd()
            try h.write(contentsOf: data)
            return id
        }
        let dir = fm.temporaryDirectory.appendingPathComponent("CoderImpact-" + UUID().uuidString)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        var safe = name.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: "\0", with: "")
        if safe.isEmpty || safe == "." || safe == ".." { safe = "Untitled" }
        let file = dir.appendingPathComponent(safe)
        try data.write(to: file)
        let new = UUID().uuidString
        stashed[new] = file.path
        return new
    }

    func stashedPaths(_ ids: [String]) -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return ids.compactMap { stashed.removeValue(forKey: $0) }
    }

    // MARK: Paths

    /// Also true for a symbolic link whose target is gone.
    private func exists(_ path: String) -> Bool {
        var st = stat()
        return lstat(path, &st) == 0
    }

    private func isFolder(_ path: String) -> Bool {
        var st = stat()
        return lstat(path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFDIR
    }

    private func same(_ a: String, _ b: String) -> Bool {
        var x = stat(), y = stat()
        return stat(a, &x) == 0 && stat(b, &y) == 0 && x.st_dev == y.st_dev && x.st_ino == y.st_ino
    }

    /// Whether `path` is the folder `folder` or lies in it (by identity on disk, so links and letter case don't matter).
    private func isInside(_ path: String, _ folder: String) -> Bool {
        guard isFolder(folder) else { return false }
        var p = URL(fileURLWithPath: path).resolvingSymlinksInPath().path
        while true {
            if same(p, folder) { return true }
            if p == "/" || p.isEmpty { return false }
            p = (p as NSString).deletingLastPathComponent
        }
    }

    /// A free name in a folder: "name copy", "name copy 2" (like Finder).
    private func freeName(_ name: String, in dirPath: String) -> String {
        let ext = (name as NSString).pathExtension
        let whole = ext.isEmpty || isFolder(dirPath + "/" + name) || (name.hasPrefix(".") && !name.dropFirst().contains("."))
        let base = whole ? name : (name as NSString).deletingPathExtension
        var n = 1
        while true {
            let candidate = base + (n == 1 ? " copy" : " copy \(n)") + (whole ? "" : "." + ext)
            if !exists(dirPath + "/" + candidate) { return candidate }
            n += 1
        }
    }
}

/// Files on the system pasteboard, shared with Finder and the app's other windows.
@MainActor
enum FileClipboard {
    /// Marks files that were cut in a tree: pasting them moves them, in any window.
    static let cut = NSPasteboard.PasteboardType("com.coderimpact.cut")

    /// Tests (CODERIMPACT_PASTEBOARD=name) use a pasteboard of their own, not the user's.
    static let pasteboard = ProcessInfo.processInfo.environment["CODERIMPACT_PASTEBOARD"].map { NSPasteboard(name: .init($0)) } ?? .general

    static let isTest = ProcessInfo.processInfo.environment["CODERIMPACT_PASTEBOARD"] != nil

    static func write(_ paths: [String], cut isCut: Bool) -> Int {
        let pb = pasteboard
        pb.clearContents()
        pb.writeObjects(paths.enumerated().map { i, path in
            let item = NSPasteboardItem()
            item.setString(URL(fileURLWithPath: path).absoluteString, forType: .fileURL)
            // Pasted into text (the editor, a terminal), files are their paths.
            item.setString(path, forType: .string)
            if isCut, i == 0 { item.setString("1", forType: cut) }
            return item
        })
        return pb.changeCount
    }

    /// What the pasteboard holds, from its types only (reading contents can make macOS ask).
    static func state() -> [String: Any] {
        let pb = pasteboard
        let types = pb.types ?? []
        let files = types.contains(.fileURL)
        return [
            "count": pb.changeCount,
            "files": files ? max(1, pb.pasteboardItems?.filter { $0.types.contains(.fileURL) }.count ?? 1) : 0,
            "cut": types.contains(cut),
            "image": !files && (types.contains(.png) || types.contains(.tiff)),
        ]
    }

    static func files(_ pb: NSPasteboard) -> [String] {
        let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
        return urls.map { ($0 as NSURL).filePathURL?.path ?? $0.path }
    }

    /// A copied picture (a screenshot) as PNG.
    static func image() -> Data? {
        let pb = pasteboard
        if let png = pb.data(forType: .png) { return png }
        return pb.data(forType: .tiff).flatMap { NSBitmapImageRep(data: $0)?.representation(using: .png, properties: [:]) }
    }
}
