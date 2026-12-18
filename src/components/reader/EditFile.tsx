import { lazy, Suspense, useEffect, useState } from "react";
import { Check, Eye, Loader2, Printer, Save, TriangleAlert } from "lucide-react";
import { printCode, printCurrent, usePrintable } from "@/lib/print";
import type { RepoSession } from "@/lib/session";
import { AppError } from "@/lib/errors";
import { modKey } from "@/lib/util/keys";
import { codeTheme, codeThemeStyle } from "@/lib/highlight/themes";
import { useSettings } from "@/lib/cache/settings";
import type { LineRange } from "@/lib/github/parseGithubUrl";
import { Button } from "../ui/button";
import { LanguageBadge } from "./LanguageBadge";

const CodeEditor = lazy(() => import("./CodeEditor"));
type EditorReaderProps = import("./CodeEditor").EditorReaderProps;

/**
 * Unsaved edits per file, with the file as it was on disk when editing began.
 * Kept in localStorage, so they survive closing the app or the tab.
 */
type Draft = { text: string; base: string };
const DRAFTS_KEY = "ci.drafts";
const drafts = (() => {
  try {
    return new Map<string, Draft>(Object.entries(JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? "{}") as Record<string, Draft>));
  } catch {
    return new Map<string, Draft>();
  }
})();
let draftsTimer = 0;
function storeDrafts() {
  window.clearTimeout(draftsTimer);
  draftsTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(Object.fromEntries(drafts)));
    } catch {
      /* full or unavailable */
    }
  }, 250);
}
const draftKey = (session: RepoSession, path: string) => `${session.key}|${path}`;

export function hasDraft(session: RepoSession, path: string): boolean {
  return drafts.has(draftKey(session, path));
}

/** A moved or renamed file (or the files of a moved folder) keeps its unsaved edits and its cursor. */
export function moveDrafts(session: RepoSession, from: string, to: string) {
  const under = (p: string) => p === from || p.startsWith(from + "/");
  const prefix = draftKey(session, "");
  for (const [k, d] of [...drafts]) {
    const p = k.slice(prefix.length);
    if (!k.startsWith(prefix) || !under(p)) continue;
    drafts.delete(k);
    drafts.set(prefix + to + p.slice(from.length), d);
  }
  storeDrafts();
  try {
    const cursor = `ci.cursor.${prefix}`;
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith(cursor) || !under(k.slice(cursor.length))) continue;
      localStorage.setItem(cursor + to + k.slice(cursor.length + from.length), localStorage.getItem(k)!);
      localStorage.removeItem(k);
    }
  } catch {
    /* unavailable */
  }
}

/** Leaving the page with unsaved edits asks first. */
function useWarnBeforeUnload(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);
}

/** Whether this session's files can be saved (local folders in Chrome and Edge). */
export function useCanEdit(session: RepoSession, enabled: boolean): boolean {
  const [can, setCan] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    session.canEdit().then((v) => alive && setCan(v));
    return () => {
      alive = false;
    };
  }, [session, enabled]);
  return enabled && can;
}

type SaveState = { kind: "idle" } | { kind: "saving" } | { kind: "saved" } | { kind: "conflict" } | { kind: "error"; message: string };

function SaveStatus({ state, dirty }: Readonly<{ state: SaveState; dirty: boolean }>) {
  if (state.kind === "saving") return <span className="inline-flex items-center gap-1.5"><Loader2 className="size-3 animate-spin" /> Saving…</span>;
  if (state.kind === "error") return <span className="text-danger">{state.message}</span>;
  if (dirty) return <span>Unsaved changes</span>;
  if (state.kind === "saved") return <span className="inline-flex items-center gap-1 text-accent"><Check className="size-3" /> Saved to disk</span>;
  return <span>Select code to explain it, right-click a name for its definition and usages, {modKey("B")} goes to a definition, {modKey("S")} saves</span>;
}

/**
 * A file in edit mode: a slim bar (language, status, Save, Done) above the
 * editor. Saving checks the file on disk first, so edits made elsewhere are
 * never overwritten without asking.
 */
export function EditFile({
  session,
  path,
  text,
  language,
  lang,
  focus,
  onPreview,
  onCommand,
  reader,
}: Readonly<{
  session: RepoSession;
  path: string;
  /** The file as last read from disk. */
  text: string;
  language: string;
  lang: string;
  /** Line from the URL (#L12): where the cursor starts. */
  focus?: LineRange;
  /** Markdown: back to the rendered view. */
  onPreview?: () => void;
  /** ⇧F6, ⌥F7, ⌃⌥H: the reader's rename and references on the name at line/col. */
  onCommand?: (cmd: "rename" | "references" | "callers", line: number, col: number, word: string) => void;
  /** Explanations, the selection toolbar and the symbol menu, as in the reader. */
  reader?: EditorReaderProps;
}>) {
  const settings = useSettings();
  const theme = codeTheme(settings.codeTheme);
  const key = draftKey(session, path);
  const [draft] = useState(() => drafts.get(key));
  const [initial] = useState(() => draft?.text ?? text);
  const [current, setCurrent] = useState(initial);
  const [saved, setSaved] = useState(draft?.base ?? text);
  // Edits kept from before, on a file that changed on disk since: say so at once.
  const [state, setState] = useState<SaveState>(() => (draft && draft.base !== text ? { kind: "conflict" } : { kind: "idle" }));
  const dirty = current !== saved;
  useWarnBeforeUnload(dirty);
  // A new version from disk (saved by another app or a coding agent): streamed into the editor
  // when there are no unsaved edits; with unsaved edits, the conflict bar offers both versions.
  const [generation, setGeneration] = useState(0);
  const [incoming, setIncoming] = useState<{ text: string; n: number } | undefined>();
  const [base, setBase] = useState(text);
  useEffect(() => {
    if (text === base) return;
    setBase(text);
    if (text === current) return setSaved(text);
    if (!dirty) {
      setSaved(text);
      setCurrent(text);
      setIncoming((i) => ({ text, n: (i?.n ?? 0) + 1 }));
    } else setState({ kind: "conflict" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);

  // ⌘P: the text as it is in the editor, unsaved edits included.
  usePrintable(() => printCode(path, current, lang));

  const change = (next: string) => {
    setCurrent(next);
    if (next === saved) drafts.delete(key);
    else drafts.set(key, { text: next, base: saved });
    storeDrafts();
    if (state.kind !== "saving" && state.kind !== "conflict") setState({ kind: "idle" });
  };

  const save = async (value: string, force = false) => {
    setState({ kind: "saving" });
    try {
      await session.saveFile(path, value, { force });
      drafts.delete(key);
      storeDrafts();
      setSaved(value);
      setState({ kind: "saved" });
    } catch (e) {
      if (e instanceof AppError && e.kind === "conflict") setState({ kind: "conflict" });
      else setState({ kind: "error", message: e instanceof Error ? e.message : "Could not save the file." });
    }
  };


  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-3 border-b border-border bg-surface pl-3 pr-1.5">
        <LanguageBadge label={language} semantic={false} />
        <p className="min-w-0 flex-1 truncate text-[12px] text-subtle-foreground">
          <SaveStatus state={state} dirty={dirty} />
        </p>
        {onPreview ? (
          <Button size="sm" variant="ghost" onClick={onPreview}>
            <Eye /> Preview
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" aria-label={`Print (${modKey("P")})`} title={`Print (${modKey("P")})`} onClick={() => printCurrent()}>
          <Printer />
        </Button>
        <Button size="sm" disabled={!dirty || state.kind === "saving"} onClick={() => save(current)}>
          <Save /> Save
        </Button>
      </div>
      {state.kind === "conflict" ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 border-b border-border bg-warn-soft px-3 py-1.5 text-[12.5px] text-foreground">
          <TriangleAlert className="size-3.5 text-warn" />
          <span className="flex-1">This file was changed on disk since you opened it.</span>
          <Button size="sm" variant="outline" onClick={() => save(current, true)}>
            Overwrite with my version
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={async () => {
              drafts.delete(key);
              storeDrafts();
              await session.refreshFile(path).catch(() => false);
              const theirs = (await session.loadFile(path).catch(() => null))?.text;
              if (theirs === undefined) return;
              setBase(theirs);
              setSaved(theirs);
              setCurrent(theirs);
              setState({ kind: "idle" });
              setGeneration((g) => g + 1);
            }}
          >
            Discard mine, load theirs
          </Button>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col" style={{ ...codeThemeStyle(theme), "--code-size": `${settings.codeSize}px` } as React.CSSProperties}>
        <Suspense
          fallback={
            <p className="flex items-center gap-2 p-4 text-[12.5px] text-subtle-foreground">
              <Loader2 className="size-3.5 animate-spin" /> Opening the editor…
            </p>
          }
        >
          <CodeEditor key={generation} session={session} path={path} text={current} lang={lang} theme={theme.shiki} wrap={settings.softWrap} focusLine={focus?.start} incoming={incoming} reader={reader} onChange={change} onSave={(v) => save(v)} onCommand={onCommand} />
        </Suspense>
      </div>
    </>
  );
}
