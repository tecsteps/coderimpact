// Builds the CoderImpact Mac app: dist-mac/CoderImpact.app
//
//   npm run build:mac            web build + native release build + bundle
//   npm run build:mac -- --skip-web   reuse dist/ (after `npm run build`)
//
// The app is a native AppKit window (macos/, Swift) that serves this web
// build from its bundle and adds native file access. Signed ad hoc; set
// MAC_SIGN_IDENTITY to sign with a Developer ID instead.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const out = join(root, "dist-mac");
const app = join(out, "CoderImpact.app");
const contents = join(app, "Contents");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", cwd: root, ...opts });

if (!process.argv.includes("--skip-web")) run("npm", ["run", "build"]);
if (!existsSync(join(root, "dist/index.html"))) throw new Error("dist/ is missing: run npm run build first.");

// Native binary: universal when both architectures build, the host's otherwise.
let binary;
try {
  const args = ["build", "-c", "release", "--package-path", "macos", "--arch", "arm64", "--arch", "x86_64"];
  run("swift", args);
  binary = join(execFileSync("swift", [...args, "--show-bin-path"], { cwd: root, encoding: "utf8" }).trim(), "CoderImpact");
} catch {
  console.warn("Universal build failed; building for this Mac's architecture only.");
  run("swift", ["build", "-c", "release", "--package-path", "macos"]);
  binary = join(execFileSync("swift", ["build", "-c", "release", "--package-path", "macos", "--show-bin-path"], { cwd: root, encoding: "utf8" }).trim(), "CoderImpact");
}

rmSync(app, { recursive: true, force: true });
mkdirSync(join(contents, "MacOS"), { recursive: true });
mkdirSync(join(contents, "Resources"), { recursive: true });
cpSync(binary, join(contents, "MacOS/CoderImpact"));

// The web app, without what only the website needs.
const web = join(contents, "Resources/web");
cpSync(join(root, "dist"), web, { recursive: true, filter: (src) => !/[/\\](sw\.js|_headers)$/.test(src) });

// App icon from the 512px PWA icon.
const iconset = join(out, "AppIcon.iconset");
rmSync(iconset, { recursive: true, force: true });
mkdirSync(iconset);
for (const size of [16, 32, 128, 256, 512]) {
  for (const scale of [1, 2]) {
    const px = Math.min(size * scale, 1024);
    const name = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`;
    run("sips", ["-z", String(px), String(px), join(root, "public/icon-512.png"), "--out", join(iconset, name)], { stdio: "ignore" });
  }
}
run("iconutil", ["-c", "icns", iconset, "-o", join(contents, "Resources/AppIcon.icns")]);
rmSync(iconset, { recursive: true, force: true });

writeFileSync(
  join(contents, "Info.plist"),
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>CoderImpact</string>
  <key>CFBundleDisplayName</key><string>CoderImpact</string>
  <key>CFBundleIdentifier</key><string>com.coderimpact.mac</string>
  <key>CFBundleExecutable</key><string>CoderImpact</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>NSHumanReadableCopyright</key><string>MIT License, Tecsteps GmbH</string>
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeName</key><string>Folder</string>
      <key>CFBundleTypeRole</key><string>Editor</string>
      <key>LSHandlerRank</key><string>Alternate</string>
      <key>LSItemContentTypes</key><array><string>public.folder</string></array>
    </dict>
  </array>
</dict>
</plist>
`,
);

run("codesign", ["--force", "--deep", "--options", "runtime", "--sign", process.env.MAC_SIGN_IDENTITY ?? "-", app]);
console.log(`\nBuilt ${app}`);
