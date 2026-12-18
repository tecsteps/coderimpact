import Foundation

/// `git status` for an opened folder, for the file tree's colors: changed,
/// new and ignored files. Paths are relative to the opened folder, which may
/// lie inside a larger repository.
enum GitService {
    /// `{"repo":true,"entries":[[path,code],…]}` where code is M (modified), A (added),
    /// N (untracked), U (conflict), I (ignored; folders end with "/"); `{"repo":false}` outside Git.
    static func status(root: String) throws -> String {
        guard FileService.shared.isAllowed(root: root) else { throw FileService.Failure.notAllowed(root) }
        guard let prefix = try run(["rev-parse", "--show-prefix"], in: root).map({ String(decoding: $0, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) }) else {
            return "{\"repo\":false}"
        }
        guard let out = try run(["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all", "--", "."], in: root) else {
            return "{\"repo\":false}"
        }
        let fields = out.split(separator: 0, omittingEmptySubsequences: true).map { String(decoding: $0, as: UTF8.self) }
        var entries: [String] = []
        var i = 0
        while i < fields.count {
            let f = fields[i]
            i += 1
            guard f.count > 3 else { continue }
            let xy = Array(f.prefix(2))
            var path = String(f.dropFirst(3))
            if xy[0] == "R" || xy[0] == "C" { i += 1 } // the old name follows
            guard path.hasPrefix(prefix) else { continue }
            path = String(path.dropFirst(prefix.count))
            if path.isEmpty { continue }
            let code: String
            switch (xy[0], xy[1]) {
            case ("!", "!"): code = "I"
            case ("?", "?"): code = "N"
            case ("U", _), (_, "U"), ("A", "A"), ("D", "D"): code = "U"
            case ("A", _), ("R", _), ("C", _): code = "A"
            case ("D", _), (_, "D"): continue // gone from disk or staged for deletion
            default: code = "M"
            }
            entries.append("[" + jsonString(path) + ",\"" + code + "\"]")
        }
        return "{\"repo\":true,\"entries\":[" + entries.joined(separator: ",") + "]}"
    }

    /// Runs git; nil when the folder is not in a Git repository (or git is missing).
    private static func run(_ args: [String], in dir: String) throws -> Data? {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        p.arguments = ["-C", dir, "-c", "core.quotepath=off"] + args
        var env = ProcessInfo.processInfo.environment
        env["GIT_OPTIONAL_LOCKS"] = "0" // never take the index lock: other tools may be writing
        p.environment = env
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return nil }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        return p.terminationStatus == 0 ? data : nil
    }
}
