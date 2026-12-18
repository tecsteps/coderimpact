import { useEffect, useMemo, useRef, useState } from "react";
import { dragAndDropFeature, selectionFeature, syncDataLoaderFeature, type DragTarget, type TreeInstance } from "@headless-tree/core";
import { useTree } from "@headless-tree/react";
import { ChevronRight, ChevronsDownUp, CircleX, ChevronsUpDown, FilePlus, Folder, FolderOpen, GitCommitHorizontal, Loader2, Search, X } from "lucide-react";
import { Tooltip } from "../ui/tooltip";
import type { RepoSession } from "@/lib/session";
import type { RepoTree, TreeEntry } from "@/lib/github/tree";
import { useSessionVersion } from "@/hooks/useSession";
import { Input } from "../ui/input";
import { FileTypeIcon } from "./FileTypeIcon";
import { RenameField, TREE_TYPE, useTreeOps, type Notice, type TreeView } from "./treeOps";
import { GIT_CLASS, GIT_LABEL, useGitStatus } from "@/lib/local/gitStatus";
import { setQueryParam, useQueryParam } from "@/lib/router";
import { IS_MAC } from "@/lib/util/keys";
import { cn } from "@/lib/utils";

/** The tree library needs an id for the opened folder itself; entries go by their path. */
const ROOT = "/";
/** The folder a drop goes into. For files of other apps the library names the row itself: a file stands for its folder. */
const dirOf = ({ item }: DragTarget<TreeEntry>) => {
  const id = item.getId();
  if (id === ROOT) return "";
  return item.isFolder() ? id : ancestors(id).at(-1) ?? "";
};

/** Where ⇧click and ⇧arrows select from. */
const anchorRef = (t: TreeInstance<TreeEntry>) => t.getDataRef<{ selectUpToAnchorId?: string | null }>().current;

function ancestors(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

export function FileTree({
  session,
  currentPath,
  onOpen,
  hideFilter,
}: Readonly<{
  session: RepoSession;
  currentPath: string;
  onOpen: (path: string, kind: "blob" | "tree") => void;
  /** Phones: the sheet's search above replaces the file-name filter. */
  hideFilter?: boolean;
}>) {
  useSessionVersion(session);
  // Open folders are kept per project, so a restart shows the tree as it was.
  const expandedKey = `ci.tree.${session.key}`;
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    let saved: string[] = [];
    try {
      saved = JSON.parse(localStorage.getItem(expandedKey) ?? "[]") as string[];
    } catch {
      /* none */
    }
    return new Set([...saved, ...ancestors(currentPath)]);
  });
  useEffect(() => {
    try {
      localStorage.setItem(expandedKey, JSON.stringify([...expanded]));
    } catch {
      /* full or unavailable */
    }
  }, [expandedKey, expanded]);
  // Saved folders that are not listed yet (the browser lists a folder when it opens) are listed now, parents first.
  useEffect(() => {
    const todo = [...expanded].filter((d) => !tree.isLoaded(d)).sort((a, b) => a.split("/").length - b.split("/").length);
    if (!todo.length) return;
    let alive = true;
    (async () => {
      for (const d of todo) {
        if (!alive) return;
        await session.loadDirectory(d).catch(() => undefined);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);
  const [loading, setLoading] = useState<Set<string>>(new Set());
  // The filter is part of the URL (?filter=…).
  const filter = useQueryParam("filter") ?? "";
  const setFilter = (v: string) => setQueryParam("filter", v || null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const tree = session.tree;
  const git = useGitStatus(session);
  /** Opens these folders (listing them first where needed). */
  const expandTo = async (dirs: string[]) => {
    for (const d of dirs) if (d && !tree.isLoaded(d)) await session.loadDirectory(d).catch(() => undefined);
    setExpanded((s) => new Set([...s, ...dirs.filter(Boolean)]));
    if (filter) setFilter("");
  };
  const view = useRef<TreeView | null>(null);
  const ops = useTreeOps({ session, currentPath, onOpen, onExpand: expandTo, view });

  // Reveal the open file: open (and load) its folders, then scroll it into view.
  const revealed = useRef("");
  useEffect(() => {
    let alive = true;
    (async () => {
      for (const a of ancestors(currentPath)) {
        if (!tree.isLoaded(a)) await session.loadDirectory(a).catch(() => undefined);
      }
      if (!alive) return;
      setExpanded((prev) => {
        const next = new Set(prev);
        for (const a of ancestors(currentPath)) next.add(a);
        return next;
      });
      revealed.current = "";
    })();
    return () => {
      alive = false;
    };
  }, [currentPath, session, tree]);

  /** Expands loaded folders level by level until about this many rows are shown. */
  const MAX_EXPANDED_ROWS = 4000;
  const expandAll = async () => {
    const next = new Set<string>();
    // While filtering, only the matching top-level folders open.
    const top = topLevel();
    let rows = top.length;
    let level = top.filter((e) => e.type === "tree");
    while (level.length && rows < MAX_EXPANDED_ROWS) {
      const deeper: TreeEntry[] = [];
      // Folders not listed yet (in the browser, folders are listed when opened) are listed first.
      await Promise.all(level.filter((d) => !tree.isLoaded(d.path)).map((d) => session.loadDirectory(d.path).catch(() => undefined)));
      for (const d of level) {
        const kids = tree.list(d.path);
        if (!kids || rows + kids.length > MAX_EXPANDED_ROWS) continue;
        next.add(d.path);
        rows += kids.length;
        for (const k of kids) if (k.type === "tree") deeper.push(k);
      }
      level = deeper;
    }
    if (match) {
      setFilterOpen(next);
      return;
    }
    for (const a of ancestors(currentPath)) next.add(a);
    setExpanded(next);
  };
  const collapseAll = () => (match ? setFilterOpen(new Set()) : setExpanded(new Set()));

  /** Lists folders that were just opened, with a spinner. */
  const load = async (dirs: string[]) => {
    for (const dir of dirs) {
      if (tree.isLoaded(dir)) continue;
      setLoading((s) => new Set(s).add(dir));
      // A folder that cannot be listed shows as empty.
      await session.loadDirectory(dir).catch(() => undefined);
      setLoading((s) => {
        const n = new Set(s);
        n.delete(dir);
        return n;
      });
    }
  };

  // Quick filter: the top-level folders and files whose name contains the text (no deep search).
  const q = filter.trim().toLowerCase();
  const match = useMemo(() => {
    if (!q) return null;
    const hits = new Set<string>();
    let folders = 0;
    let files = 0;
    for (const e of tree.list("") ?? []) {
      if (!e.name.toLowerCase().includes(q)) continue;
      hits.add(e.path);
      if (e.type === "tree") folders++;
      else files++;
    }
    return { hits, folders, files };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, tree, session.version]);
  const topLevel = () => (tree.list("") ?? []).filter((e) => !match || match.hits.has(e.path));
  /** Folders opened while filtering; reset when the filter changes. */
  const [filterOpen, setFilterOpen] = useState<Set<string>>(new Set());
  useEffect(() => setFilterOpen(new Set()), [q]);

  // Rows, selection, focus and drag and drop come from the tree library (headless-tree); looks and file work are ours.
  const open = match ? filterOpen : expanded;
  const expandedItems = useMemo(() => [...open], [open]);
  /** ⌥ (Ctrl elsewhere) while dropping copies instead of moving; the library does not pass the event on. */
  const copying = useRef(false);
  const ht = useTree<TreeEntry>({
    rootItemId: ROOT,
    features: [syncDataLoaderFeature, selectionFeature, dragAndDropFeature],
    dataLoader: {
      getItem: (id) => tree.get(id) ?? ({ path: id, name: id.slice(id.lastIndexOf("/") + 1), type: "tree", sha: "" } as TreeEntry),
      getChildren: (id) => (id === ROOT ? topLevel() : (tree.list(id) ?? [])).map((e) => e.path),
    },
    getItemName: (it) => it.getItemData().name,
    isItemFolder: (it) => it.getItemData().type === "tree",
    state: { expandedItems, selectedItems: ops.selected },
    setSelectedItems: (v) => ops.setSelected(v as string[]),
    setExpandedItems: (v) => {
      const next = new Set(v as string[]);
      void load([...next].filter((d) => !open.has(d)));
      (match ? setFilterOpen : setExpanded)(next);
    },
    canReorder: false,
    canDrag: () => ops.enabled && !ops.renaming,
    canDrop: (_, target) => ops.enabled && target.item.isFolder(),
    createForeignDragObject: (items) => ({
      format: TREE_TYPE,
      data: JSON.stringify({ project: ops.project, paths: items.map((i) => i.getId()), cut: false }),
      effectAllowed: "copyMove",
    }),
    canDragForeignDragObjectOver: (data) => ops.enabled && isFileDrag(data),
    canDropForeignDragObject: (data) => ops.enabled && isFileDrag(data),
    onDrop: (items, target) => {
      const paths = items.map((i) => i.getId());
      const [dir, copy] = [dirOf(target), copying.current];
      // After the library has put the focus on the dragged row: the moved one gets it when it is there.
      window.setTimeout(() => ops.dropRows(paths, dir, copy), 60);
    },
    onDropForeignDragObject: (data, target) => ops.dropOutside(data, dirOf(target)),
  });
  // New files, a filter: the library lists the rows again.
  useMemo(() => ht.scheduleRebuildTree(), [ht, tree, session.version, match]);
  const items = ht.getItems();
  const dropDir = ht.getDragTarget();
  const dropPath = dropDir ? dirOf(dropDir) : null;
  const [overEmpty, setOverEmpty] = useState(false);
  const overTimer = useRef(0);

  /** Puts the keyboard on row `i`: selects it, or with `extend` everything from the anchor to it. */
  const go = (i: number, extend = false) => {
    const it = items[Math.max(0, Math.min(items.length - 1, i))];
    if (!it) return;
    const anchor = anchorRef(ht);
    it.setFocused();
    if (extend) {
      if (!anchor.selectUpToAnchorId || ht.getItemInstance(anchor.selectUpToAnchorId).getItemMeta().index < 0) anchor.selectUpToAnchorId = ops.selected.at(-1) ?? it.getId();
      it.selectUpTo(false);
    } else {
      ht.setSelectedItems([it.getId()]);
      anchor.selectUpToAnchorId = it.getId();
    }
    it.getElement()?.focus({ preventScroll: true });
    it.getElement()?.scrollIntoView({ block: "nearest" });
  };

  view.current = {
    focus: (path) => {
      anchorRef(ht).selectUpToAnchorId = path;
      ht.getItemInstance(path).setFocused();
      ht.updateDomFocus();
    },
    order: () => ht.getItems().map((i) => i.getId()),
  };

  // The open file is the selected row, unless the tree itself is in use.
  useEffect(() => {
    if (!currentPath || listRef.current?.contains(document.activeElement)) return;
    ops.setSelected([currentPath]);
    anchorRef(ht).selectUpToAnchorId = currentPath;
    ht.getItemInstance(currentPath).setFocused();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPath, ht]);
  // It scrolls into view once per opened file, not on every tree update.
  useEffect(() => {
    if (revealed.current === currentPath || !items.some((it) => it.getId() === currentPath)) return;
    revealed.current = currentPath;
    requestAnimationFrame(() => ht.getItemInstance(currentPath).getElement()?.scrollIntoView({ block: "nearest" }));
  }, [currentPath, items, ht]);

  // Files dropped next to the tree must not replace the page.
  useEffect(() => {
    if (!ops.enabled) return;
    const guard = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", guard);
    window.addEventListener("drop", guard);
    return () => {
      window.removeEventListener("dragover", guard);
      window.removeEventListener("drop", guard);
    };
  }, [ops.enabled]);

  /** Enter, double click: the file opens and the editor gets the keyboard (a click leaves it in the tree). */
  const openInEditor = (path: string) => {
    (document.activeElement as HTMLElement | null)?.blur();
    if (path === currentPath) document.querySelector<HTMLElement>(".cm-content")?.focus();
    else onOpen(path, "blob");
  };

  // Typing jumps to the next row that starts with (else contains) what was typed.
  const [typed, setTyped] = useState("");
  const typedTimer = useRef(0);
  const speedSearch = (text: string, from: number) => {
    setTyped(text);
    window.clearTimeout(typedTimer.current);
    typedTimer.current = window.setTimeout(() => setTyped(""), 1200);
    const t = text.toLowerCase();
    const order = items.map((_, n) => (from + n) % items.length);
    const name = (n: number) => items[n].getItemName().toLowerCase();
    const hit = order.find((n) => name(n).startsWith(t)) ?? order.find((n) => name(n).includes(t));
    if (hit !== undefined) go(hit);
  };

  /** WebStorm's keys for moving through the tree. */
  const onKeyDown = (ev: React.KeyboardEvent, i: number, e: TreeEntry) => {
    if (ops.key(ev, e)) return;
    const mod = IS_MAC ? ev.metaKey : ev.ctrlKey;
    const it = items[i];
    const row = listRef.current?.querySelector<HTMLElement>("[role=treeitem]")?.offsetHeight ?? 28;
    const pageSize = Math.max(1, Math.floor((listRef.current?.clientHeight ?? 280) / row) - 1);
    const act = (fn: () => void) => {
      ev.preventDefault();
      fn();
    };
    if (mod && ev.key.toLowerCase() === "a") return act(() => ht.setSelectedItems(items.map((x) => x.getId())));
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key.length === 1 && (ev.key !== " " || typed)) return act(() => speedSearch(typed + ev.key, typed ? i : i + 1));
    switch (ev.key) {
      case "ArrowDown":
        return act(() => go(i + 1, ev.shiftKey));
      case "ArrowUp":
        return act(() => go(i - 1, ev.shiftKey));
      case "PageDown":
        return act(() => go(i + pageSize, ev.shiftKey));
      case "PageUp":
        return act(() => go(i - pageSize, ev.shiftKey));
      case "Home":
        return act(() => go(0, ev.shiftKey));
      case "End":
        return act(() => go(items.length - 1, ev.shiftKey));
      case "ArrowRight":
        return act(() => (it.isFolder() && !it.isExpanded() ? it.expand() : go(i + 1)));
      case "ArrowLeft":
        return act(() => {
          if (it.isFolder() && it.isExpanded()) return it.collapse();
          const parent = it.getItemMeta().parentId;
          if (parent && parent !== ROOT) go(ht.getItemInstance(parent).getItemMeta().index);
        });
      case "Enter":
      case "F4":
        return act(() => {
          if (!it.isFolder()) openInEditor(e.path);
          else if (it.isExpanded()) it.collapse();
          else it.expand();
        });
      case " ":
        return act(() => (it.isFolder() ? undefined : onOpen(e.path, "blob")));
      case "Escape":
        // Like WebStorm: back to the editor.
        return act(() => document.querySelector<HTMLElement>(".cm-content")?.focus());
    }
  };

  const container = ht.getContainerProps("Repository files");
  const focusedEntry = () => {
    const el = document.activeElement?.closest<HTMLElement>("[data-path]");
    return (el && listRef.current?.contains(el) ? tree.get(el.dataset.path!) : undefined) ?? (ops.selected.length ? tree.get(ops.selected[0]) : undefined) ?? null;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={cn("flex items-center gap-1 px-3 pb-2", hideFilter ? "justify-end pt-1" : "pt-3")}>
        <div className={cn("relative min-w-0 flex-1", hideFilter && "hidden")}>
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-subtle-foreground" />
          <Input
            aria-label="Filter files and folders by name"
            placeholder="Filter top-level folders"
            value={filter}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filter) {
                e.preventDefault();
                setFilter("");
              } else if ((e.key === "ArrowDown" || e.key === "Enter") && items.length) {
                e.preventDefault();
                go(0);
              }
            }}
            className={cn("pl-7", filter && "pr-7")}
          />
          {filter ? (
            <button
              type="button"
              aria-label="Clear filter"
              title="Clear filter (Esc)"
              onClick={(e) => {
                setFilter("");
                (e.currentTarget.previousElementSibling as HTMLInputElement | null)?.focus();
              }}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-subtle-foreground hover:bg-surface-2 hover:text-foreground cursor-pointer"
            >
              <CircleX className="size-3.5" strokeWidth={1.75} />
            </button>
          ) : null}
        </div>
        <Tooltip content="Expand all">
          <button type="button" aria-label="Expand all folders" onClick={expandAll} className="rounded-md p-1.5 text-subtle-foreground hover:bg-surface-2 hover:text-foreground cursor-pointer">
            <ChevronsUpDown className="size-4" strokeWidth={1.75} />
          </button>
        </Tooltip>
        <Tooltip content="Collapse all">
          <button type="button" aria-label="Collapse all folders" onClick={collapseAll} className="rounded-md p-1.5 text-subtle-foreground hover:bg-surface-2 hover:text-foreground cursor-pointer">
            <ChevronsDownUp className="size-4" strokeWidth={1.75} />
          </button>
        </Tooltip>
      </div>
      {match ? (
        <p aria-live="polite" className="px-4 pb-1.5 text-[12px] text-subtle-foreground">
          {match.hits.size === 0
            ? `No top-level name contains “${filter.trim()}”.`
            : [match.folders ? plural(match.folders, "folder", "folders") : "", match.files ? plural(match.files, "file", "files") : ""].filter(Boolean).join(" and ") + " match"}
        </p>
      ) : null}
      {ops.menu(
        <div
          {...container}
          ref={(el) => {
            listRef.current = el;
            ops.clipArea(el);
            container.ref(el);
          }}
          aria-multiselectable={ops.enabled || undefined}
          {...ops.clipboardProps(focusedEntry)}
          onContextMenu={(ev) => {
            if (!(ev.target as Element).closest("[role=treeitem]")) ops.onContextMenu(null);
          }}
          onClick={(ev) => {
            // The empty space below the rows: nothing is selected, ⌘V pastes into the top folder.
            if (ev.target === ev.currentTarget) ops.setSelected([]);
          }}
          onDragOverCapture={(ev) => {
            if (!ops.enabled) return;
            const own = !!ht.getState().dnd?.draggedItems;
            copying.current = ev.altKey || (!IS_MAC && ev.ctrlKey);
            ev.dataTransfer.dropEffect = own && !copying.current ? "move" : "copy";
            const empty = !(ev.target as Element).closest("[role=treeitem]") && (own || isFileDrag(ev.dataTransfer));
            setOverEmpty(empty);
            window.clearTimeout(overTimer.current);
            if (empty) overTimer.current = window.setTimeout(() => setOverEmpty(false), 400);
          }}
          onDropCapture={(ev) => {
            copying.current = ev.altKey || (!IS_MAC && ev.ctrlKey);
            setOverEmpty(false);
          }}
          className={cn(
            "group/tree min-h-0 flex-1 overflow-y-auto px-2 pb-6 select-none outline-none",
            (dropPath === "" || overEmpty) && "bg-accent-soft/40 outline-2 -outline-offset-2 outline-accent",
          )}
        >
          {ops.creating && !items.some((it) => it.getId() === ops.creating!.dir) ? <NewEntryRow creating={ops.creating} depth={0} ops={ops} /> : null}
          {items.map((it, i) => {
            const e = it.getItemData();
            const isDir = it.isFolder();
            const isOpen = it.isExpanded();
            const depth = it.getItemMeta().level;
            const active = e.path === currentPath;
            const isSelected = it.isSelected();
            const Icon = treeIcon(e, isOpen);
            const status = git.of(e.path);
            const isCut = ops.cut.some((p) => p === e.path || e.path.startsWith(p + "/"));
            const props = it.getProps();
            return [
              <div
                {...props}
                key={it.getKey()}
                aria-current={active ? "page" : undefined}
                data-path={e.path}
                data-cut={isCut || undefined}
                draggable={ops.enabled && ops.renaming !== e.path}
                onDragStart={(ev) => {
                  props.onDragStart(ev);
                  const paths = ht.getState().dnd?.draggedItems?.map((x) => x.getId()) ?? [e.path];
                  ev.dataTransfer.setData("text/plain", paths.join("\n"));
                }}
                onKeyDown={(ev) => onKeyDown(ev, i, e)}
                onClick={(ev) => {
                  // ⇧click: from the anchor, also when that was set by the open file or the arrows.
                  const anchor = anchorRef(ht);
                  if (ev.shiftKey && (!anchor.selectUpToAnchorId || ht.getItemInstance(anchor.selectUpToAnchorId).getItemMeta().index < 0)) anchor.selectUpToAnchorId = ops.selected.at(-1) ?? e.path;
                  props.onClick(ev);
                  ev.currentTarget.focus({ preventScroll: true });
                  if (!isDir && e.type === "blob" && !ev.shiftKey && !ev.metaKey && !ev.ctrlKey) onOpen(e.path, "blob");
                }}
                onDoubleClick={() => (isDir ? undefined : openInEditor(e.path))}
                onContextMenu={() => {
                  it.setFocused();
                  ops.onContextMenu(e);
                }}
                className={cn(
                  "flex h-7 cursor-pointer items-center gap-1.5 rounded-md pr-2 text-[13px] text-muted-foreground outline-none max-md:h-10 max-md:gap-2 max-md:text-[15px]",
                  active && "font-medium text-foreground",
                  isSelected
                    ? "bg-accent/20 text-foreground group-focus-within/tree:bg-accent/35 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-accent"
                    : "hover:bg-surface-2 hover:text-foreground focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-accent",
                  isCut && "opacity-45",
                  dropPath && (dropPath === e.path || e.path.startsWith(dropPath + "/")) && "bg-accent-soft",
                  dropPath === e.path && "outline-2 -outline-offset-2 outline-accent",
                )}
                style={{ paddingLeft: 6 + depth * 14 }}
                title={e.type === "commit" ? `${e.name} (Git submodule)` : status ? `${e.path} (${GIT_LABEL[status]})` : e.path}
              >
                <DisclosureMark isDir={isDir} loading={loading.has(e.path)} open={isOpen} />
                {e.type === "blob" ? (
                  <FileTypeIcon name={e.name} path={e.path} />
                ) : (
                  <Icon className={cn("size-4 shrink-0", active ? "text-accent" : "text-subtle-foreground")} strokeWidth={1.75} />
                )}
                {ops.renaming === e.path ? (
                  <RenameField name={e.name} onCommit={(name) => ops.commitRename(e.path, name)} onCancel={ops.cancelRename} />
                ) : (
                  <span className={cn("truncate", status && GIT_CLASS[status])}>
                    <Highlighted name={e.name} q={match?.hits.has(e.path) ? q : ""} />
                  </span>
                )}
                {isDir ? <FolderCount tree={tree} dir={e.path} /> : null}
                {e.type === "commit" ? <span className="ml-auto text-[11px] text-subtle-foreground">submodule</span> : null}
              </div>,
              ops.creating?.dir === e.path ? <NewEntryRow key="new-entry" creating={ops.creating} depth={depth + 1} ops={ops} /> : null,
            ];
          })}
        </div>,
      )}
      {typed ? (
        <p aria-live="polite" className="mx-3 mb-2 self-start rounded-md border border-border bg-surface-2 px-2 py-0.5 text-[12px] text-foreground">
          <Search className="mr-1.5 inline size-3 text-subtle-foreground" />
          {typed}
        </p>
      ) : null}
      {ops.notice ? <NoticeBar notice={ops.notice} onUndo={ops.undo} onClose={ops.dismissNotice} /> : null}
      {ops.dialog}
    </div>
  );
}

/** Files of another app, or rows of a tree in another window. */
const isFileDrag = (data: DataTransfer) => data.types.includes("Files") || data.types.includes(TREE_TYPE);

/** What the last file operation did, below the tree: progress, result, problems, Undo. */
function NoticeBar({ notice, onUndo, onClose }: Readonly<{ notice: Notice; onUndo: () => void; onClose: () => void }>) {
  const isError = notice.tone === "error";
  return (
    <div
      role={isError ? "alert" : "status"}
      className={cn("flex shrink-0 items-start gap-2 border-t border-border px-3 py-2 text-[12px]", isError ? "bg-danger/10 text-danger" : "bg-surface-2 text-foreground")}
    >
      {notice.busy ? <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-subtle-foreground" /> : null}
      <span className="min-w-0 flex-1 break-words">{notice.text}</span>
      {notice.undo ? (
        <button type="button" onClick={onUndo} title={IS_MAC ? "⌘Z in the tree" : "Ctrl+Z in the tree"} className="shrink-0 cursor-pointer font-medium text-accent underline underline-offset-2">
          Undo
        </button>
      ) : null}
      {notice.onStop ? (
        <button type="button" onClick={notice.onStop} className="shrink-0 cursor-pointer font-medium text-accent underline underline-offset-2">
          Stop
        </button>
      ) : null}
      {notice.busy ? null : (
        <button type="button" aria-label="Dismiss" onClick={onClose} className="shrink-0 cursor-pointer rounded p-0.5 text-subtle-foreground hover:text-foreground">
          <X className="size-3.5" />
        </button>
      )}
    </div>
  );
}

/** New File / New Folder: the name field, as a row at the top of the folder it goes into. */
function NewEntryRow({
  creating,
  depth,
  ops,
}: Readonly<{ creating: { dir: string; kind: "file" | "dir" }; depth: number; ops: { commitCreate: (name: string) => void; cancelCreate: () => void } }>) {
  const Icon = creating.kind === "dir" ? Folder : FilePlus;
  return (
    <div className="flex h-7 items-center gap-1.5 rounded-md pr-2 text-[13px]" style={{ paddingLeft: 6 + depth * 14 + 18 }}>
      <Icon className="size-4 shrink-0 text-subtle-foreground" strokeWidth={1.75} />
      <RenameField
        name=""
        label={creating.kind === "dir" ? "Name of the new folder" : "Name of the new file"}
        placeholder={creating.kind === "dir" ? "folder or folder/subfolder" : "name.ts or folder/name.ts"}
        onCommit={ops.commitCreate}
        onCancel={ops.cancelCreate}
      />
    </div>
  );
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Everything below a folder that is loaded: files, folders and the most common file types. */
function folderStats(tree: RepoTree, dir: string) {
  let files = 0;
  let folders = 0;
  let partial = false;
  const types = new Map<string, number>();
  const walk = (d: string) => {
    const kids = tree.list(d);
    if (!kids) {
      partial = true;
      return;
    }
    for (const k of kids) {
      if (k.type === "tree") {
        folders++;
        walk(k.path);
      } else {
        files++;
        const ext = /\.([\w-]+)$/.exec(k.name)?.[1]?.toLowerCase() ?? "no extension";
        types.set(ext, (types.get(ext) ?? 0) + 1);
      }
    }
  };
  walk(dir);
  const top = [...types].toSorted((a, b) => b[1] - a[1]).slice(0, 4);
  return { files, folders, partial, top };
}

function FolderTooltip({ tree, dir, direct }: Readonly<{ tree: RepoTree; dir: string; direct: TreeEntry[] }>) {
  const subfolders = direct.filter((k) => k.type === "tree").length;
  const all = folderStats(tree, dir);
  return (
    <span className="flex flex-col gap-0.5">
      <span>
        {[subfolders ? plural(subfolders, "folder", "folders") : "", direct.length > subfolders ? plural(direct.length - subfolders, "file", "files") : ""].filter(Boolean).join(", ") || "Empty"}
      </span>
      {all.folders > subfolders ? (
        <span className="opacity-75">
          In total {plural(all.files, "file", "files")} in {plural(all.folders, "folder", "folders")}
          {all.partial ? " so far" : ""}
        </span>
      ) : null}
      {all.top.length ? <span className="opacity-75">{all.top.map(([ext, n]) => (ext.startsWith("no ") ? `${n} without extension` : `${n} .${ext}`)).join(", ")}</span> : null}
    </span>
  );
}

/** Light meta information after a folder name: how many items (files and folders) it holds. */
function FolderCount({ tree, dir }: Readonly<{ tree: RepoTree; dir: string }>) {
  const direct = tree.list(dir);
  if (!direct) return null;
  return (
    <Tooltip content={<FolderTooltip tree={tree} dir={dir} direct={direct} />} side="right">
      <span className="shrink-0 font-mono text-[11px] tabular-nums text-subtle-foreground/70">{direct.length.toLocaleString()}</span>
    </Tooltip>
  );
}

function treeIcon(e: TreeEntry, open: boolean) {
  if (e.type === "tree") return open ? FolderOpen : Folder;
  return GitCommitHorizontal;
}

/** The chevron in front of a folder (a spinner while it loads), or its blank width for files. */
function DisclosureMark({ isDir, loading, open }: Readonly<{ isDir: boolean; loading: boolean; open: boolean }>) {
  if (!isDir) return <span className="w-3.5 shrink-0" />;
  if (loading) return <Loader2 className="size-3.5 shrink-0 animate-spin" />;
  return <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />;
}

/** The name with the filter text marked. */
function Highlighted({ name, q }: Readonly<{ name: string; q: string }>) {
  const i = q ? name.toLowerCase().indexOf(q) : -1;
  if (i < 0) return <>{name}</>;
  return (
    <>
      {name.slice(0, i)}
      <mark className="rounded-sm bg-accent-soft px-px font-medium text-foreground">{name.slice(i, i + q.length)}</mark>
      {name.slice(i + q.length)}
    </>
  );
}
