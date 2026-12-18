import { EditorSelection, EditorState, type Extension, type Text } from "@codemirror/state";
import { EditorView, keymap, type KeyBinding } from "@codemirror/view";
import {
  copyLineDown, defaultKeymap, deleteLine, insertBlankLine, moveLineDown, moveLineUp, toggleBlockComment, toggleLineComment,
} from "@codemirror/commands";
import { findNext, findPrevious, gotoLine, openSearchPanel, searchKeymap, selectNextOccurrence, selectSelectionMatches } from "@codemirror/search";

/**
 * The editor keys of JetBrains IDEs (WebStorm's default macOS keymap; Ctrl
 * stands in for ⌘ elsewhere). CodeMirror's own defaults stay for everything
 * these do not cover; the ones that differ in WebStorm are taken out.
 */

/** Line and block comment markers by Shiki language id, for ⌘/ and ⌥⌘/. */
function commentTokens(lang: string): { line?: string; block?: { open: string; close: string } } {
  const cBlock = { open: "/*", close: "*/" };
  if (["python", "ruby", "shellscript", "bash", "sh", "zsh", "yaml", "toml", "elixir", "perl", "r", "docker", "dockerfile", "make", "makefile", "ini", "nginx", "graphql"].includes(lang)) {
    return { line: "#" };
  }
  if (["sql", "lua", "haskell"].includes(lang)) return { line: "--" };
  if (["html", "xml", "markdown", "mdx", "vue", "svelte"].includes(lang)) return { block: { open: "<!--", close: "-->" } };
  if (["css", "scss", "less"].includes(lang)) return { block: cBlock };
  if (lang === "php") return { line: "//", block: cBlock };
  return { line: "//", block: cBlock };
}

export function commentSupport(lang: string): Extension {
  return EditorState.languageData.of(() => [{ commentTokens: commentTokens(lang) }]);
}

// ---------- Extend / shrink selection (⌥↑ / ⌥↓) ----------

const OPEN = "([{";
const CLOSE = ")]}";
const shrinkStack = new WeakMap<EditorView, { from: number; to: number }[]>();

/** The innermost bracket pair around from..to: its content, then the pair itself. */
function enclosingBrackets(doc: Text, from: number, to: number): { from: number; to: number } | null {
  const text = doc.toString();
  let depth = 0;
  for (let i = from - 1; i >= 0; i--) {
    const c = text[i];
    if (CLOSE.includes(c)) depth++;
    else if (OPEN.includes(c)) {
      if (depth > 0) {
        depth--;
        continue;
      }
      const close = CLOSE[OPEN.indexOf(c)];
      let d = 0;
      for (let j = to; j < text.length; j++) {
        const k = text[j];
        if (k === c) d++;
        else if (k === close) {
          if (d === 0) {
            // Inside first, then with the brackets.
            return i + 1 === from && j === to ? { from: i, to: j + 1 } : { from: i + 1, to: j };
          }
          d--;
        }
      }
      return null;
    }
  }
  return null;
}

function extendSelection(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  let next: { from: number; to: number } | null = null;
  if (sel.empty) {
    const word = state.wordAt(sel.head);
    if (word) next = { from: word.from, to: word.to };
  }
  if (!next) {
    const line = state.doc.lineAt(sel.from);
    const endLine = state.doc.lineAt(sel.to);
    const lead = line.text.length - line.text.trimStart().length;
    const lineContent = { from: line.from + lead, to: endLine.from + endLine.text.trimEnd().length };
    const brackets = enclosingBrackets(state.doc, sel.from, sel.to);
    const candidates = [brackets, lineContent, { from: line.from, to: endLine.to }, { from: 0, to: state.doc.length }]
      .filter((r): r is { from: number; to: number } => !!r && r.from <= sel.from && r.to >= sel.to && (r.from < sel.from || r.to > sel.to))
      .sort((a, b) => a.to - a.from - (b.to - b.from));
    next = candidates[0] ?? null;
  }
  if (!next) return false;
  const stack = shrinkStack.get(view) ?? [];
  stack.push({ from: sel.from, to: sel.to });
  shrinkStack.set(view, stack);
  view.dispatch({ selection: EditorSelection.range(next.from, next.to), userEvent: "select.extend" });
  return true;
}

function shrinkSelection(view: EditorView): boolean {
  const prev = shrinkStack.get(view)?.pop();
  if (!prev) return false;
  view.dispatch({ selection: EditorSelection.range(prev.from, prev.to), userEvent: "select.shrink" });
  return true;
}

// ---------- Small editing commands ----------

/** ⌃⇧G: removes the last added occurrence. */
function unselectOccurrence(view: EditorView): boolean {
  const { ranges } = view.state.selection;
  if (ranges.length < 2) return false;
  view.dispatch({ selection: EditorSelection.create(ranges.slice(0, -1), ranges.length - 2) });
  return true;
}

/** ⌥⌘⏎: a new line above the current one. */
function newLineAbove(view: EditorView): boolean {
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const indent = /^\s*/.exec(line.text)![0];
  view.dispatch({ changes: { from: line.from, insert: indent + "\n" }, selection: { anchor: line.from + indent.length }, scrollIntoView: true, userEvent: "input" });
  return true;
}

/** ⌃⇧J: joins the next line onto this one. */
function joinLines(view: EditorView): boolean {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  if (line.number >= state.doc.lines) return false;
  const next = state.doc.line(line.number + 1);
  const trimmedEnd = line.from + line.text.trimEnd().length;
  const lead = next.text.length - next.text.trimStart().length;
  view.dispatch({ changes: { from: trimmedEnd, to: next.from + lead, insert: " " }, selection: { anchor: trimmedEnd + 1 }, userEvent: "input" });
  return true;
}

/** ⇧⌘U: toggles the case of the selection (or the word at the cursor). */
function toggleCase(view: EditorView): boolean {
  const { state } = view;
  const changes = state.selection.ranges.map((r) => {
    const range = r.empty ? state.wordAt(r.head) ?? r : r;
    const text = state.sliceDoc(range.from, range.to);
    return { from: range.from, to: range.to, insert: text === text.toUpperCase() ? text.toLowerCase() : text.toUpperCase() };
  });
  view.dispatch({ changes, userEvent: "input" });
  return true;
}

/** CodeMirror defaults that mean something else in WebStorm (⌘[ ⌘] navigate back and forward there). */
const REPLACED = new Set(["Mod-[", "Mod-]", "Alt-ArrowUp", "Alt-ArrowDown", "Mod-i", "Mod-d", "Mod-Alt-\\", "Shift-Mod-k"]);

export interface JetBrainsCommands {
  goToDefinition: (view: EditorView) => boolean;
  quickDocumentation: (view: EditorView) => boolean;
}

/** The editor keymap: WebStorm's keys first, then CodeMirror's remaining defaults. */
export function jetbrainsKeymap(cmds: JetBrainsCommands): Extension {
  const bindings: KeyBinding[] = [
    // Navigation
    { key: "Mod-b", run: cmds.goToDefinition },
    { key: "Mod-Alt-b", run: cmds.goToDefinition },
    { key: "F1", run: cmds.quickDocumentation },
    { key: "Ctrl-j", run: cmds.quickDocumentation },
    { key: "Mod-l", run: gotoLine },
    // Editing
    { key: "Mod-d", run: copyLineDown, preventDefault: true },
    { key: "Mod-Backspace", run: deleteLine, preventDefault: true },
    { key: "Alt-Shift-ArrowUp", run: moveLineUp },
    { key: "Alt-Shift-ArrowDown", run: moveLineDown },
    { key: "Shift-Mod-ArrowUp", run: moveLineUp },
    { key: "Shift-Mod-ArrowDown", run: moveLineDown },
    { key: "Mod-/", run: toggleLineComment, preventDefault: true },
    { key: "Mod-Alt-/", run: toggleBlockComment, preventDefault: true },
    { key: "Shift-Enter", run: insertBlankLine },
    { key: "Mod-Alt-Enter", run: newLineAbove },
    { key: "Ctrl-Shift-j", run: joinLines },
    { key: "Shift-Mod-u", run: toggleCase, preventDefault: true },
    // Selection
    { key: "Alt-ArrowUp", run: extendSelection },
    { key: "Alt-ArrowDown", run: shrinkSelection },
    { key: "Ctrl-g", run: selectNextOccurrence, preventDefault: true },
    { key: "Ctrl-Mod-g", run: selectSelectionMatches, preventDefault: true },
    { key: "Ctrl-Shift-g", run: unselectOccurrence, preventDefault: true },
    // Find and replace
    { key: "Mod-f", run: openSearchPanel, preventDefault: true },
    { key: "Mod-r", run: openSearchPanel, preventDefault: true },
    { key: "Mod-g", run: findNext, preventDefault: true },
    { key: "Shift-Mod-g", run: findPrevious, preventDefault: true },
  ];
  return [
    keymap.of(bindings),
    keymap.of([...searchKeymap, ...defaultKeymap].filter((b) => !b.key || !REPLACED.has(b.key))),
    // ⌥⇧-click adds a caret, as in WebStorm (⌘-click goes to a definition).
    EditorView.clickAddsSelectionRange.of((e) => e.altKey && e.shiftKey),
  ];
}
