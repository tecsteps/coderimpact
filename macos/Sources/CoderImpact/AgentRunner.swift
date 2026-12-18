import Foundation

/// Runs a local coding agent's CLI for an explanation: the prompt goes in on
/// stdin, the answer comes back on stdout. The agent runs in the project folder
/// with read-only tools, so it can look at related files but changes nothing.
enum AgentRunner {
    enum Failure: Error, CustomStringConvertible {
        case unknownAgent(String)
        case failed(String)
        case timedOut
        var description: String {
            switch self {
            case .unknownAgent(let a): return "Unknown agent \(a)."
            case .failed(let m): return m
            case .timedOut: return "The agent did not answer in time."
            }
        }
    }

    /// The shell command for an agent; `model` is optional.
    static func command(agent: String, model: String, custom: String) throws -> String {
        let m = model.isEmpty ? "" : " " + shellQuote(model)
        switch agent {
        case "claude":
            // Read-only tools only; the answer as plain text.
            return "claude -p --output-format text" + (m.isEmpty ? "" : " --model" + m) + " --tools Read,Grep,Glob"
        case "codex":
            return "OUT=$(mktemp) && codex exec --sandbox read-only --skip-git-repo-check --ephemeral --color never" + (m.isEmpty ? "" : " -m" + m)
                + " -o \"$OUT\" - >/dev/null 2>&1; S=$?; cat \"$OUT\"; rm -f \"$OUT\"; exit $S"
        case "gemini":
            return "gemini" + (m.isEmpty ? "" : " -m" + m) + " -p 'Answer the request above.'"
        case "custom":
            guard !custom.trimmingCharacters(in: .whitespaces).isEmpty else { throw Failure.failed("Set the command for the custom agent in Settings.") }
            return custom
        default:
            throw Failure.unknownAgent(agent)
        }
    }

    /// The PATH of the user's interactive shell (where npm, Homebrew and agent installers put their tools).
    private static let userPath: String = {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-ilc", "printf '__CI_PATH__%s' \"$PATH\""]
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        p.standardInput = FileHandle.nullDevice
        guard (try? p.run()) != nil else { return "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin" }
        p.waitUntilExit()
        let s = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        if let r = s.range(of: "__CI_PATH__") { return String(s[r.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines) }
        return "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"
    }()

    /// Runs the agent and returns its answer (blocking; call off the main thread).
    static func run(agent: String, model: String, custom: String, prompt: String, cwd: String, timeout: TimeInterval = 180) throws -> String {
        let cmd = try command(agent: agent, model: model, custom: custom)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-c", cmd]
        p.currentDirectoryURL = URL(fileURLWithPath: cwd)
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = userPath
        env["NO_COLOR"] = "1"
        p.environment = env
        let stdin = Pipe(), stdout = Pipe(), stderr = Pipe()
        p.standardInput = stdin
        p.standardOutput = stdout
        p.standardError = stderr
        try p.run()
        stdin.fileHandleForWriting.write(Data(prompt.utf8))
        try? stdin.fileHandleForWriting.close()

        // Read both pipes while it runs, so a chatty agent never blocks on a full pipe.
        var outData = Data(), errData = Data()
        let group = DispatchGroup()
        group.enter()
        DispatchQueue.global().async { outData = stdout.fileHandleForReading.readDataToEndOfFile(); group.leave() }
        group.enter()
        DispatchQueue.global().async { errData = stderr.fileHandleForReading.readDataToEndOfFile(); group.leave() }
        if group.wait(timeout: .now() + timeout) == .timedOut {
            p.terminate()
            throw Failure.timedOut
        }
        p.waitUntilExit()
        let out = String(decoding: outData, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        if p.terminationStatus != 0 || out.isEmpty {
            let err = String(decoding: errData, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            let last = err.split(separator: "\n").suffix(3).joined(separator: " ")
            if p.terminationStatus == 127 { throw Failure.failed("\(agent) is not installed (or not on your shell's PATH).") }
            throw Failure.failed(last.isEmpty ? "The agent stopped without an answer (exit \(p.terminationStatus))." : String(last.prefix(300)))
        }
        return out
    }

    private static func shellQuote(_ s: String) -> String {
        "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
