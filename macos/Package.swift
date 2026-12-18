// swift-tools-version:5.10
// The CoderImpact Mac app: a native AppKit window around the web app (WKWebView),
// with native file access for local folders. Build with `npm run build:mac`.
import PackageDescription

let package = Package(
    name: "CoderImpact",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(
            name: "CoderImpact",
            path: "Sources/CoderImpact"
        ),
    ]
)
