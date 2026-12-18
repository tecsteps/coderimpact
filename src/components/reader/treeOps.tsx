import { useCallback, useEffect, useRef, useState } from "react";
import { ContextMenu as CM } from "radix-ui";
import { AppWindow, ChevronRight, ClipboardPaste, Copy, CopyPlus, FileInput, FilePlus, FolderPlus, FolderSearch, Link2, Loader2, PencilLine, Scissors, Trash2, Undo2 } from "lucide-react";
import type { RepoSession } from "@/lib/session";
import type { TreeEntry } from "@/lib/github/tree";
import { FileOps, followPath } from "@/lib/local/fileOps";
import { getProject, outsideFiles, type ClipboardState, type TransferSource } from "@/lib/local/projects";
import { IS_NATIVE, nativeCall } from "@/lib/native";
import { IS_MAC } from "@/lib/util/keys";
import { cn } from "@/lib/utils";
import { moveDrafts } from "./EditFile";
import { TransferDialog, type Clash, type ClashChoice } from "./TransferDialog";

const parentPath = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
/** The folders from the top down to `path` (itself included). */
const chain = (path: string) => path.split("/").map((_, i, a) => a.slice(0, i + 1).join("/"));
/** “name”, or “3 items”. */
const what = (names: string[]) => (names.length === 1 ? `“${baseName(names[0])}”` : `${names.length} items`);

/** Files dragged or copied in a tree, for other windows and tabs: JSON of Carried. */
export const TREE_TYPE = "application/x-coderimpact-paths";
interface Carried {
  project: string;
  paths: string[];
  cut: boolean;
}

/** Browsers: what was copied in a tree of this tab. The Mac app uses the system pasteboard only. */
let clip: Carried | null = null;

/** What ⌘Z in the tree takes back, per project, latest last. */
interface Undoable {
  label: string;
  moves: [string, string][];
  created: string[];
  run: () => Promise<void>;
}
const undoStacks = new Map<string, Undoable[]>();

export interface Notice {
  text: string;
  tone: "info" | "error";
  busy?: boolean;
  undo?: boolean;
  onStop?: () => void;
}

/** The tree view, as the operations need it. */
export interface TreeView {
  /** Puts the keyboard on a row (once it is there). */
  focus: (path: string) => void;
  /** The rows from top to bottom. */
  order: () => string[];
}

/**
 * File operations of the project tree for local folders that can be saved,
 * with WebStorm's keys: ⌘C, ⌘X, ⌘V (⌥⌘V moves), ⌘Z, ⌫ (delete), ⇧F6 (rename
 * in place), F5 (copy into the same folder), drag and drop (⌥ copies; files
 * from other apps too), a context menu. Copy, cut, paste and drops all run as
 * one kind of transfer: plan, ask about names that exist, run, report, undo.
 */
export function useTreeOps({
  session,
  currentPath,
  onOpen,
  onExpand,
  view,
}: Readonly<{
  session: RepoSession;
  currentPath: string;
  onOpen: (path: string, kind: "blob" | "tree") => void;
  /** Opens these folders in the tree (loading them first). */
  onExpand: (dirs: string[]) => Promise<void>;
  view: React.RefObject<TreeView | null>;
}>) {
  const project = session.repo.commitSha;
  const [ops, setOps] = useState<FileOps | null>(null);
  useEffect(() => {
    let alive = true;
    FileOps.for(session).then((o) => alive && setOps(o));
    return () => {
      alive = false;
    };
  }, [session]);
  // Transfers take a moment; what is open by then counts.
  const openPath = useRef(currentPath);
  openPath.current = currentPath;

  const [selected, setSelected] = useState<string[]>([]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<TreeEntry | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [clash, setClash] = useState<Clash | null>(null);
  const [cut, setCut] = useState<string[]>([]);
  const undos = undoStacks.get(project) ?? [];

  useEffect(() => {
    if (!notice || notice.busy) return;
    const t = window.setTimeout(() => setNotice(null), notice.tone === "error" ? 15_000 : 7000);
    return () => window.clearTimeout(t);
  }, [notice]);

  // Cut files stay dimmed only as long as they are what a paste would move.
  useEffect(() => {
    const clipboard = ops?.clipboard;
    if (!clipboard || !cut.length) return;
    const check = () =>
      window.setTimeout(async () => {
        const s = await clipboard.state().catch(() => null);
        if (s && !s.cut) setCut([]);
      }, 80);
    window.addEventListener("focus", check);
    document.addEventListener("copy", check);
    return () => {
      window.removeEventListener("focus", check);
      document.removeEventListener("copy", check);
    };
  }, [ops, cut]);

  /** The clipboard when the menu opens: whether Paste does something, and with how many files. */
  const [pasteable, setPasteable] = useState<ClipboardState | null>(null);
  /** Open With (Mac app): the apps for the entry the menu is open on. */
  const [apps, setApps] = useState<{ name: string; path: string; icon: string; isDefault: boolean }[] | null>(null);
  useEffect(() => {
    setApps(null);
    if (!IS_NATIVE || !menuFor) return;
    let alive = true;
    (async () => {
      const p = await getProject(project);
      if (!p?.nativePath) return;
      const list = await nativeCall<{ name: string; path: string; icon: string; isDefault: boolean }[]>("appsFor", { root: p.nativePath, path: menuFor.path }).catch(() => []);
      if (alive) setApps(list);
    })();
    return () => {
      alive = false;
    };
  }, [menuFor, project]);

  /** New File / New Folder: where the name field shows. */
  const [creating, setCreating] = useState<{ dir: string; kind: "file" | "dir" } | null>(null);

  /** Paths an action applies to: the selection when `e` is part of it, else `e` alone. */
  const targets = (e: TreeEntry) => (selected.includes(e.path) && selected.length > 1 ? selected : [e.path]);
  const dirFor = (e: TreeEntry | null) => (!e ? "" : e.type === "tree" ? e.path : parentPath(e.path));
  const shown = (dir: string) => (dir ? `“${dir}”` : "the top folder");

  /** Keeps the open file in view, with its unsaved edits, after it (or a folder above it) was renamed or moved. */
  const follow = (moves: [string, string][]) => {
    for (const [from, to] of moves) moveDrafts(session, from, to);
    for (const [from, to] of moves) {
      const next = followPath(openPath.current, from, to);
      if (next !== openPath.current) return onOpen(next, "blob");
    }
  };

  const run = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      setNotice({ tone: "error", text: (e instanceof Error ? e.message : String(e)).replace(/^io: /, "") });
    }
  };

  const openWith = (e: TreeEntry, app: string) =>
    run(async () => {
      const p = await getProject(project);
      if (p?.nativePath) await nativeCall("openWith", { root: p.nativePath, path: e.path, app });
    });

  const remember = (u: Undoable) => {
    undoStacks.set(project, [...(undoStacks.get(project) ?? []), u].slice(-30));
  };

  /** The open file is gone (deleted, or its copy was taken back): its folder shows instead. */
  const leave = (gone: string[]) => {
    const hit = gone.find((p) => openPath.current === p || openPath.current.startsWith(p + "/"));
    if (hit) onOpen(parentPath(hit), "tree");
  };

  const undo = () =>
    run(async () => {
      const u = undoStacks.get(project)?.pop();
      if (!u) return setNotice({ tone: "info", text: "Nothing to undo in the project tree." });
      setNotice({ tone: "info", text: `Undoing: ${u.label}…`, busy: true });
      await u.run();
      const back = u.moves.map(([from, to]): [string, string] => [to, from]);
      follow(back);
      leave(u.created.filter((p) => !u.moves.some(([, to]) => to === p)));
      setSelected(back.map(([, to]) => to));
      if (back.length) view.current?.focus(back[0][1]);
      setNotice({ tone: "info", text: `Undone: ${u.label}.` });
    });

  /** Copies or moves files into `dir`; true when it ran. */
  const transfer = async (source: TransferSource, into: string, move: boolean, isPaste: boolean): Promise<boolean> => {
    if (!ops) return false;
    let dir = into;
    let plan = await ops.plan(source, dir, move);
    // A folder pasted while it is selected itself: next to it, not inside it.
    if (isPaste && dir && plan.items.some((it) => it.from === dir)) {
      dir = parentPath(dir);
      plan = await ops.plan(source, dir, move);
    }
    const { items } = plan;
    if (!items.length) {
      setNotice({ tone: "info", text: isPaste ? "There are no files to paste." : "That drop holds no files." });
      return false;
    }
    if (move && items.every((it) => it.sameFolder)) {
      setNotice({ tone: "info", text: `${what(items.map((it) => it.name))} ${items.length === 1 ? "is" : "are"} already in ${shown(dir)}.` });
      return true;
    }
    const choices = new Map<number, ClashChoice>();
    const clashes = items.flatMap((it, i) => (it.conflict && !it.problem ? [i] : []));
    for (const [n, i] of clashes.entries()) {
      const it = items[i];
      const a = await new Promise<Parameters<Clash["answer"]>[0]>((answer) =>
        setClash({ name: it.name, isDir: it.isDir, where: shown(dir), canReplace: !!it.canReplace, more: clashes.length - n - 1, answer }),
      );
      setClash(null);
      if (!a) {
        setNotice({ tone: "info", text: `Cancelled. Nothing was ${move ? "moved" : "copied"}.` });
        return false;
      }
      for (const j of a.all ? clashes.slice(n) : [i]) choices.set(j, a.choice === "replace" && !items[j].canReplace ? "keep" : a.choice);
      if (a.all) break;
    }
    let stop = false;
    const verb = move ? "Moving" : "Copying";
    // Quick transfers show only their result.
    let progress = `${verb} ${what(items.map((it) => it.name))}…`;
    let slow = false;
    const show = () => setNotice({ tone: "info", text: progress, busy: true, onStop: items.length > 1 ? () => (stop = true) : undefined });
    const timer = window.setTimeout(() => {
      slow = true;
      show();
    }, 250);
    const r = await ops
      .transfer(plan, dir, move, (i) => choices.get(i) ?? "keep", (done, total) => {
        if (total > 1) progress = `${verb} ${done + 1} of ${total}…`;
        if (slow) show();
        return !stop;
      })
      .finally(() => window.clearTimeout(timer));

    const skipped = [...choices.values()].filter((c) => c === "skip").length;
    const label = `${move ? "Moved" : "Copied"} ${what(r.created)} to ${shown(dir)}`;
    if (r.undo) remember({ label: label[0].toLowerCase() + label.slice(1), moves: r.moves, created: r.created, run: r.undo });
    if (r.created.length) {
      await onExpand(dir ? chain(dir) : []);
      setSelected(r.created);
      view.current?.focus(r.created[0]);
      follow(r.moves);
    }
    const parts = [
      r.created.length ? `${label}.` : "",
      r.replaced.length ? `${r.replaced.length} replaced.` : "",
      skipped ? `${skipped} skipped.` : "",
      r.stopped ? "Stopped; the rest was left as it is." : "",
      ...r.problems.slice(0, 3),
      r.problems.length > 3 ? `And ${r.problems.length - 3} more problems.` : "",
    ];
    setNotice({ tone: r.problems.length ? "error" : "info", text: parts.filter(Boolean).join(" ") || `Nothing was ${move ? "moved" : "copied"}.`, undo: !!r.undo });
    return true;
  };

  /** Copy or cut. In browsers `data` (of the copy event) carries the files to other tabs. */
  const copy = (e: TreeEntry, isCut: boolean, data?: DataTransfer | null) => {
    const paths = targets(e);
    if (!ops) return;
    if (!ops.clipboard) {
      clip = { project, paths, cut: isCut };
      data?.setData(TREE_TYPE, JSON.stringify(clip));
      data?.setData("text/plain", paths.join("\n"));
    }
    void run(async () => {
      await ops.clipboard?.write(paths, isCut);
      setCut(isCut ? paths : []);
      const paste = IS_MAC ? "⌘V" : "Ctrl+V";
      setNotice({
        tone: "info",
        text: isCut ? `Cut ${what(paths)}. Paste (${paste}) to move ${paths.length === 1 ? "it" : "them"}, Esc to cancel.` : `Copied ${what(paths)}. Paste with ${paste}${IS_NATIVE ? ", here or in Finder" : ""}.`,
      });
    });
  };

  /** Paste. In browsers `data` (of the paste event) has files of other apps and tabs; the menu only knows this tab's. */
  const paste = (e: TreeEntry | null, opts: { data?: DataTransfer | null; move?: boolean } = {}) => {
    const dir = dirFor(e);
    // Read now: an event's data is gone after the first await.
    const carried = opts.data?.getData(TREE_TYPE);
    const outside = opts.data && !carried ? outsideFiles(opts.data) : null;
    void run(async () => {
      if (!ops) return;
      if (ops.clipboard) {
        const state = await ops.clipboard.state();
        if (!state.files && !state.image) return setNotice({ tone: "info", text: "There are no files to paste. Copy files here or in Finder first." });
        const done = await transfer({ kind: "clipboard" }, dir, state.cut || !!opts.move, true);
        if (done && (state.cut || opts.move)) {
          await ops.clipboard.clear(state.count);
          setCut([]);
        }
        return;
      }
      if (outside && outside.files.length) return void (await transfer({ kind: "outside", files: outside, dropped: false }, dir, false, true));
      const from = carried ? (JSON.parse(carried) as Carried) : opts.data ? null : clip;
      if (!from) return setNotice({ tone: "info", text: opts.data ? "There are no files to paste." : "There are no files to paste. For files copied in another app, click here and press Ctrl+V." });
      const done = await transfer({ kind: "paths", project: from.project, paths: from.paths }, dir, from.cut || !!opts.move, true);
      if (done && (from.cut || opts.move)) {
        clip = null;
        setCut([]);
      }
    });
  };

  const duplicate = (e: TreeEntry) => void run(async () => void (await transfer({ kind: "paths", paths: targets(e) }, parentPath(e.path), false, false)));

  const cancelCut = () => {
    if (!cut.length) return false;
    setCut([]);
    setNotice({ tone: "info", text: "Cut cancelled. The files stay where they are." });
    clip = null;
    void ops?.clipboard?.state().then((s) => (s.cut ? ops.clipboard?.clear(s.count) : undefined));
    return true;
  };

  const remove = (e: TreeEntry) =>
    run(async () => {
      if (!ops) return;
      const paths = targets(e);
      const ok = window.confirm(IS_NATIVE ? `Move ${what(paths)} to the Trash?` : `Delete ${what(paths)}? This cannot be undone.`);
      if (!ok) return;
      // The row after the deleted ones gets the keyboard, else the one before.
      const gone = (p: string) => paths.some((d) => p === d || p.startsWith(d + "/"));
      const order = view.current?.order() ?? [];
      const last = order.findLastIndex(gone);
      const next = order.slice(last + 1).find((p) => !gone(p)) ?? order.slice(0, Math.max(last, 0)).findLast((p) => !gone(p));
      const r = await ops.remove(paths);
      const label = `${IS_NATIVE ? "moved" : "deleted"} ${what(r.removed)}${IS_NATIVE ? " to the Trash" : ""}`;
      if (r.undo && r.removed.length) remember({ label, moves: [], created: [], run: r.undo });
      setSelected(next ? [next] : []);
      if (next) view.current?.focus(next);
      leave(r.removed);
      setNotice({
        tone: r.problems.length ? "error" : "info",
        text: [r.removed.length ? `${label[0].toUpperCase()}${label.slice(1)}.` : "", ...r.problems].filter(Boolean).join(" "),
        undo: !!r.undo && r.removed.length > 0,
      });
    });

  const commitRename = (path: string, name: string) =>
    run(async () => {
      setRenaming(null);
      if (!ops || !name.trim() || name === baseName(path)) return view.current?.focus(path);
      const next = await ops.rename(path, name.trim());
      setSelected([next]);
      view.current?.focus(next);
      follow([[path, next]]);
    });

  const startCreate = (e: TreeEntry | null, kind: "file" | "dir") => {
    const dir = dirFor(e);
    if (dir) void onExpand(chain(dir));
    setRenaming(null);
    setCreating({ dir, kind });
  };

  const commitCreate = (name: string) =>
    run(async () => {
      const c = creating;
      setCreating(null);
      if (!ops || !c || !name.trim()) return;
      const path = await ops.create(c.dir, name, c.kind);
      setSelected([path]);
      if (c.kind === "file") {
        void onExpand(chain(parentPath(path)).filter(Boolean));
        onOpen(path, "blob");
      } else void onExpand(chain(path));
    });

  const revealInFinder = (e: TreeEntry) =>
    run(async () => {
      const p = await getProject(project);
      if (p?.nativePath) await nativeCall("reveal", { root: p.nativePath, path: e.path });
    });

  const copyPath = (e: TreeEntry) =>
    run(async () => {
      const text = targets(e).join("\n");
      if (IS_NATIVE) await nativeCall("clipboardText", { text });
      else await navigator.clipboard.writeText(text);
      setCut([]);
      setNotice({ tone: "info", text: `Copied the path of ${what(targets(e))}.` });
    });

  /** WebStorm's keys on a focused row; true when handled. */
  const key = (ev: React.KeyboardEvent, e: TreeEntry): boolean => {
    if (!ops || renaming) return false;
    const mod = IS_MAC ? ev.metaKey : ev.ctrlKey;
    // With ⌥ the key is another character (√), so letters go by their place on the keyboard too.
    const is = (letter: string) => ev.key.toLowerCase() === letter || ev.code === `Key${letter.toUpperCase()}`;
    const act = (fn: () => unknown) => {
      ev.preventDefault();
      fn();
      return true;
    };
    if (mod && ev.shiftKey && is("c")) return act(() => copyPath(e));
    if (mod && ev.altKey && is("v")) return act(() => paste(e, { move: true }));
    // In browsers these come as copy, cut and paste events, which carry the data.
    if (IS_NATIVE && mod && !ev.shiftKey && !ev.altKey) {
      if (is("c")) return act(() => copy(e, false));
      if (is("x")) return act(() => copy(e, true));
      if (is("v")) return act(() => paste(e));
    }
    if (mod && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === "z") return act(undo);
    if (ev.key === "Backspace" || ev.key === "Delete") return act(() => remove(e));
    if (ev.key === "F6" && ev.shiftKey) return act(() => setRenaming(e.path));
    if (ev.key === "F5" && !ev.shiftKey) return act(() => duplicate(e));
    if (ev.key === "Escape" && cut.length) return act(cancelCut);
    return false;
  };

  /** Rows dropped in this tree: move, or copy with ⌥ (Ctrl elsewhere). */
  const dropRows = (paths: string[], dir: string, copying: boolean) => void run(async () => void (await transfer({ kind: "paths", paths }, dir, !copying, false)));

  /** Files dropped from Finder, another app, or a tree in another window: always copied. */
  const dropOutside = (data: DataTransfer, dir: string) => {
    const carried = data.getData(TREE_TYPE);
    const files = outsideFiles(data);
    void run(async () => {
      if (carried) {
        const from = JSON.parse(carried) as Carried;
        await transfer({ kind: "paths", project: from.project, paths: from.paths }, dir, false, false);
      } else await transfer({ kind: "outside", files, dropped: true }, dir, false, false);
    });
  };

  // Edit > Copy, Cut and Paste with the mouse: WebKit enables them when these are handled.
  const clipRef = useRef<HTMLElement | null>(null);
  const clipArea = useCallback((el: HTMLElement | null) => {
    clipRef.current = el;
  }, []);
  useEffect(() => {
    const enable = (ev: Event) => {
      if (ops && ev.target instanceof Node && clipRef.current?.contains(ev.target) && !(ev.target instanceof HTMLInputElement)) ev.preventDefault();
    };
    const names = ["beforecopy", "beforecut", "beforepaste"];
    names.forEach((n) => document.addEventListener(n, enable));
    return () => names.forEach((n) => document.removeEventListener(n, enable));
  }, [ops]);
  /** Copy, cut and paste events on the tree; `focused` is the row with the keyboard. */
  const clipboardProps = (focused: () => TreeEntry | null) => {
    const on = (fn: (ev: React.ClipboardEvent) => void) => (ev: React.ClipboardEvent) => {
      if (!ops || ev.target instanceof HTMLInputElement) return;
      ev.preventDefault();
      fn(ev);
    };
    const copyFocused = (ev: React.ClipboardEvent, isCut: boolean) => {
      const e = focused();
      if (e) copy(e, isCut, ev.clipboardData);
    };
    return {
      onCopy: on((ev) => copyFocused(ev, false)),
      onCut: on((ev) => copyFocused(ev, true)),
      onPaste: on((ev) => paste(focused(), { data: IS_NATIVE ? null : ev.clipboardData })),
    };
  };
  /** Copy and Cut in the menu: in browsers through a copy event, so other tabs get the files too. */
  const copyFromMenu = (e: TreeEntry, isCut: boolean) => {
    if (IS_NATIVE) return copy(e, isCut);
    let seen = false;
    const onCopy = (ev: ClipboardEvent) => {
      seen = true;
      ev.preventDefault();
      ev.stopPropagation();
      copy(e, isCut, ev.clipboardData);
    };
    document.addEventListener("copy", onCopy, { capture: true });
    document.execCommand("copy");
    document.removeEventListener("copy", onCopy, { capture: true });
    if (!seen) copy(e, isCut);
  };

  const many = menuFor && targets(menuFor).length > 1 ? ` ${targets(menuFor).length} items` : "";
  const pasteItem = (
    <Item
      icon={ClipboardPaste}
      label={pasteable && pasteable.files > 1 ? `Paste ${pasteable.files} items` : pasteable?.image ? "Paste picture" : "Paste"}
      keys={IS_MAC ? "⌘V" : "Ctrl+V"}
      disabled={IS_NATIVE && !!pasteable && !pasteable.files && !pasteable.image}
      onSelect={() => paste(menuFor)}
    />
  );
  const undoItem = undos.length ? <Item icon={Undo2} label={`Undo: ${undos.at(-1)!.label}`} keys={IS_MAC ? "⌘Z" : "Ctrl+Z"} onSelect={undo} /> : null;

  const menu = (children: React.ReactNode) =>
    ops ? (
      <CM.Root>
        <CM.Trigger asChild>{children}</CM.Trigger>
        <CM.Portal>
          <CM.Content
            // The keyboard goes back to the row, unless the name field of Rename / New File takes it.
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              if (menuFor && !document.activeElement?.closest("input, [role=dialog]") && !renaming && !creating) view.current?.focus(menuFor.path);
            }}
            className="z-50 min-w-56 rounded-lg border border-border bg-surface p-1 text-foreground shadow-pop outline-none">
            <Item icon={FilePlus} label="New File…" onSelect={() => startCreate(menuFor, "file")} />
            <Item icon={FolderPlus} label="New Folder…" onSelect={() => startCreate(menuFor, "dir")} />
            <Sep />
            {menuFor ? (
              <>
                {menuFor.type === "blob" ? <Item icon={FileInput} label="Open" onSelect={() => onOpen(menuFor.path, "blob")} /> : null}
                {IS_NATIVE ? (
                  <CM.Sub>
                    <CM.SubTrigger className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px] outline-none select-none data-[highlighted]:bg-surface-2 data-[state=open]:bg-surface-2">
                      <AppWindow className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="flex-1">Open With</span>
                      <ChevronRight className="size-3.5 text-subtle-foreground" />
                    </CM.SubTrigger>
                    <CM.Portal>
                      <CM.SubContent sideOffset={4} className="z-50 max-h-[70vh] min-w-56 overflow-y-auto rounded-lg border border-border bg-surface p-1 text-foreground shadow-pop outline-none">
                        {apps === null ? (
                          <div className="flex h-8 items-center gap-2 px-2 text-[13px] text-subtle-foreground">
                            <Loader2 className="size-3.5 animate-spin" /> Looking for apps…
                          </div>
                        ) : (
                          apps.map((a, i) => (
                            <div key={a.path}>
                              <CM.Item
                                onSelect={() => openWith(menuFor, a.path)}
                                className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px] outline-none select-none data-[highlighted]:bg-surface-2"
                              >
                                <img src={a.icon} alt="" className="size-4 shrink-0" />
                                <span className="flex-1 truncate">{a.name}</span>
                                {a.isDefault ? <span className="text-[11.5px] text-subtle-foreground">default</span> : null}
                              </CM.Item>
                              {a.isDefault && i === 0 && apps.length > 1 ? <Sep /> : null}
                            </div>
                          ))
                        )}
                        <Sep />
                        <Item icon={AppWindow} label="Other…" onSelect={() => openWith(menuFor, "")} />
                      </CM.SubContent>
                    </CM.Portal>
                  </CM.Sub>
                ) : null}
                <Item icon={PencilLine} label="Rename…" keys="⇧F6" onSelect={() => setRenaming(menuFor.path)} />
                <Sep />
                <Item icon={Scissors} label={`Cut${many}`} keys={IS_MAC ? "⌘X" : "Ctrl+X"} onSelect={() => copyFromMenu(menuFor, true)} />
                <Item icon={Copy} label={`Copy${many}`} keys={IS_MAC ? "⌘C" : "Ctrl+C"} onSelect={() => copyFromMenu(menuFor, false)} />
                {pasteItem}
                <Item icon={CopyPlus} label={`Duplicate${many}`} keys="F5" onSelect={() => duplicate(menuFor)} />
                <Item icon={Link2} label="Copy Path" keys={IS_MAC ? "⇧⌘C" : "Ctrl+Shift+C"} onSelect={() => copyPath(menuFor)} />
                {IS_NATIVE ? <Item icon={FolderSearch} label="Reveal in Finder" onSelect={() => revealInFinder(menuFor)} /> : null}
                {undoItem}
                <Sep />
                <Item icon={Trash2} label={IS_NATIVE ? `Move${many} to Trash` : `Delete${many}…`} keys="⌫" danger onSelect={() => remove(menuFor)} />
              </>
            ) : (
              <>
                {pasteItem}
                {undoItem}
              </>
            )}
          </CM.Content>
        </CM.Portal>
      </CM.Root>
    ) : (
      children
    );

  return {
    enabled: !!ops,
    selected,
    renaming,
    setSelected,
    cut,
    notice,
    dismissNotice: () => setNotice(null),
    undo,
    /** The question about a name that exists already. */
    dialog: clash ? <TransferDialog key={`${clash.name}|${clash.more}`} clash={clash} /> : null,
    project,
    key,
    dropRows,
    dropOutside,
    clipArea,
    clipboardProps,
    menu,
    /** Right-click on a row: the menu's target (selected first, like Finder). */
    onContextMenu: (e: TreeEntry | null) => {
      setMenuFor(e);
      setPasteable(null);
      ops?.clipboard?.state().then(setPasteable, () => undefined);
      if (e && !selected.includes(e.path)) setSelected([e.path]);
    },
    commitRename,
    cancelRename: () => {
      if (renaming) view.current?.focus(renaming);
      setRenaming(null);
    },
    creating,
    commitCreate,
    cancelCreate: () => setCreating(null),
  };
}

function Item({ icon: Icon, label, keys, danger, disabled, onSelect }: Readonly<{ icon: typeof Copy; label: string; keys?: string; danger?: boolean; disabled?: boolean; onSelect: () => void }>) {
  return (
    <CM.Item
      onSelect={onSelect}
      disabled={disabled}
      className={cn(
        "data-[disabled]:cursor-default data-[disabled]:opacity-45",
        "relative flex cursor-pointer select-none items-center gap-2 rounded-md px-2 py-1.5 text-[13px] outline-none data-[highlighted]:bg-surface-2",
        "[&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
        danger && "text-danger [&_svg]:text-danger",
      )}
    >
      <Icon /> <span className="max-w-72 truncate">{label}</span>
      {keys ? <span className="ml-auto pl-4 font-mono text-[11px] text-subtle-foreground">{keys}</span> : null}
    </CM.Item>
  );
}

const Sep = () => <CM.Separator className="-mx-1 my-1 h-px bg-border" />;

/** The name field of a row being renamed: the name without its extension is selected, like Finder. */
export function RenameField({
  name,
  onCommit,
  onCancel,
  label,
  placeholder,
}: Readonly<{ name: string; onCommit: (name: string) => void; onCancel: () => void; label?: string; placeholder?: string }>) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const take = () => {
      if (document.activeElement === el) return;
      el.focus();
      const dot = name.lastIndexOf(".");
      el.setSelectionRange(0, dot > 0 ? dot : name.length);
    };
    take();
    // Opened from the context menu: the menu still holds the focus while it closes, so take it again after.
    const timers = [window.setTimeout(take, 0), window.setTimeout(take, 120)];
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [name]);
  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    if (commit) onCommit(ref.current?.value ?? name);
    else onCancel();
  };
  return (
    <input
      ref={ref}
      aria-label={label ?? `New name for ${name}`}
      placeholder={placeholder}
      defaultValue={name}
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") finish(false);
      }}
      onBlur={() => finish(true)}
      className="min-w-0 flex-1 select-text rounded-sm border border-accent bg-background px-1 py-0 text-[13px] text-foreground outline-none"
    />
  );
}
