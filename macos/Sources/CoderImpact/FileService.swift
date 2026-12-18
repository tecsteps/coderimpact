import Foundation
import Darwin

/// Native access to the local folders the user opened. The web app may only
/// read and write inside folders that were picked in an Open panel, dropped on
/// the Dock icon or opened from the command line; every path is checked.
final class FileService: @unchecked Sendable {
    static let shared = FileService()

    private let lock = NSLock()
    private var roots: Set<String>
    private let defaultsKey = "allowedRoots"

    private init() {
        roots = Set(UserDefaults.standard.stringArray(forKey: defaultsKey) ?? [])
    }

    enum Failure: Error, CustomStringConvertible {
        case notAllowed(String)
        case notFound(String)
        case io(String)
        /// Shown as it is (an agent's error).
        case message(String)

        var description: String {
            switch self {
            case .notAllowed(let p): return "not-allowed: \(p) is outside the folders opened in CoderImpact."
            case .notFound(let p): return "not-found: \(p) does not exist."
            case .io(let m): return "io: \(m)"
            case .message(let m): return m
            }
        }
    }

    // MARK: Roots

    /// Registers a folder the user chose; returns its canonical path.
    @discardableResult
    func allow(_ url: URL) -> String {
        let path = url.standardizedFileURL.resolvingSymlinksInPath().path
        lock.lock()
        roots.insert(path)
        UserDefaults.standard.set(Array(roots), forKey: defaultsKey)
        lock.unlock()
        return path
    }

    func isAllowed(root: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return roots.contains(root)
    }

    /// Absolute path of `rel` inside `root`, refusing anything that leaves the root.
    func resolve(root: String, rel: String) throws -> String {
        guard isAllowed(root: root) else { throw Failure.notAllowed(root) }
        if rel.isEmpty { return root }
        let parts = rel.split(separator: "/", omittingEmptySubsequences: true)
        if parts.contains(where: { $0 == ".." || $0 == "." }) { throw Failure.notAllowed(rel) }
        return root + "/" + parts.joined(separator: "/")
    }

    // MARK: Listing

    struct Entry: Encodable {
        let name: String
        let kind: String
        let size: Int64?
        let lastModified: Double?
    }

    /// Entries of one folder, following symbolic links.
    func list(root: String, dir: String) throws -> [Entry] {
        let path = try resolve(root: root, rel: dir)
        guard let d = opendir(path) else { throw Failure.notFound(dir.isEmpty ? root : dir) }
        defer { closedir(d) }
        var out: [Entry] = []
        while let ent = readdir(d) {
            let name = withUnsafePointer(to: ent.pointee.d_name) { String(cString: UnsafeRawPointer($0).assumingMemoryBound(to: CChar.self)) }
            if name == "." || name == ".." { continue }
            var st = Darwin.stat()
            guard statPath(path + "/" + name, &st) == 0 else { continue }
            if (st.st_mode & S_IFMT) == S_IFDIR {
                out.append(Entry(name: name, kind: "directory", size: nil, lastModified: nil))
            } else if (st.st_mode & S_IFMT) == S_IFREG {
                out.append(Entry(name: name, kind: "file", size: Int64(st.st_size), lastModified: millis(st.st_mtimespec)))
            }
        }
        return out
    }

    /// Recursive listing of `dir` as compact JSON, much faster than listing
    /// folder by folder from JavaScript: `{"items":[[path,isDir,size,mtime],…],"lazy":[…],"truncated":bool}`.
    /// Folders named in `lazyNames` (at any depth when `lazyAtTop`) are listed but not entered.
    func walk(root: String, dir: String, lazyNames: Set<String>, hidden: Set<String>, lazyAtTop: Bool, max: Int) throws -> String {
        let base = try resolve(root: root, rel: dir)
        var st = Darwin.stat()
        guard statPath(base, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR else { throw Failure.notFound(dir.isEmpty ? root : dir) }

        var json = String()
        json.reserveCapacity(1 << 20)
        json += "{\"items\":["
        var lazy: [String] = []
        var count = 0
        var truncated = false
        let baseLen = base.utf8.count + 1

        let cPath = strdup(base)
        defer { free(cPath) }
        var argv: [UnsafeMutablePointer<CChar>?] = [cPath, nil]
        guard let fts = fts_open(&argv, FTS_PHYSICAL | FTS_NOCHDIR, nil) else { throw Failure.io("Cannot list \(base)") }
        defer { fts_close(fts) }

        while let node = fts_read(fts) {
            let info = Int32(node.pointee.fts_info)
            if node.pointee.fts_level == 0 { continue }
            if info == FTS_DP { continue } // folder again, after its contents
            let name = withUnsafePointer(to: &node.pointee.fts_name) { String(cString: UnsafeRawPointer($0).assumingMemoryBound(to: CChar.self)) }
            if hidden.contains(name) {
                if info == FTS_D { fts_set(fts, node, FTS_SKIP) }
                continue
            }
            let full = String(cString: node.pointee.fts_path)
            let rel = String(full.utf8.dropFirst(baseLen)) ?? name
            if count >= max {
                truncated = true
                break
            }
            switch info {
            case FTS_D:
                append(&json, &count, rel, isDir: true, size: 0, mtime: 0)
                if lazyAtTop && lazyNames.contains(name) {
                    lazy.append(rel)
                    fts_set(fts, node, FTS_SKIP)
                }
            case FTS_F:
                let s = node.pointee.fts_statp.pointee
                append(&json, &count, rel, isDir: false, size: Int64(s.st_size), mtime: millis(s.st_mtimespec))
            case FTS_SL, FTS_SLNONE:
                // Symbolic links: files by their target; linked folders are listed when opened.
                var target = Darwin.stat()
                guard statPath(full, &target) == 0 else { continue }
                if (target.st_mode & S_IFMT) == S_IFDIR {
                    append(&json, &count, rel, isDir: true, size: 0, mtime: 0)
                    lazy.append(rel)
                } else if (target.st_mode & S_IFMT) == S_IFREG {
                    append(&json, &count, rel, isDir: false, size: Int64(target.st_size), mtime: millis(target.st_mtimespec))
                }
            default:
                continue
            }
        }
        json += "],\"lazy\":["
        json += lazy.map(jsonString).joined(separator: ",")
        json += "],\"truncated\":\(truncated)}"
        return json
    }

    private func append(_ json: inout String, _ count: inout Int, _ rel: String, isDir: Bool, size: Int64, mtime: Double) {
        if count > 0 { json += "," }
        json += "[" + jsonString(rel) + (isDir ? ",1,0,0]" : ",0,\(size),\(Int64(mtime))]")
        count += 1
    }

    // MARK: Files

    func stat(root: String, rel: String) throws -> (size: Int64, mtime: Double) {
        let path = try resolve(root: root, rel: rel)
        var st = Darwin.stat()
        guard statPath(path, &st) == 0 else { throw Failure.notFound(rel) }
        return (Int64(st.st_size), millis(st.st_mtimespec))
    }

    func read(root: String, rel: String) throws -> (data: Data, mtime: Double) {
        let path = try resolve(root: root, rel: rel)
        guard let data = FileManager.default.contents(atPath: path) else { throw Failure.notFound(rel) }
        return (data, try stat(root: root, rel: rel).mtime)
    }

    /// Saves a file atomically, keeping its permissions (an executable script stays executable).
    func write(root: String, rel: String, text: String) throws -> (size: Int64, mtime: Double) {
        let path = try resolve(root: root, rel: rel)
        let url = URL(fileURLWithPath: path)
        let attrs = try? FileManager.default.attributesOfItem(atPath: path)
        do {
            try Data(text.utf8).write(to: url, options: .atomic)
        } catch {
            throw Failure.io("Could not save \(rel): \(error.localizedDescription)")
        }
        if let perms = attrs?[.posixPermissions] {
            try? FileManager.default.setAttributes([.posixPermissions: perms], ofItemAtPath: path)
        }
        return try stat(root: root, rel: rel)
    }

    // MARK: File operations (the tree's rename, move, copy, paste and delete)

    /// New File / New Folder: `rel` may name folders on the way (`foo/bla.txt`), which are created too.
    func create(root: String, rel: String, directory: Bool) throws -> String {
        let path = try resolve(root: root, rel: rel)
        try ensureAbsent(path, rel)
        let fm = FileManager.default
        do {
            if directory {
                try fm.createDirectory(atPath: path, withIntermediateDirectories: true)
            } else {
                try fm.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
                guard fm.createFile(atPath: path, contents: Data()) else { throw Failure.io("Could not create \(rel).") }
            }
        } catch let e as Failure {
            throw e
        } catch {
            throw Failure.io("Could not create \(rel): \(error.localizedDescription)")
        }
        return rel
    }

    private func ensureAbsent(_ path: String, _ shown: String) throws {
        if FileManager.default.fileExists(atPath: path) { throw Failure.io("\(shown) already exists.") }
    }

    private func validName(_ name: String) throws {
        if name.isEmpty || name == "." || name == ".." || name.contains("/") || name.contains("\0") { throw Failure.io("“\(name)” is not a valid name.") }
    }

    /// Renames a file or folder in place; returns its new relative path.
    func rename(root: String, rel: String, to name: String) throws -> String {
        try validName(name)
        let src = try resolve(root: root, rel: rel)
        let parent = (rel as NSString).deletingLastPathComponent
        let newRel = parent.isEmpty ? name : parent + "/" + name
        let dst = try resolve(root: root, rel: newRel)
        // A change of case only (readme.md -> README.md) is allowed on case-insensitive disks.
        if src.lowercased() != dst.lowercased() { try ensureAbsent(dst, name) }
        do { try FileManager.default.moveItem(atPath: src, toPath: dst) } catch { throw Failure.io(error.localizedDescription) }
        return newRel
    }

    private func millis(_ t: timespec) -> Double {
        (Double(t.tv_sec) * 1000 + Double(t.tv_nsec) / 1_000_000).rounded(.down)
    }
}

/// stat(2) for a path, following symbolic links.
private func statPath(_ path: String, _ st: inout Darwin.stat) -> Int32 {
    stat(path, &st)
}

/// A JSON string literal for `s`.
func jsonString(_ s: String) -> String {
    var out = "\""
    out.reserveCapacity(s.utf8.count + 2)
    for u in s.unicodeScalars {
        switch u {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default:
            if u.value < 0x20 { out += String(format: "\\u%04x", u.value) } else { out.unicodeScalars.append(u) }
        }
    }
    return out + "\""
}
