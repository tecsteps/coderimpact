import { useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AnnotationRow } from "./AnnotationRow";
import { FloatingSelectionToolbar } from "./SelectionToolbar";
import type { SelBar } from "./useSelectionBar";
import type { SymbolMenuAnchor } from "./SymbolMenu";
import type { Annotation, AnnotationAction, ExplainRequest } from "./types";
import type { LineRange } from "@/lib/github/parseGithubUrl";
import { EditorState, RangeSetBuilder, StateEffect, StateField, Transaction, type Extension } from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  hoverTooltip,
  showTooltip,
  type Tooltip,
  keymap,
  lineNumbers,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
} from "@codemirror/view";
import { history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { commentSupport, jetbrainsKeymap } from "./jetbrainsKeymap";
import {
  acceptCompletion,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  completionStatus,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { highlightSelectionMatches, search } from "@codemirror/search";
import { bracketMatching, indentUnit } from "@codemirror/language";
import type { RepoSession } from "@/lib/session";
import { memberAccessAt, memberCompletions } from "@/lib/lang/completion";
import { scopeCompletions, symbolAt, wordAt } from "@/lib/lang/editorIntel";
import { semanticLanguageFor } from "@/lib/util/files";
import { navigate, readerUrl, replaceLines } from "@/lib/router";
import { highlightClient } from "@/lib/highlight/client";
import type { DeclKind } from "@/lib/lang/types";


const COMPLETION_TYPE: Partial<Record<DeclKind | "keyword" | "text", string>> = {
  method: "method",
  function: "function",
  const: "constant",
  property: "property",
  field: "property",
  var: "variable",
  type: "type",
  class: "class",
  enum: "enum",
  interface: "interface",
  trait: "interface",
  param: "variable",
  local: "variable",
  keyword: "keyword",
  text: "text",
};

/** Methods, properties and constants of the receiver's class, from the semantic index. */
function memberSource(session: RepoSession, path: string) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const line = ctx.state.doc.lineAt(ctx.pos);
    const access = memberAccessAt(line.text.slice(0, ctx.pos - line.from));
    if (!access) return null;
    const { receiver, op, typed } = access;
    const { items, exact } = memberCompletions(session.index, path, line.number, receiver, typed, ctx.state.sliceDoc(0, ctx.pos));
    if (!items.length) return null;
    // PHP: $obj->name, but Foo::$name for static properties.
    const bare = op.includes("->");
    return {
      from: ctx.pos - typed.length,
      options: items.map((i) => ({
        label: bare ? i.name.replace(/^\$/, "") : i.name,
        type: COMPLETION_TYPE[i.kind] ?? "text",
        detail: i.container,
        info: i.signature,
        boost: exact ? 1 : 0,
      })),
      validFor: /^\$?\w*$/,
    };
  };
}

/**
 * Names in scope while typing a word (not after `.`/`->`/`::`): locals and
 * parameters, members of the current class, the project's declarations,
 * keywords and words of this file.
 */
function scopeSource(session: RepoSession, path: string) {
  const language = semanticLanguageFor(path) ?? "";
  return (ctx: CompletionContext): CompletionResult | null => {
    const word = ctx.matchBefore(/\$?[A-Za-z_]\w*/);
    const line = ctx.state.doc.lineAt(ctx.pos);
    if (memberAccessAt(line.text.slice(0, ctx.pos - line.from))) return null;
    if (!word && !ctx.explicit) return null;
    if (word && word.from === word.to && !ctx.explicit) return null;
    const prefix = word ? word.text : "";
    const items = scopeCompletions(session.index, path, language, line.number, prefix, ctx.state.doc.toString());
    if (!items.length) return null;
    return {
      from: word ? word.from : ctx.pos,
      options: items.map(
        (i): Completion => ({
          label: i.name,
          type: COMPLETION_TYPE[i.kind] ?? "text",
          detail: i.detail,
          info: i.signature,
          boost: i.boost,
        }),
      ),
      validFor: /^\$?\w*$/,
    };
  };
}

/** Where `word` at `pos` is declared, as an app URL. */
function definitionUrl(session: RepoSession, path: string, view: EditorView, pos: number): string | null {
  const line = view.state.doc.lineAt(pos);
  const w = wordAt(line.text, pos - line.from);
  if (!w) return null;
  const info = symbolAt(session.index, path, line.number, w.from, w.word);
  const def = info?.defs[0];
  if (!def) return null;
  const { owner, repo, commitSha } = session.repo;
  return readerUrl(owner, repo, commitSha, def.path, "blob", { start: def.line, end: def.line });
}

/** Moves the cursor to a declaration in this file, or opens the other file in the editor. */
function goToDefinition(session: RepoSession, path: string, view: EditorView, pos: number): boolean {
  const line = view.state.doc.lineAt(pos);
  const w = wordAt(line.text, pos - line.from);
  if (!w) return false;
  const def = symbolAt(session.index, path, line.number, w.from, w.word)?.defs[0];
  if (!def) return false;
  if (def.path === path && def.line <= view.state.doc.lines) {
    const target = view.state.doc.line(def.line);
    const at = Math.min(target.from + def.col, target.to);
    view.dispatch({ selection: { anchor: at, head: Math.min(at + w.word.length, target.to) }, scrollIntoView: true });
    return true;
  }
  const url = definitionUrl(session, path, view, pos);
  if (url) navigate(url);
  return !!url;
}

/** The tooltip for the name at `pos`: kind, signature and where it is declared. */
function symbolTooltip(session: RepoSession, path: string, view: EditorView, pos: number): Tooltip | null {
    const line = view.state.doc.lineAt(pos);
    const w = wordAt(line.text, pos - line.from);
    if (!w) return null;
    const info = symbolAt(session.index, path, line.number, w.from, w.word);
    if (!info) return null;
    return {
      pos: line.from + w.from,
      end: line.from + w.to,
      above: true,
      create() {
        const dom = document.createElement("div");
        dom.className = "cm-symbol-hover";
        const head = document.createElement("div");
        head.className = "cm-symbol-hover-sig";
        head.textContent = info.signature ?? `${info.kind ?? "symbol"} ${info.name}`;
        dom.appendChild(head);
        const def = info.defs[0];
        if (def) {
          const where = document.createElement("div");
          where.className = "cm-symbol-hover-where";
          const more = info.defs.length > 1 ? ` (+${info.defs.length - 1} more)` : "";
          where.textContent = `${info.kind ?? ""}${info.kind ? " · " : ""}${def.path === path ? "this file" : def.path}:${def.line}${more}${IS_MAC_KEYS ? " · ⌘-click to open" : " · Ctrl-click to open"}`;
          dom.appendChild(where);
        }
        return { dom };
      },
    };
}

/** Hover: the symbol tooltip after a short pause. */
function symbolHover(session: RepoSession, path: string) {
  return hoverTooltip((view, pos) => symbolTooltip(session, path, view, pos), { hoverTime: 350 });
}

/** F1 / ⌃J (Quick Documentation): the symbol tooltip at the cursor, until the cursor moves or the text changes. */
const setDoc = StateEffect.define<Tooltip | null>();
const docTooltip = StateField.define<Tooltip | null>({
  create: () => null,
  update(tip, tr) {
    for (const e of tr.effects) if (e.is(setDoc)) return e.value;
    return tr.docChanged || tr.selection ? null : tip;
  },
  provide: (f) => showTooltip.from(f),
});

function showDocumentation(session: RepoSession, path: string, view: EditorView): boolean {
  const tip = symbolTooltip(session, path, view, view.state.selection.main.head);
  view.dispatch({ effects: setDoc.of(tip) });
  return true;
}

const IS_MAC_KEYS = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

const setTokens = StateEffect.define<DecorationSet>();

/** Syntax colors from the same Shiki theme as the reader, kept in place while typing. */
const tokenField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    let next = deco.map(tr.changes);
    for (const e of tr.effects) if (e.is(setTokens)) next = e.value;
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const markCache = new Map<string, Decoration>();
function mark(color?: string, fontStyle?: number): Decoration | null {
  if (!color && !fontStyle) return null;
  const key = `${color}|${fontStyle}`;
  let d = markCache.get(key);
  if (!d) {
    const style = [color ? `color:${color}` : "", fontStyle && fontStyle & 1 ? "font-style:italic" : "", fontStyle && fontStyle & 2 ? "font-weight:600" : ""].filter(Boolean).join(";");
    d = Decoration.mark({ attributes: { style } });
    markCache.set(key, d);
  }
  return d;
}

function shikiHighlighter(path: string, lang: string, theme: string): Extension {
  let n = 0;
  let timer = 0;
  const run = (view: EditorView) => {
    const text = view.state.doc.toString();
    const id = ++n;
    highlightClient
      .highlight(`edit:${path}:${id}`, text, lang, theme)
      .then(({ lines }) => {
        // A newer version is on its way, or the text changed meanwhile: skip this one.
        if (id !== n || view.state.doc.length !== text.length || view.state.doc.toString() !== text) return;
        const b = new RangeSetBuilder<Decoration>();
        let pos = 0;
        for (const line of lines) {
          for (const [content, color, fontStyle] of line) {
            const d = mark(color, fontStyle);
            if (d && content) b.add(pos, pos + content.length, d);
            pos += content.length;
          }
          pos += 1;
        }
        view.dispatch({ effects: setTokens.of(b.finish()) });
      })
      .catch(() => undefined);
  };
  return [
    tokenField,
    ViewPlugin.define((view) => {
      run(view);
      return {
        update(u) {
          if (!u.docChanged) return;
          window.clearTimeout(timer);
          timer = window.setTimeout(() => run(u.view), 120);
        },
        destroy() {
          window.clearTimeout(timer);
          n = -1;
        },
      };
    }),
  ];
}

const editorTheme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--code-bg)", color: "var(--code-fg)", fontSize: "var(--code-size)" },
  ".cm-scroller": { fontFamily: "var(--font-code)", lineHeight: "1.65" },
  ".cm-content": { caretColor: "var(--code-fg)", paddingBlock: "8px" },
  // Lines just changed on disk: a short highlight that fades.
  ".cm-line.cm-disk-change": { backgroundColor: "color-mix(in srgb, var(--color-accent, #2dd4bf) 22%, transparent)", transition: "background-color 1.2s ease-out" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--code-fg)", borderLeftWidth: "2px" },
  ".cm-gutters": { backgroundColor: "var(--code-bg)", color: "var(--code-gutter)", border: "none", paddingLeft: "8px" },
  ".cm-lineNumbers .cm-gutterElement": { paddingRight: "12px", minWidth: "3ch" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--code-gutter-active)" },
  // Translucent: CodeMirror draws the selection behind the text, so an opaque current line would hide it.
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--code-line-focus) 55%, transparent)" },
  ".cm-selectionLayer .cm-selectionBackground, &.cm-focused .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--code-selection), var(--code-fg) 20%) !important",
  },
  ".cm-selectionMatch": { backgroundColor: "var(--code-symbol)" },
  ".cm-matchingBracket": { outline: "1px solid var(--code-gutter)", backgroundColor: "transparent" },
  ".cm-searchMatch": { backgroundColor: "var(--code-match)" },
  ".cm-tooltip": { border: "1px solid var(--border)", backgroundColor: "var(--surface)", color: "var(--foreground)", borderRadius: "8px", boxShadow: "var(--shadow-pop)", overflow: "hidden" },
  ".cm-tooltip-autocomplete ul li": { fontFamily: "var(--font-code)", fontSize: "12.5px", padding: "3px 8px" },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "var(--accent-soft)", color: "var(--foreground)" },
  ".cm-completionDetail": { color: "var(--subtle-foreground)", fontStyle: "normal", marginLeft: "8px" },
  ".cm-completionInfo": { fontFamily: "var(--font-code)", fontSize: "12px", padding: "6px 8px", maxWidth: "420px" },
  ".cm-symbol-hover": { padding: "6px 10px", maxWidth: "560px", fontSize: "12px" },
  ".cm-symbol-hover-sig": { fontFamily: "var(--font-code)", whiteSpace: "pre-wrap", color: "var(--foreground)" },
  ".cm-symbol-hover-where": { marginTop: "3px", color: "var(--subtle-foreground)" },
  ".cm-completionIcon": { opacity: "0.75", width: "1.1em" },
  ".cm-panels": { backgroundColor: "var(--surface)", color: "var(--foreground)", borderColor: "var(--border)" },
});

/**
 * Quick edits for local folders: CodeMirror with the reader's Shiki colors,
 * member completion from the semantic index, ⌘S to save.
 */
interface SavedPosition {
  line: number;
  anchor: number;
  head: number;
  scrollTop: number;
  scrollLeft: number;
}

function readPosition(key: string): SavedPosition | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as SavedPosition | null;
  } catch {
    return null;
  }
}

function rememberPosition(view: EditorView, key: string) {
  const sel = view.state.selection.main;
  const line = view.state.doc.lineAt(sel.head).number;
  try {
    localStorage.setItem(key, JSON.stringify({ line, anchor: sel.anchor, head: sel.head, scrollTop: view.scrollDOM.scrollTop, scrollLeft: view.scrollDOM.scrollLeft }));
  } catch {
    /* full or unavailable */
  }
  replaceLines({ start: line, end: line });
}

/** Lines changed on disk light up briefly, so edits streaming in from an agent are easy to follow. */
const flashLines = StateEffect.define<{ from: number; to: number } | null>();
const flashMark = Decoration.line({ class: "cm-disk-change" });
const changeFlash = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(flashLines)) continue;
      if (!e.value) return Decoration.none;
      const b = new RangeSetBuilder<Decoration>();
      const doc = tr.state.doc;
      const first = doc.lineAt(Math.min(e.value.from, doc.length)).number;
      const last = doc.lineAt(Math.min(e.value.to, doc.length)).number;
      for (let n = first; n <= Math.min(last, first + 400); n++) b.add(doc.line(n).from, doc.line(n).from, flashMark);
      deco = b.finish();
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Replaces only the part that differs, so the cursor, selection and scroll position stay put; not part of undo. */
function applyIncoming(view: EditorView, next: string) {
  const cur = view.state.doc.toString();
  if (cur === next) return;
  let start = 0;
  const max = Math.min(cur.length, next.length);
  while (start < max && cur.charCodeAt(start) === next.charCodeAt(start)) start++;
  let endCur = cur.length;
  let endNext = next.length;
  while (endCur > start && endNext > start && cur.charCodeAt(endCur - 1) === next.charCodeAt(endNext - 1)) {
    endCur--;
    endNext--;
  }
  view.dispatch({
    changes: { from: start, to: endCur, insert: next.slice(start, endNext) },
    effects: flashLines.of({ from: start, to: start + (endNext - start) }),
    annotations: [Transaction.addToHistory.of(false), Transaction.remote.of(true)],
  });
  window.setTimeout(() => {
    if (view.dom.isConnected) view.dispatch({ effects: flashLines.of(null) });
  }, 1600);
}

/** The reader's features in the editor: explanations, the selection toolbar and the symbol menu. */
export interface EditorReaderProps {
  annotations: Annotation[];
  onExplain: (req: ExplainRequest) => void;
  onAnnotationAction: (id: string, action: AnnotationAction) => void;
  onCopyLink: (range: LineRange) => void;
  onSymbol: (line: number, col: number, opts: { goto: boolean; open: boolean; anchor?: SymbolMenuAnchor }) => boolean;
}

/** An explanation card below its line, rendered by the reader's own component. */
class AnnotationWidget extends WidgetType {
  private root: Root | null = null;
  constructor(
    readonly a: Annotation,
    readonly onAction: (id: string, action: AnnotationAction) => void,
  ) {
    super();
  }
  eq(other: AnnotationWidget) {
    return other.a === this.a;
  }
  toDOM() {
    const dom = document.createElement("div");
    dom.className = "cm-annotation";
    this.root = createRoot(dom);
    this.root.render(<AnnotationRow a={this.a} onAction={this.onAction} />);
    return dom;
  }
  destroy() {
    const root = this.root;
    this.root = null;
    // Not while React renders.
    if (root) window.setTimeout(() => root.unmount(), 0);
  }
  ignoreEvent() {
    return true;
  }
}

const setAnnotations = StateEffect.define<{ list: Annotation[]; onAction: (id: string, action: AnnotationAction) => void }>();
const annotationField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setAnnotations)) continue;
      const doc = tr.state.doc;
      const sorted = [...e.value.list].filter((a) => a.anchor >= 1).sort((x, y) => x.anchor - y.anchor);
      const b = new RangeSetBuilder<Decoration>();
      for (const a of sorted) {
        const at = doc.line(Math.min(a.anchor, doc.lines)).to;
        b.add(at, at, Decoration.widget({ widget: new AnnotationWidget(a, e.value.onAction), block: true, side: 1 }));
      }
      deco = b.finish();
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export default function CodeEditor({
  session,
  path,
  text,
  lang,
  theme,
  wrap,
  focusLine,
  incoming,
  reader,
  onChange,
  onSave,
  onCommand,
}: Readonly<{
  session: RepoSession;
  path: string;
  text: string;
  lang: string;
  theme: string;
  wrap: boolean;
  /** 1-based line to put the cursor on (from the URL). */
  focusLine?: number;
  /** A newer version from disk (another app or a coding agent wrote it): applied in place, cursor and scroll kept. */
  incoming?: { text: string; n: number };
  reader?: EditorReaderProps;
  onChange: (text: string) => void;
  onSave: (text: string) => void;
  onCommand?: (cmd: "rename" | "references" | "callers", line: number, col: number, word: string) => void;
}>) {
  const host = useRef<HTMLDivElement>(null);
  const handlers = useRef({ onChange, onSave, onCommand, reader });
  handlers.current = { onChange, onSave, onCommand, reader };
  const wrapRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [selBar, setSelBar] = useState<SelBar | null>(null);

  /** After a mouse selection: the reader's toolbar under it (Explain selection, Copy, Copy link). */
  const showSelectionBar = (view: EditorView) => {
    const sel = view.state.selection.main;
    const wrap = wrapRef.current;
    if (sel.empty || !wrap || !handlers.current.reader) return setSelBar(null);
    const end = view.coordsAtPos(sel.to) ?? view.coordsAtPos(sel.from);
    if (!end) return setSelBar(null);
    const box = wrap.getBoundingClientRect();
    const first = view.state.doc.lineAt(sel.from);
    setSelBar({
      start: first.number,
      end: view.state.doc.lineAt(sel.to > sel.from && view.state.doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to).number,
      top: end.bottom - box.top + 6,
      left: Math.max(8, Math.min(end.left - box.left - 40, box.width - 420)),
      text: view.state.sliceDoc(sel.from, sel.to),
      lineText: first.text,
    });
  };

  /** Right-click on a name: the reader's symbol menu (definition, usages, callers, explain, rename). */
  const symbolMenuAt = (view: EditorView, e: MouseEvent): boolean => {
    const r = handlers.current.reader;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
    if (!r || pos === null) return false;
    const line = view.state.doc.lineAt(pos);
    const w = wordAt(line.text, pos - line.from);
    if (!w) return false;
    const a = view.coordsAtPos(line.from + w.from);
    const b = view.coordsAtPos(line.from + w.to);
    if (!a || !b) return false;
    const sel = view.state.selection.main;
    if (sel.empty || pos < sel.from || pos > sel.to) view.dispatch({ selection: { anchor: pos } });
    return r.onSymbol(line.number, w.from, { goto: false, open: true, anchor: { x: a.left, top: a.top, bottom: b.bottom } });
  };
  /** Runs a reader command on the name at the cursor. */
  const command = (cmd: "rename" | "references" | "callers") => (v: EditorView) => {
    const head = v.state.selection.main.head;
    const line = v.state.doc.lineAt(head);
    const w = wordAt(line.text, head - line.from);
    if (!w || !handlers.current.onCommand) return false;
    handlers.current.onCommand(cmd, line.number, w.from, w.word);
    return true;
  };

  const viewRef = useRef<EditorView | null>(null);
  // Explanations show below their lines, as in the reader.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setAnnotations.of({ list: reader?.annotations ?? [], onAction: (id, act) => handlers.current.reader?.onAnnotationAction(id, act) }) });
  }, [reader?.annotations]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !incoming) return;
    applyIncoming(view, incoming.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming?.n]);

  useEffect(() => {
    if (!host.current) return;
    const posKey = `ci.cursor.${session.key}|${path}`;
    let posTimer = 0;
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: text,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          drawSelection(),
          history(),
          bracketMatching(),
          closeBrackets(),
          search({ top: true }),
          highlightSelectionMatches(),
          indentUnit.of(/\t/.test(text.slice(0, 4000)) ? "\t" : "    "),
          autocompletion({ override: [memberSource(session, path), scopeSource(session, path)], activateOnTyping: true, icons: true, maxRenderedOptions: 80, interactionDelay: 40 }),
          symbolHover(session, path),
          EditorView.domEventHandlers({
            mousedown: (e, v) => {
              if (!(e.metaKey || e.ctrlKey) || e.button !== 0) return false;
              const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
              if (pos === null) return false;
              e.preventDefault();
              return goToDefinition(session, path, v, pos);
            },
          }),
          keymap.of([
            // Tab accepts the open suggestion (CodeMirror ignores an accept in the first moments after the list opens; Tab then does nothing rather than indent).
            { key: "Tab", run: (v) => (completionStatus(v.state) === "active" ? (acceptCompletion(v), true) : false) },
            {
              key: "Mod-s",
              preventDefault: true,
              run: (v) => {
                handlers.current.onSave(v.state.doc.toString());
                return true;
              },
            },
            { key: "Shift-F6", run: command("rename"), preventDefault: true },
            { key: "Alt-F7", run: command("references"), preventDefault: true },
            { key: "Ctrl-Alt-h", run: command("callers"), preventDefault: true },
            ...completionKeymap,
            ...closeBracketsKeymap,
            indentWithTab,
            ...historyKeymap,
          ]),
          jetbrainsKeymap({
            goToDefinition: (v) => goToDefinition(session, path, v, v.state.selection.main.head),
            quickDocumentation: (v) => showDocumentation(session, path, v),
          }),
          docTooltip,
          commentSupport(lang),
          wrap ? EditorView.lineWrapping : [],
          shikiHighlighter(path, lang, theme),
          editorTheme,
          changeFlash,
          annotationField,
          EditorView.domEventHandlers({
            mouseup: (_e, v) => void window.setTimeout(() => showSelectionBar(v), 0),
            contextmenu: (e, v) => {
              if (!symbolMenuAt(v, e)) return false;
              e.preventDefault();
              return true;
            },
          }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged || (u.selectionSet && u.state.selection.main.empty)) setSelBar(null);
            if (u.docChanged) handlers.current.onChange(u.state.doc.toString());
            if (u.docChanged || u.selectionSet) {
              // Where the cursor is goes into the URL (#L12) and, with the scroll position, is kept for the next start.
              window.clearTimeout(posTimer);
              posTimer = window.setTimeout(() => rememberPosition(u.view, posKey), 300);
            }
          }),
          EditorView.domEventHandlers({
            scroll: (_e, v) => {
              setSelBar(null);
              window.clearTimeout(posTimer);
              posTimer = window.setTimeout(() => rememberPosition(v, posKey), 300);
            },
          }),
        ],
      }),
    });
    // For end-to-end checks (scripts/e2e.mjs, the Mac app's --automation): the view behind the editor element.
    (view.dom as HTMLElement & { cmEditorView?: EditorView }).cmEditorView = view;
    viewRef.current = view;
    if (reader?.annotations.length) {
      view.dispatch({ effects: setAnnotations.of({ list: reader.annotations, onAction: (id, act) => handlers.current.reader?.onAnnotationAction(id, act) }) });
    }
    const saved = readPosition(posKey);
    if (saved && (!focusLine || focusLine === saved.line) && saved.anchor <= view.state.doc.length && saved.head <= view.state.doc.length) {
      // Back where it was: same selection and scroll position.
      view.dispatch({ selection: { anchor: saved.anchor, head: saved.head } });
      requestAnimationFrame(() => {
        view.scrollDOM.scrollTop = saved.scrollTop;
        view.scrollDOM.scrollLeft = saved.scrollLeft;
      });
    } else if (focusLine && focusLine <= view.state.doc.lines) {
      const at = view.state.doc.line(focusLine).from;
      view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "center" }) });
    }
    // Opened with a click in the project tree: the tree keeps the keyboard (arrows, ⌘C, ⌘V), like in WebStorm.
    if (!document.activeElement?.closest("[role=tree]")) view.focus();
    return () => {
      window.clearTimeout(posTimer);
      viewRef.current = null;
      view.destroy();
    };
    // A new file, theme or wrap setting builds a new editor; the text is its starting point only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, path, lang, theme, wrap]);

  return (
    <div ref={wrapRef} className="relative flex min-h-0 flex-1 flex-col">
      <div ref={host} className="min-h-0 flex-1 overflow-hidden" />
      {selBar && reader ? (
        <FloatingSelectionToolbar
          barRef={barRef}
          selBar={selBar}
          isMobile={false}
          onExplain={reader.onExplain}
          onCopyLink={reader.onCopyLink}
          onDone={() => setSelBar(null)}
        />
      ) : null}
    </div>
  );
}
