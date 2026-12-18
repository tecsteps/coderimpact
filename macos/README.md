# CoderImpact for Mac

A native Mac app around the CoderImpact web app: an AppKit window with WebKit
(no Chromium, no Electron), about 1 MB of native code plus the web build.

- **Native file access.** Folders and files opened with File > Open… (⌘O; a file opens in its Git repository or folder), dropped on
  the Dock icon, opened from Finder (Open With) or passed on the command line are
  read and written directly. The whole folder is listed natively in one call
  (`fts`), much faster than the browser's File System Access API. Files are saved
  atomically and keep their permissions.
- **Editing everywhere.** Every opened folder can be edited (not only in Chrome and
  Edge): completion for locals, class members and the project's declarations,
  Tab accepts a suggestion, hover shows signatures, ⌘-click or F12 goes to a
  definition.
- **No relay needed.** The Git protocol goes straight to github.com (the browser
  needs the /api/git relay for CORS); explanations still go through
  coderimpact.com/api/explain.
- **Mac conventions.** Menus, tabs (⌘T), windows (⌘N), Open Recent, zoom (⌘+/⌘-),
  back/forward (⌘[ / ⌘]), the window remembers its size and the last page.

The page sees every shortcut first, so the editor's keys work as in the browser.

## An IDE for local folders

- **Always editing.** A file in a local folder opens in the editor, as in WebStorm;
  ⌘S saves, a change on disk is followed (or reported as a conflict when you
  have unsaved changes). Markdown keeps its Preview/Source switch.
- **Project tree.** File-type icons; Git colors (blue modified, green new,
  red conflict, olive ignored, folders take the color of what they contain);
  a quick filter for the top-level folders (no deep search) with an (x) to clear it.
- **File operations.** ⌘C, ⌘X, ⌘V (shared with Finder), ⌫ moves to the Trash,
  ⇧F6 renames in place, F5 duplicates, ⇧⌘C copies the path, drag and drop moves
  (⌥ copies), and a context menu with the same, New File and New Folder (a name
  like `foo/bla.txt` creates the folders on the way) and Reveal in Finder.
- **PDFs** open in the window; "Open in Preview" hands them to Preview.
- **Print** (⌘P, File > Print, or the Print button): the open document, not the
  window. Code prints with colors (light theme), line numbers and wrapped long
  lines, Markdown as rendered, images fitted to the page, PDFs as they are.
- **Project tree** like WebStorm's, on [headless-tree](https://headless-tree.lukasbach.com):
  a click opens a file and leaves the keyboard in the tree; Enter, F4 or a double
  click go to the editor, Esc back to it. ↑ ↓ ← →, Home, End and Page keys move,
  with ⇧ they mark; ⇧click marks a range, ⌘click single rows, ⌘A everything.
  Typing jumps to a name.
- **Copy, cut, paste, drag and drop** of files and folders: inside the tree,
  between windows and projects, to and from Finder (⌘C, ⌘V), and dropped from
  Finder or any app that hands over files. A copied picture pastes as a PNG. ⌘V
  in a folder goes into it, on a file next to it; ⌥⌘V moves. Names that exist
  ask (skip, keep both, replace; for all at once). Below the tree: what
  happened, progress with Stop, problems, and Undo (⌘Z in the tree, also for
  replaced and deleted files, which go to the Trash).
- **Open With** in the tree's context menu: the apps that can open the file or
  folder, the default app first, and Other… for any app.
- **Live.** Each project is watched with FSEvents: when another app or a coding
  agent writes a file, the open editor takes the change within a few tens of
  milliseconds, in place (cursor, selection and scroll stay; the changed lines
  light up briefly). With unsaved edits of your own, the conflict bar offers
  both versions. New and deleted files show up in the tree, Git colors follow
  commits and checkouts.
- **Reader features in the editor.** Selecting code with the mouse shows the
  toolbar (Explain selection, Copy, Copy link); right-clicking a name opens the
  symbol menu (definition, usages, callers, explain line or function, rename);
  explanations appear as cards below their lines.
- **Explanations by a local coding agent.** Settings > Explanations by: the
  online free models, Claude Code (`claude -p`, read-only tools Read, Grep,
  Glob), Codex (`codex exec`, read-only sandbox), Gemini CLI, or any command
  that reads the prompt on stdin and answers on stdout. An optional model
  applies to the agents. The agent runs in the project folder with your shell's
  PATH; answers are cached per agent and model.
- **Back as you left it.** Quitting and starting again restores every window and
  tab (page, size, position, tab order, the tab in front, full screen), and in
  each page the open folders, the filter and sidebar tab (in the URL as
  `?filter=` and `?panel=`), the cursor and scroll position, unsaved edits and the
  Recent Files list.

## Keymap (WebStorm, default macOS)

| Keys | Action |
| --- | --- |
| ⌃Space, Tab | Complete, accept the suggestion |
| ⌘B, ⌥⌘B, ⌘-click | Go to declaration |
| F1, ⌃J | Quick documentation |
| ⇧F6 | Rename across files |
| ⌥F7, ⌃⌥H | Find usages, call hierarchy |
| ⌘D, ⌘⌫ | Duplicate line, delete line |
| ⌥⇧↑ ↓, ⇧⌘↑ ↓ | Move line, move statement |
| ⌘/, ⌥⌘/ | Line comment, block comment |
| ⌥↑, ⌥↓ | Extend, shrink selection |
| ⌃G, ⌃⌘G, ⌃⇧G | Select next occurrence, all, unselect |
| ⇧⏎, ⌥⌘⏎, ⌃⇧J | New line below, above, join lines |
| ⇧⌘U | Toggle case |
| ⌘F, ⌘R, ⌘G, ⇧⌘G | Find, replace, next, previous |
| ⌘L | Go to line |
| ⌘E | Recent files |
| ⇧⇧, ⇧⌘O, ⌥⌘O | Search everywhere, file, symbol |
| ⇧⌘F | Find in files |
| ⌘1, ⌥F1 | Project tree, select the file in it |
| ⌘[, ⌘], ⌥⌘← → | Back, forward |
| ⌘S | Save |
| ⌘P | Print the open document |

WebStorm's ⌘S does nothing (it saves on its own); here it saves. ⌘O is the Mac's Open… (WebStorm: Go to Class; ⇧⌘O finds classes too). ⌥⌘L (reformat),
⌥⏎ (intentions), ⌘N (generate) and ⌃R/⌃D (run, debug) have no counterpart.

## Build

Requires Xcode (Swift 5.10 or newer) and Node.js 22.

```bash
npm run build:mac                 # web build, universal release binary, dist-mac/CoderImpact.app
npm run build:mac -- --skip-web   # reuse dist/
open dist-mac/CoderImpact.app
```

Signed ad hoc. Set `MAC_SIGN_IDENTITY` to a Developer ID to sign for other Macs
(notarize the result with `xcrun notarytool`).

During development, `swift build --package-path macos` and run
`CODERIMPACT_WEB_ROOT=$PWD/dist macos/.build/debug/CoderImpact` against a fresh `npm run build`.
Right-click > Inspect Element opens the Web Inspector.

## How it fits together

| File | Role |
| --- | --- |
| `Sources/CoderImpact/AppSchemeHandler.swift` | Serves the app at `coderimpact://app/`, local files at `/__fs/read`, forwards `/api/` |
| `Sources/CoderImpact/NativeBridge.swift` | `window.coderimpactNative.call()`: pick, list, walk, stat, write |
| `Sources/CoderImpact/FileService.swift` | File access, limited to folders the user opened |
| `Sources/CoderImpact/BrowserWindow.swift` | Window, WebKit view, external links to the default browser |
| `src/lib/native.ts`, `src/lib/local/projects.ts` | The web side: native folders are kept by path |

## Automation

```bash
CoderImpact --automation script.js [--route /path] [--snapshot out.png] [folder]
```

Runs `script.js` as an async function in the page after the first load, prints
its JSON result and quits (exit code 1 when it throws). `macos/smoke/edit.js`
opens a folder, edits a file with completion and saves it.
