import { openDB, type IDBPDatabase } from "idb";
import { AppError } from "../errors";
import { IS_NATIVE, nativeCall, nativeFileUrl } from "../native";

/**
 * Local folders opened in this browser. Nothing is uploaded: files are read
 * from disk when the reader needs them.
 *
 * Chrome and Edge give a FileSystemDirectoryHandle that is kept in IndexedDB,
 * so a local project reopens after a reload (after one "Allow" click when the
 * browser asks again). Firefox and Safari only hand over the files of a
 * picked or dropped folder; those stay in memory for this tab.
 *
 * In the Mac app, folders are opened natively and kept by their path; the app
 * reads and writes them directly.
 */

/** URL owner segment of local projects: /~/<name>/tree/<id>. */
export const LOCAL_OWNER = "~";

export function isLocalOwner(owner: string): boolean {
  return owner === LOCAL_OWNER;
}

export interface LocalProject {
  /** 40 hex characters, used where a repository has its commit SHA. */
  id: string;
  /** Folder name as shown. */
  name: string;
  /** URL-safe variant of the name. */
  slug: string;
  handle?: FileSystemDirectoryHandle;
  /** Mac app: absolute path of the folder. */
  nativePath?: string;
  addedAt: number;
}

/** A local folder that can be listed and read. */
export interface LocalRoot {
  /** Entries of one folder: names and, for files, size and modification time. */
  list(dir: string): Promise<LocalEntry[]>;
  read(path: string): Promise<File>;
  /** Folder handles only: writes a file in place and returns its new state. */
  write?(path: string, text: string): Promise<File>;
  /** New File / New Folder; `path` may name folders on the way, which are created too. */
  create?(path: string, kind: "file" | "dir"): Promise<string>;
  /** File operations of the tree; each returns the new relative path. */
  rename?(path: string, name: string): Promise<string>;
  /** Copies or moves files into `dir`, from this folder or elsewhere: first the plan, then item by item. */
  transfer?(source: TransferSource, dir: string, move: boolean): Promise<Transfer>;
  /** Mac app: to the Trash (with undo). Browsers: deleted for good. */
  remove?(paths: string[]): Promise<{ removed: string[]; problems: string[]; undo?: () => Promise<void> }>;
  /** Mac app: the system pasteboard, shared with Finder and the app's other windows. */
  clipboard?: {
    /** Returns the pasteboard's change count. */
    write(paths: string[], cut: boolean): Promise<number>;
    state(): Promise<ClipboardState>;
    /** Empties it, unless something else was copied since. */
    clear(count: number): Promise<void>;
  };
  /** Recursive listing in one call (Mac app), much faster than folder by folder. */
  walk?(dir: string, opts: WalkOptions): Promise<WalkResult>;
}

export interface ClipboardState {
  count: number;
  /** Number of files on it. */
  files: number;
  /** They were cut in a tree: pasting moves them. */
  cut: boolean;
  /** A picture instead of files (a screenshot). */
  image: boolean;
}

export type TransferSource =
  /** Files of an opened folder: this one, or another project's. */
  | { kind: "paths"; project?: string; paths: string[] }
  /** Mac app: the files (or picture) on the system pasteboard. */
  | { kind: "clipboard" }
  /** Dropped or pasted from outside the app: see `outsideFiles`. */
  | { kind: "outside"; files: OutsideFiles; dropped: boolean };

export interface TransferItem {
  name: string;
  isDir: boolean;
  /** Its path in this project, when it comes from here. */
  from?: string;
  /** It is in the target folder already: a copy gets a free name, a move does nothing. */
  sameFolder: boolean;
  /** The target has an item of that name. */
  conflict?: boolean;
  canReplace?: boolean;
  /** Why it cannot be transferred. */
  problem?: string;
}

export interface Transfer {
  items: TransferItem[];
  /** Transfers one item, under a free name when the name is taken and not replaced; returns the new path. */
  run(index: number, replace: boolean): Promise<string>;
  /** Takes back what ran so far; null when it cannot be (a browser has no Trash to bring replaced files back from). */
  undo(): (() => Promise<void>) | null;
}

export interface OutsideFiles {
  files: File[];
  handles: Promise<FileSystemHandle | null>[];
}

/** Files of a drop or paste from another app. Must be called inside the event, before any await. */
export function outsideFiles(data: DataTransfer): OutsideFiles {
  const items = Array.from(data.items).filter((i) => i.kind === "file");
  const handles = IS_NATIVE ? [] : items.map((i) => (i as DataTransferItem & { getAsFileSystemHandle?: () => Promise<FileSystemHandle | null> }).getAsFileSystemHandle?.().catch(() => null) ?? Promise.resolve(null));
  return { files: Array.from(data.files), handles };
}

export interface WalkOptions {
  lazyNames: string[];
  hidden: string[];
  lazyAtTop: boolean;
  max: number;
}

export interface WalkResult {
  /** [path relative to the walked folder, 1 for folders, size, modification time in ms]. */
  items: [string, 0 | 1, number, number][];
  lazy: string[];
  truncated: boolean;
}

export interface LocalEntry {
  name: string;
  kind: "file" | "directory";
  size?: number;
  lastModified?: number;
}

const DB = "coderimpact-local";
let dbp: Promise<IDBPDatabase> | null = null;
function db() {
  dbp ??= openDB(DB, 1, {
    upgrade(d) {
      d.createObjectStore("projects", { keyPath: "id" });
    },
  });
  return dbp;
}

/** Progress of listing a local folder, for the loading screen. */
export interface ListingProgress {
  phase: "idle" | "waiting" | "listing";
  entries: number;
}
let listing: ListingProgress = { phase: "idle", entries: 0 };
const listingListeners = new Set<() => void>();
export function setListing(p: ListingProgress) {
  listing = p;
  listingListeners.forEach((l) => l());
}
export function getListing(): ListingProgress {
  return listing;
}
export function subscribeListing(l: () => void) {
  listingListeners.add(l);
  return () => listingListeners.delete(l);
}

/** Roots opened in this tab (handles and in-memory file lists). */
const roots = new Map<string, LocalRoot>();
/** Projects of this tab, also when IndexedDB is unavailable (private windows). */
const known = new Map<string, LocalProject>();

export function supportsDirectoryPicker(): boolean {
  if (IS_NATIVE) return true;
  return typeof window !== "undefined" && typeof window.showDirectoryPicker === "function" && window.self === window.top;
}

function newId(): string {
  const b = crypto.getRandomValues(new Uint8Array(20));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function slugFor(name: string): string {
  const s = trimDashesAndDots(name.replace(/[^A-Za-z0-9._-]+/g, "-"));
  return s || "project";
}

// A loop instead of /^[-.]+|[-.]+$/: that regex backtracks on long runs of dashes.
function trimDashesAndDots(s: string): string {
  const edge = (c: string) => c === "-" || c === ".";
  let start = 0;
  let end = s.length;
  while (start < end && edge(s[start])) start++;
  while (end > start && edge(s[end - 1])) end--;
  return s.slice(start, end);
}

export async function listProjects(): Promise<LocalProject[]> {
  let stored: LocalProject[] = [];
  try {
    stored = (await (await db()).getAll("projects")) as LocalProject[];
  } catch {
    /* no IndexedDB: this tab's projects only */
  }
  const byId = new Map(stored.map((p) => [p.id, p]));
  for (const p of known.values()) byId.set(p.id, p);
  return [...byId.values()].sort((a, b) => b.addedAt - a.addedAt);
}

export async function getProject(id: string): Promise<LocalProject | undefined> {
  if (known.has(id)) return known.get(id);
  try {
    return (await (await db()).get("projects", id)) as LocalProject | undefined;
  } catch {
    return undefined;
  }
}

export async function removeProject(id: string): Promise<void> {
  roots.delete(id);
  known.delete(id);
  try {
    await (await db()).delete("projects", id);
  } catch {
    /* nothing stored */
  }
}

async function saveProject(p: LocalProject) {
  known.set(p.id, p);
  try {
    await (await db()).put("projects", p);
  } catch {
    /* private mode: the project still works in this tab */
  }
}

/** Registers a folder handle, reusing the id when the same folder was opened before. */
export async function addHandle(handle: FileSystemDirectoryHandle): Promise<LocalProject> {
  for (const p of await listProjects()) {
    if (p.handle && (await p.handle.isSameEntry(handle).catch(() => false))) {
      const updated = { ...p, handle, addedAt: Date.now() };
      await saveProject(updated);
      roots.set(p.id, handleRoot(handle));
      return updated;
    }
  }
  const project: LocalProject = { id: newId(), name: handle.name, slug: slugFor(handle.name), handle, addedAt: Date.now() };
  await saveProject(project);
  roots.set(project.id, handleRoot(handle));
  return project;
}

/**
 * Registers files from a folder input or a dropped folder (browsers without
 * folder handles). `reuseId` keeps an existing project's links working.
 */
export async function addFiles(name: string, files: { path: string; file: File }[], reuseId?: string): Promise<LocalProject> {
  const previous = reuseId ? await getProject(reuseId) : undefined;
  const project: LocalProject = previous
    ? { ...previous, handle: undefined, addedAt: Date.now() }
    : { id: newId(), name, slug: slugFor(name), addedAt: Date.now() };
  await saveProject(project);
  roots.set(project.id, filesRoot(files));
  return project;
}

/** Mac app: registers a folder by its path, reusing the id when it was opened before. */
export async function addNativeFolder(path: string, name: string): Promise<LocalProject> {
  const previous = (await listProjects()).find((p) => p.nativePath === path);
  const project: LocalProject = previous
    ? { ...previous, addedAt: Date.now() }
    : { id: newId(), name, slug: slugFor(name), nativePath: path, addedAt: Date.now() };
  await saveProject(project);
  roots.set(project.id, nativeRoot(path));
  return project;
}

/** Opens the system folder picker (Chrome, Edge, the Mac app). */
export async function pickDirectory(): Promise<LocalProject | null> {
  if (IS_NATIVE) {
    const picked = await nativeCall<{ path: string; name: string } | null>("pickFolder");
    return picked ? addNativeFolder(picked.path, picked.name) : null;
  }
  try {
    const handle = await window.showDirectoryPicker({ id: "coderimpact", mode: "read" });
    return addHandle(handle);
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") return null;
    throw e;
  }
}

/** Files of an `<input webkitdirectory>` selection, keyed by path inside the picked folder. */
export function filesFromInput(list: FileList): { name: string; files: { path: string; file: File }[] } {
  const files: { path: string; file: File }[] = [];
  let name = "project";
  for (const file of Array.from(list)) {
    const rel = file.webkitRelativePath || file.name;
    const i = rel.indexOf("/");
    if (i > 0) name = rel.slice(0, i);
    files.push({ path: i > 0 ? rel.slice(i + 1) : rel, file });
  }
  return { name, files };
}

/**
 * Something dropped on the page. A folder becomes a project (with a
 * persistent handle where the browser offers one). Dropped files become a
 * small project of their own, opened at the first file.
 */
export async function projectFromDrop(items: DataTransferItemList): Promise<{ project: LocalProject; open?: string } | null> {
  const fileItems = Array.from(items).filter((i) => i.kind === "file");
  if (fileItems.length === 0) return null;
  // Handles and entries must be requested synchronously, before any await.
  const handles = fileItems.map((i) => (i as DataTransferItem & { getAsFileSystemHandle?: () => Promise<FileSystemHandle | null> }).getAsFileSystemHandle?.());
  const entries = fileItems.map((i) => i.webkitGetAsEntry?.() ?? null);
  const plain = fileItems.map((i) => i.getAsFile());

  const firstHandle = handles[0] ? await handles[0].catch(() => null) : null;
  if (firstHandle?.kind === "directory") return { project: await addHandle(firstHandle as FileSystemDirectoryHandle) };
  const dirEntry = entries.find((e) => e?.isDirectory);
  if (dirEntry) return { project: await addEntry(dirEntry as FileSystemDirectoryEntry) };

  const files = plain.filter((f): f is File => !!f).map((file) => ({ path: file.name, file }));
  if (files.length === 0) return null;
  const name = files.length === 1 ? files[0].file.name : "Dropped files";
  return { project: await addFiles(name, files), open: files[0].path };
}

/** A dropped folder without a handle: listed lazily from its entry, like a handle. */
async function addEntry(dir: FileSystemDirectoryEntry): Promise<LocalProject> {
  const project: LocalProject = { id: newId(), name: dir.name, slug: slugFor(dir.name), addedAt: Date.now() };
  await saveProject(project);
  roots.set(project.id, entryRoot(dir));
  return project;
}

function entryRoot(root: FileSystemDirectoryEntry): LocalRoot {
  const dirs = new Map<string, Promise<FileSystemDirectoryEntry>>([["", Promise.resolve(root)]]);
  const dir = (path: string): Promise<FileSystemDirectoryEntry> => {
    let p = dirs.get(path);
    if (!p) {
      p = new Promise<FileSystemDirectoryEntry>((res, rej) => root.getDirectory(path, {}, (d) => res(d as FileSystemDirectoryEntry), rej));
      dirs.set(path, p);
      p.catch(() => dirs.delete(path));
    }
    return p;
  };
  const fileOf = (e: FileSystemFileEntry) => new Promise<File>((res, rej) => e.file(res, rej));
  return {
    async list(path) {
      const d = await dir(path);
      const reader = d.createReader();
      const all: FileSystemEntry[] = [];
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (batch.length === 0) break;
        all.push(...batch);
      }
      return Promise.all(
        all.map(async (e): Promise<LocalEntry> => {
          if (e.isDirectory) return { name: e.name, kind: "directory" };
          const f = await fileOf(e as FileSystemFileEntry).catch(() => null);
          return { name: e.name, kind: "file", size: f?.size, lastModified: f?.lastModified };
        }),
      );
    },
    async read(path) {
      return new Promise<File>((res, rej) =>
        root.getFile(path, {}, (e) => (e as FileSystemFileEntry).file(res, rej), () => rej(new AppError("not-found", `${path} is not in the dropped folder.`))),
      );
    },
  };
}

/**
 * The root for a project id, asking for nothing: throws "local-access" when
 * the browser needs the visitor to allow access again, and "not-found" when
 * the folder has to be picked again.
 */
export async function rootFor(id: string): Promise<{ project: LocalProject; root: LocalRoot }> {
  const project = await getProject(id);
  const cached = roots.get(id);
  if (cached && project) return { project, root: cached };
  if (!project) {
    throw new AppError("not-found", "This local folder was not opened in this browser. Open it from the start page with Open a local folder.");
  }
  if (project.nativePath) {
    if (!(await nativeCall<boolean>("hasRoot", { root: project.nativePath }).catch(() => false))) {
      throw new AppError("local-access", `${project.nativePath} is no longer available. It may have been moved or renamed; choose the folder again to continue.`, { localId: id });
    }
    const root = nativeRoot(project.nativePath);
    roots.set(id, root);
    return { project, root };
  }
  if (!project.handle) {
    throw new AppError("local-access", `Access to ${project.name} ended when the page was reloaded (this browser does not keep folder access, or the folder was picked with a file input). Choose the folder again to continue.`, {
      localId: id,
    });
  }
  const state = await project.handle.queryPermission({ mode: "read" });
  if (state !== "granted") {
    throw new AppError("local-access", `Your browser needs your permission again to read ${project.name}. The files stay on your computer.`, {
      localId: id,
      canRequest: true,
    });
  }
  const root = handleRoot(project.handle);
  roots.set(id, root);
  return { project, root };
}

/** Asks for read access again (needs a click). */
export async function requestAccess(id: string): Promise<boolean> {
  const project = await getProject(id);
  if (!project?.handle) return false;
  const state = await project.handle.requestPermission({ mode: "read" });
  if (state !== "granted") return false;
  roots.set(id, handleRoot(project.handle));
  return true;
}

function handleRoot(root: FileSystemDirectoryHandle): LocalRoot {
  const dirs = new Map<string, Promise<FileSystemDirectoryHandle>>();
  dirs.set("", Promise.resolve(root));
  const dir = (path: string): Promise<FileSystemDirectoryHandle> => {
    let p = dirs.get(path);
    if (!p) {
      const i = path.lastIndexOf("/");
      p = dir(i >= 0 ? path.slice(0, i) : "").then((parent) => parent.getDirectoryHandle(path.slice(i + 1)));
      dirs.set(path, p);
      p.catch(() => dirs.delete(path));
    }
    return p;
  };
  return {
    async list(path) {
      const d = await dir(path);
      const out: LocalEntry[] = [];
      const files: Promise<void>[] = [];
      for await (const h of d.values()) {
        if (h.kind === "directory") out.push({ name: h.name, kind: "directory" });
        else {
          const e: LocalEntry = { name: h.name, kind: "file" };
          out.push(e);
          files.push(
            (h as FileSystemFileHandle).getFile().then(
              (f) => {
                e.size = f.size;
                e.lastModified = f.lastModified;
              },
              () => undefined,
            ),
          );
        }
      }
      await Promise.all(files);
      return out;
    },
    async read(path) {
      const i = path.lastIndexOf("/");
      const d = await dir(i >= 0 ? path.slice(0, i) : "");
      return (await d.getFileHandle(path.slice(i + 1))).getFile();
    },
    // Renames and moves change folder handles: keep only the root's.
    ...handleOps(dir, () => {
      dirs.clear();
      dirs.set("", Promise.resolve(root));
    }),
    async write(path, text) {
      const i = path.lastIndexOf("/");
      const d = await dir(i >= 0 ? path.slice(0, i) : "");
      const file = await d.getFileHandle(path.slice(i + 1));
      const w = await file.createWritable();
      await w.write(text);
      await w.close();
      return file.getFile();
    },
  };
}

/**
 * Local folders: asks for write access (needs a click or key press; the
 * browser shows its own prompt once per folder). False when the visitor
 * declines or the folder has no handle (file input, other browsers).
 */
export async function requestWriteAccess(id: string): Promise<boolean> {
  const project = await getProject(id);
  if (project?.nativePath) return true;
  if (!project?.handle) return false;
  if ((await project.handle.queryPermission({ mode: "readwrite" })) === "granted") return true;
  return (await project.handle.requestPermission({ mode: "readwrite" })) === "granted";
}

/** Whether a folder can be written at all: picked or dropped with a folder handle. */
export async function canWriteProject(id: string): Promise<boolean> {
  const project = await getProject(id);
  if (project?.nativePath) return true;
  return !!project?.handle && browserCanWriteFiles();
}

/** Chrome and Edge on computers can save files a page opened; Safari, Firefox and phones cannot. */
export function browserCanWriteFiles(): boolean {
  if (IS_NATIVE) return true;
  return typeof FileSystemFileHandle !== "undefined" && "createWritable" in FileSystemFileHandle.prototype && supportsDirectoryPicker();
}

function filesRoot(files: { path: string; file: File }[]): LocalRoot {
  const byPath = new Map<string, File>();
  const children = new Map<string, Map<string, LocalEntry>>();
  const child = (dir: string) => {
    let m = children.get(dir);
    if (!m) {
      m = new Map();
      children.set(dir, m);
    }
    return m;
  };
  child("");
  for (const { path, file } of files) {
    byPath.set(path, file);
    const parts = path.split("/");
    for (let i = 0; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const name = parts[i];
      const last = i === parts.length - 1;
      if (!child(dir).has(name)) child(dir).set(name, last ? { name, kind: "file", size: file.size, lastModified: file.lastModified } : { name, kind: "directory" });
    }
  }
  return {
    async list(dir) {
      return [...(children.get(dir)?.values() ?? [])];
    },
    async read(path) {
      const f = byPath.get(path);
      if (!f) throw new AppError("not-found", `${path} is not in the picked folder.`);
      return f;
    },
  };
}

/** A folder read and written by the Mac app. */
function nativeRoot(root: string): LocalRoot {
  const readFile = async (path: string): Promise<File> => {
    const r = await fetch(nativeFileUrl(root, path));
    if (!r.ok) throw new AppError("not-found", `${path} could not be read. It may have been moved or deleted; reload the folder.`);
    const lastModified = Number(r.headers.get("X-Last-Modified") ?? 0);
    const name = path.slice(path.lastIndexOf("/") + 1);
    return new File([await r.arrayBuffer()], name, { lastModified, type: r.headers.get("Content-Type") ?? "" });
  };
  return {
    async list(dir) {
      return JSON.parse(await nativeCall<string>("list", { root, path: dir })) as LocalEntry[];
    },
    read: readFile,
    async write(path, text) {
      await nativeCall("write", { root, path, text });
      return readFile(path);
    },
    async walk(dir, opts) {
      return JSON.parse(await nativeCall<string>("walk", { root, path: dir, ...opts })) as WalkResult;
    },
    create: (path, kind) => nativeCall<string>("create", { root, path, kind }),
    rename: (path, name) => nativeCall<string>("rename", { root, path, name }),
    async transfer(source, dir, move) {
      type Plan = { id: string; items: TransferItem[] };
      const plan = (args: Record<string, unknown>) => nativeCall<Plan>("transferPlan", { root, dir, move, ...args });
      let p: Plan;
      if (source.kind === "clipboard") p = await plan({ source: "clipboard" });
      else if (source.kind === "paths") {
        const from = source.project ? (await getProject(source.project))?.nativePath : root;
        if (!from) throw new AppError("not-found", "The folder these files are from is no longer open.");
        p = await plan({ source: "paths", from, paths: source.paths });
      } else {
        // Finder: the files themselves. Other apps may only hand over bytes (a picture in a browser, an attachment).
        p = source.dropped ? await plan({ source: "drag" }) : { id: "", items: [] };
        if (!p.items.length && source.files.files.length) {
          const ids: string[] = [];
          for (const f of source.files.files) ids.push(await stashFile(f));
          p = await plan({ source: "stash", ids });
        }
      }
      return {
        items: p.items,
        run: (index, replace) => nativeCall<string>("transferRun", { id: p.id, index, replace }),
        undo: () => async () => void (await nativeCall("transferUndo", { id: p.id })),
      };
    },
    async remove(paths) {
      const r = await nativeCall<{ id: string; removed: string[]; problems: string[] }>("trash", { root, paths });
      return { ...r, undo: async () => void (await nativeCall("transferUndo", { id: r.id })) };
    },
    clipboard: {
      write: (paths, cut) => nativeCall<number>("clipboardWrite", { root, paths, cut }),
      state: () => nativeCall<ClipboardState>("clipboardState"),
      clear: async (count) => void (await nativeCall("clipboardClear", { count })),
    },
  };
}

/** Hands a file's bytes to the Mac app in parts; returns the id of the temporary file. */
async function stashFile(file: File): Promise<string> {
  const PART = 6 << 20;
  let id: string | undefined;
  for (let at = 0; at === 0 || at < file.size; at += PART) {
    const url = await new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(new AppError("not-found", `“${file.name}” could not be read.`));
      r.readAsDataURL(file.slice(at, at + PART));
    });
    id = await nativeCall<string>("stash", { ...(id ? { id } : {}), name: file.name, data: url.slice(url.indexOf(",") + 1) });
  }
  return id!;
}

type DirOf = (path: string) => Promise<FileSystemDirectoryHandle>;
const parentPath = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** Chrome and Edge: tree operations on a folder handle (move() is Chromium only). */
function handleOps(dir: DirOf, forget: () => void): Pick<LocalRoot, "create" | "rename" | "transfer" | "remove"> {
  const entry = async (path: string): Promise<FileSystemHandle> => {
    const d = await dir(parentPath(path));
    return d.getFileHandle(baseName(path)).catch(() => d.getDirectoryHandle(baseName(path)));
  };
  type Movable = FileSystemHandle & { move?: (dest: FileSystemDirectoryHandle | string, name?: string) => Promise<void> };
  const exists = async (path: string) => !!(await entry(path).catch(() => null));
  const copyInto = async (src: FileSystemHandle, into: FileSystemDirectoryHandle, name: string): Promise<void> => {
    if (src.kind === "file") {
      const f = await (src as FileSystemFileHandle).getFile();
      const w = await (await into.getFileHandle(name, { create: true })).createWritable();
      await w.write(f);
      await w.close();
      return;
    }
    const target = await into.getDirectoryHandle(name, { create: true });
    for await (const child of (src as FileSystemDirectoryHandle).values()) await copyInto(child, target, child.name);
  };
  return {
    async create(path, kind) {
      if (await exists(path)) throw new AppError("conflict", `${path} already exists.`);
      const parts = path.split("/");
      let d = await dir("");
      for (const part of parts.slice(0, -1)) d = await d.getDirectoryHandle(part, { create: true });
      if (kind === "dir") await d.getDirectoryHandle(parts.at(-1)!, { create: true });
      else await d.getFileHandle(parts.at(-1)!, { create: true });
      return path;
    },
    async rename(path, name) {
      const h = (await entry(path)) as Movable;
      if (await exists(joinPath(parentPath(path), name))) throw new AppError("conflict", `${name} already exists.`);
      if (h.kind === "file" && h.move) await h.move(name);
      else {
        // Chrome cannot rename a folder of a real disk: copy it, then remove the old one.
        const parent = await dir(parentPath(path));
        await copyInto(h, parent, name);
        await parent.removeEntry(baseName(path), { recursive: true });
      }
      forget();
      return joinPath(parentPath(path), name);
    },
    async transfer(source, to, move) {
      interface Src {
        name: string;
        path?: string;
        handle?: FileSystemHandle;
        file?: File;
        parent?: FileSystemDirectoryHandle;
      }
      const into = await dir(to);
      const srcs: Src[] = [];
      if (source.kind === "paths") {
        const other = source.project ? (await rootFor(source.project)).project.handle : undefined;
        if (source.project && !other) throw new AppError("not-found", "The folder these files are from is no longer open.");
        for (const path of source.paths) {
          let parent = other ?? (await dir(""));
          for (const part of path.split("/").slice(0, -1)) parent = await parent.getDirectoryHandle(part);
          const name = baseName(path);
          const handle = await parent.getFileHandle(name).catch(() => parent.getDirectoryHandle(name)).catch(() => undefined);
          srcs.push({ name, parent, handle, path: other ? undefined : path });
        }
      } else if (source.kind === "outside") {
        const handles = (await Promise.all(source.files.handles)).filter((h): h is FileSystemHandle => !!h);
        if (handles.length) srcs.push(...handles.map((handle) => ({ name: handle.name, handle })));
        else srcs.push(...source.files.files.map((file) => ({ name: file.name || "Pasted file", file })));
      }
      const child = async (d: FileSystemDirectoryHandle, name: string): Promise<FileSystemHandle | null> => d.getFileHandle(name).catch(() => d.getDirectoryHandle(name)).catch(() => null);
      /** Whether `h` is the folder `folder` or lies in it. */
      const inside = async (h: FileSystemHandle, folder: FileSystemHandle | null | undefined) =>
        folder?.kind === "directory" && ((await folder.isSameEntry(h)) || (await (folder as FileSystemDirectoryHandle).resolve(h)) !== null);
      const free = async (name: string, isDir: boolean) => {
        const dot = isDir ? -1 : name.lastIndexOf(".");
        const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
        for (let n = 1; ; n++) {
          const candidate = `${stem} copy${n > 1 ? ` ${n}` : ""}${ext}`;
          if (!(await child(into, candidate))) return candidate;
        }
      };
      const names = new Set<string>();
      const items: TransferItem[] = [];
      for (const s of srcs) {
        const isDir = s.handle?.kind === "directory";
        const item: TransferItem = { name: s.name, isDir, from: s.path, sameFolder: !!s.parent && (await s.parent.isSameEntry(into)) };
        const there = item.sameFolder ? null : await child(into, s.name);
        if (!s.handle && !s.file) item.problem = `“${s.name}” no longer exists.`;
        else if (s.handle && (await inside(into, s.handle))) item.problem = `The folder “${s.name}” cannot be put into itself.`;
        else if (there) {
          item.conflict = true;
          item.canReplace = !(s.handle && ((await there.isSameEntry(s.handle)) || (await inside(s.handle, there))));
        }
        if (names.has(s.name.toLowerCase())) item.conflict = false;
        names.add(s.name.toLowerCase());
        items.push(item);
      }
      const put = async (h: FileSystemHandle, parent: FileSystemDirectoryHandle | undefined, target: FileSystemDirectoryHandle, name: string, moving: boolean) => {
        const m = h as Movable;
        // Chrome moves files; folders of a real disk are copied, then removed.
        if (moving && h.kind === "file" && m.move) return m.move(target, name);
        await copyInto(h, target, name);
        if (moving) await parent!.removeEntry(h.name, { recursive: true });
      };
      const back: (() => Promise<void>)[] = [];
      let replacedAny = false;
      return {
        items,
        async run(index, replace) {
          const s = srcs[index];
          const it = items[index];
          if (move && it.sameFolder) return joinPath(to, s.name);
          let name = s.name;
          if (await child(into, name)) {
            if (replace && it.canReplace) {
              await into.removeEntry(name, { recursive: true });
              replacedAny = true;
            } else name = await free(name, it.isDir);
          }
          if (s.file) {
            const w = await (await into.getFileHandle(name, { create: true })).createWritable();
            await w.write(s.file);
            await w.close();
          } else {
            await put(s.handle!, s.parent, into, name, move && !!s.parent);
          }
          const { parent } = s;
          back.push(async () => {
            const h = await child(into, name);
            if (!h) return;
            if (!move || !parent) return into.removeEntry(name, { recursive: true });
            if (await child(parent, s.name)) throw new AppError("conflict", `“${s.name}” exists again at its old place, so it cannot be brought back.`);
            await put(h, into, parent, s.name, true);
          });
          forget();
          return joinPath(to, name);
        },
        undo: () =>
          replacedAny
            ? null
            : async () => {
                while (back.length) {
                  await back.at(-1)!();
                  back.pop();
                }
                forget();
              },
      };
    },
    async remove(paths) {
      const removed: string[] = [];
      const problems: string[] = [];
      for (const path of paths) {
        try {
          await (await dir(parentPath(path))).removeEntry(baseName(path), { recursive: true });
          removed.push(path);
        } catch {
          problems.push(`“${baseName(path)}” could not be deleted.`);
        }
      }
      forget();
      return { removed, problems };
    },
  };
}
