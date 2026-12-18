import Foundation
import CoreServices

/// Watches a project folder with FSEvents (file-level events) and reports the
/// changed paths, relative to the root, in batches. Changes made by another
/// app or a coding agent reach the page within a few tens of milliseconds.
final class FileWatcher {
    struct Batch {
        var paths: [String]
        /// Git's own files changed (commit, stage, checkout): the status colors need a refresh.
        var git: Bool
        /// Too many changes to list (a build, a checkout): refresh what is shown.
        var overflow: Bool
    }

    private var stream: FSEventStreamRef?
    private let root: String
    /// The root as FSEvents reports it (symlinks resolved, e.g. /tmp is /private/tmp).
    private let realRoot: String
    private let onBatch: (Batch) -> Void
    private var pending = Set<String>()
    private var git = false
    private var scheduled = false
    private static let maxPaths = 400

    init?(root: String, onBatch: @escaping (Batch) -> Void) {
        self.root = root
        self.realRoot = realpath(root, nil).map { p in defer { free(p) }; return String(cString: p) } ?? root
        self.onBatch = onBatch
        var ctx = FSEventStreamContext(version: 0, info: nil, retain: nil, release: nil, copyDescription: nil)
        ctx.info = Unmanaged.passUnretained(self).toOpaque()
        let callback: FSEventStreamCallback = { _, info, count, paths, _, _ in
            guard let info else { return }
            let me = Unmanaged<FileWatcher>.fromOpaque(info).takeUnretainedValue()
            let list = Unmanaged<CFArray>.fromOpaque(paths).takeUnretainedValue() as? [String] ?? []
            me.received(Array(list.prefix(count)))
        }
        let flags = UInt32(kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagNoDefer | kFSEventStreamCreateFlagUseCFTypes)
        guard let s = FSEventStreamCreate(nil, callback, &ctx, [realRoot] as CFArray, FSEventStreamEventId(kFSEventStreamEventIdSinceNow), 0.03, flags) else { return nil }
        stream = s
        FSEventStreamSetDispatchQueue(s, DispatchQueue.main)
        FSEventStreamStart(s)
    }

    deinit { stop() }

    func stop() {
        guard let s = stream else { return }
        FSEventStreamStop(s)
        FSEventStreamInvalidate(s)
        FSEventStreamRelease(s)
        stream = nil
    }

    private func received(_ absolute: [String]) {
        let prefixes = [root, realRoot].map { $0.hasSuffix("/") ? $0 : $0 + "/" }
        for p in absolute {
            guard let prefix = prefixes.first(where: { p.hasPrefix($0) }) else { continue }
            let rel = String(p.dropFirst(prefix.count))
            if rel == ".git" || rel.hasPrefix(".git/") {
                // Index, HEAD and refs change on stage, commit and checkout; objects and logs do not matter.
                if rel.hasSuffix("/index") || rel.hasSuffix("/HEAD") || rel.contains("/refs/") { git = true }
                continue
            }
            if pending.count <= Self.maxPaths { pending.insert(rel) }
        }
        guard !scheduled, !pending.isEmpty || git else { return }
        scheduled = true
        // A short window gathers the events of one save (write, rename, attributes) into one batch.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.02) { [weak self] in self?.flush() }
    }

    private func flush() {
        scheduled = false
        let overflow = pending.count > Self.maxPaths
        let batch = Batch(paths: overflow ? [] : Array(pending), git: git, overflow: overflow)
        pending.removeAll()
        git = false
        onBatch(batch)
    }
}
