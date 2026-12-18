import type { Decl, DeclKind, FileIndex } from "./types";
import type { SemanticIndex, SymbolLocation } from "./semanticIndex";
import { nameSpaceOf, type SemanticLanguage } from "./registry";

/**
 * IntelliSense for the editor, from the semantic index: names in scope for
 * completion, and what a name refers to for hover and go to definition. The
 * index describes the file as last saved; while typing, lines shift a little,
 * so lookups fall back to names where positions no longer match.
 */

export interface ScopeCompletion {
  name: string;
  kind: DeclKind | "keyword" | "text";
  /** Where it comes from: "local", the file name, or the declaring class. */
  detail?: string;
  signature?: string;
  /** Higher sorts first among equally good matches. */
  boost: number;
}

const KEYWORDS: Partial<Record<SemanticLanguage, string>> & Record<string, string> = {
  go: "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false iota append cap close copy delete len make new panic print println recover string int int64 int32 uint uint64 byte rune bool float64 float32 error any",
  php: "abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enum extends final finally fn for foreach function global if implements include include_once instanceof insteadof interface isset list match namespace new null or print private protected public readonly require require_once return static switch throw trait try unset use var while yield true false self parent mixed void never int float string bool iterable object",
  ecmascript: "async await break case catch class const continue debugger default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield interface type enum implements private protected public readonly abstract as keyof declare namespace satisfies string number boolean unknown never any console Promise Array Object Map Set JSON Math Error",
  python: "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield self print len range str int float list dict set tuple bool isinstance super open enumerate zip",
  java: "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new null package private protected public return short static super switch synchronized this throw throws transient try var void volatile while record true false String Object List Map Integer",
  csharp: "abstract as async await base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach get if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly record ref return sealed set short static string struct switch this throw true try typeof uint ulong using var virtual void while yield",
  ruby: "BEGIN END alias and begin break case class def defined? do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield attr_reader attr_accessor require puts",
  rust: "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while Some None Ok Err Option Result String Vec Box println format",
  "c-family": "auto break case char const continue default do double else enum extern float for goto if inline int long register return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false nullptr class namespace template typename public private protected virtual override new delete this using std include define",
  scala: "abstract case catch class def do else extends false final finally for forSome if implicit import lazy match new null object override package private protected return sealed super this throw trait try true type val var while with yield given using enum then",
  elixir: "after and catch cond def defp defmodule defstruct do else end false fn for if import in nil not or quote receive require rescue true try unless unquote use when with alias",
  kotlin: "as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while by catch constructor data enum final finally get import init internal lateinit open override private protected public sealed set suspend companion",
};

const MEMBER_KINDS = new Set<DeclKind>(["method", "field", "property", "const", "function"]);
const CLASS_KINDS = new Set<DeclKind>(["class", "interface", "trait", "enum", "type"]);
const FUNCTION_KINDS = new Set<DeclKind>(["function", "method"]);

export function keywordsFor(language: string): string[] {
  return (KEYWORDS[nameSpaceOf(language)] ?? "").split(" ").filter(Boolean);
}

interface TopTable {
  generation: number;
  /** Name space -> top-level declarations, one per name and kind. */
  byNs: Map<string, { decl: Decl; path: string }[]>;
}
const topTables = new WeakMap<SemanticIndex, TopTable>();

function topTable(index: SemanticIndex): TopTable {
  const cached = topTables.get(index);
  if (cached?.generation === index.generation) return cached;
  const t: TopTable = { generation: index.generation, byNs: new Map() };
  const seen = new Set<string>();
  for (const path of index.paths()) {
    const fi = index.get(path)!;
    const ns = nameSpaceOf(fi.language);
    let list = t.byNs.get(ns);
    if (!list) t.byNs.set(ns, (list = []));
    for (const d of fi.decls) {
      if (d.scope !== "top") continue;
      const k = `${ns}\0${d.name}\0${d.kind}`;
      if (seen.has(k)) continue;
      seen.add(k);
      list.push({ decl: d, path });
    }
  }
  topTables.set(index, t);
  return t;
}

const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** The innermost function or method around `line`. */
function enclosingFunction(fi: FileIndex, line: number) {
  return fi.blocks
    .filter((b) => (b.kind === "function" || b.kind === "method") && b.startLine <= line && line <= b.endLine)
    .sort((a, b) => b.startLine - a.startLine)[0];
}

function enclosingClass(fi: FileIndex, line: number): Decl | undefined {
  return fi.decls
    .filter((d) => CLASS_KINDS.has(d.kind) && d.startLine <= line && line <= d.endLine)
    .sort((a, b) => b.startLine - a.startLine)[0];
}

/**
 * Names that can be typed at `line` of `path`, for a word starting with
 * `prefix`: locals and parameters of the current function, members of the
 * current class, declarations of this file and of the whole project, the
 * language's keywords, and words of the text being edited. The editor ranks
 * and filters them further as the user types.
 */
export function scopeCompletions(index: SemanticIndex, path: string, language: string, line: number, prefix: string, text = ""): ScopeCompletion[] {
  const want = prefix.replace(/^\$/, "").toLowerCase();
  // The first letter narrows the project list; the editor's fuzzy match does the rest.
  const first = want.slice(0, 1);
  const matches = (name: string) => !first || name.replace(/^\$/, "").toLowerCase().startsWith(first);
  const out: ScopeCompletion[] = [];
  const seen = new Set<string>();
  const add = (c: ScopeCompletion) => {
    // The word being typed is in the text too: not a suggestion of its own.
    if (seen.has(c.name) || !matches(c.name) || (c.kind === "text" && c.name === prefix)) return;
    seen.add(c.name);
    out.push(c);
  };

  const fi = index.get(path);
  if (fi) {
    const fn = enclosingFunction(fi, line);
    for (const d of fi.decls) {
      if (d.scope !== "local") continue;
      const inside = fn ? d.startLine >= fn.startLine && d.startLine <= fn.endLine : true;
      if (inside && d.startLine <= line) add({ name: d.name, kind: d.kind, detail: d.kind === "param" ? "parameter" : "local", signature: d.typeRef, boost: 4 });
    }
    const cls = enclosingClass(fi, line);
    if (cls) {
      for (const d of fi.decls) {
        if (d.scope === "member" && d.container === cls.name && MEMBER_KINDS.has(d.kind)) add({ name: d.name, kind: d.kind, detail: cls.name, signature: d.signature, boost: 3 });
      }
    }
    for (const d of fi.decls) if (d.scope === "top") add({ name: d.name, kind: d.kind, detail: "this file", signature: d.signature, boost: 3 });
    let n = 0;
    for (const { decl, path: p } of topTable(index).byNs.get(nameSpaceOf(fi.language)) ?? []) {
      if (n > 400) break;
      if (!matches(decl.name)) continue;
      add({ name: decl.name, kind: decl.kind, detail: baseName(p), signature: decl.signature, boost: CLASS_KINDS.has(decl.kind) ? 2 : 1 });
      n++;
    }
  }
  for (const k of keywordsFor(fi?.language ?? language)) add({ name: k, kind: "keyword", boost: 0 });
  for (const w of wordsOf(text)) add({ name: w, kind: "text", boost: -1 });
  return out;
}

/** Distinct identifiers of 3+ characters in `text` (at most 2000). */
export function wordsOf(text: string): string[] {
  const words = new Set<string>();
  for (const m of text.matchAll(/\$?[A-Za-z_][\w]{2,}/g)) {
    words.add(m[0]);
    if (words.size >= 2000) break;
  }
  return [...words];
}

/** The identifier around `col` of `lineText` (PHP's `$` included). */
export function wordAt(lineText: string, col: number): { word: string; from: number; to: number } | null {
  let from = col;
  let to = col;
  while (from > 0 && /\w/.test(lineText[from - 1])) from--;
  while (to < lineText.length && /\w/.test(lineText[to])) to++;
  if (from > 0 && lineText[from - 1] === "$") from--;
  const word = lineText.slice(from, to);
  return /^\$?[A-Za-z_]\w*$/.test(word) ? { word, from, to } : null;
}

export interface SymbolInfo {
  name: string;
  kind?: DeclKind;
  signature?: string;
  /** Where it is declared. */
  defs: SymbolLocation[];
  /** Matched by name only, not by position and scopes. */
  byName: boolean;
}

/** The declaration behind a location, for its signature. */
function declOf(index: SemanticIndex, loc: SymbolLocation): Decl | undefined {
  return index.get(loc.path)?.decls.find((d) => d.span.line === loc.line && d.name === loc.name);
}

/**
 * What `word` at `line`/`col` of `path` refers to. When the index still
 * matches the text there (the word sits where the index has an occurrence),
 * the exact resolution is used; otherwise declarations with that name: a
 * local one above the cursor first, then the project's.
 */
export function symbolAt(index: SemanticIndex, path: string, line: number, col: number, word: string): SymbolInfo | null {
  const hit = index.occurrenceAt(path, line, col);
  if (hit && hit.occ.name === word) {
    const r = index.resolveOccurrence(path, hit.index);
    const defs = r.status === "resolved" ? r.defs : r.status === "candidates" ? r.candidates : [];
    if (defs.length) {
      const d = declOf(index, defs[0]);
      return { name: word, kind: d?.kind ?? defs[0].kind, signature: d?.signature, defs, byName: r.status !== "resolved" || r.precision === "name" };
    }
  }
  const fi = index.get(path);
  if (fi) {
    const fn = enclosingFunction(fi, line);
    const local = fi.decls
      .filter((d) => d.name === word && d.span.line <= line && (d.scope !== "local" || !fn || (d.startLine >= fn.startLine && d.startLine <= fn.endLine)))
      .sort((a, b) => (a.scope === "local" ? 0 : 1) - (b.scope === "local" ? 0 : 1) || b.span.line - a.span.line)[0];
    if (local) {
      return {
        name: word,
        kind: local.kind,
        signature: local.signature ?? local.typeRef,
        defs: [{ path, line: local.span.line, col: local.span.col, endCol: local.span.endCol, name: word, kind: local.kind }],
        byName: true,
      };
    }
  }
  const bare = word.replace(/^\$/, "");
  const defs = index.searchSymbols(bare, 50).filter((l) => l.name.replace(/^\$/, "") === bare);
  if (!defs.length) return null;
  // Types and functions before members, the current language first.
  const ns = fi ? nameSpaceOf(fi.language) : null;
  const sameNs = (l: SymbolLocation) => (ns && index.get(l.path) && nameSpaceOf(index.get(l.path)!.language) === ns ? 0 : 1);
  const rank = (l: SymbolLocation) => (l.kind && (CLASS_KINDS.has(l.kind) || FUNCTION_KINDS.has(l.kind)) ? 0 : 1);
  defs.sort((a, b) => sameNs(a) - sameNs(b) || rank(a) - rank(b));
  const d = declOf(index, defs[0]);
  return { name: word, kind: d?.kind ?? defs[0].kind, signature: d?.signature, defs, byName: true };
}
