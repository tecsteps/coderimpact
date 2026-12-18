import { AppError } from "../errors";
import type { RepoSession } from "../session";
import { requestWriteAccess, rootFor, type LocalRoot, type Transfer, type TransferSource } from "./projects";

const parentPath = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/**
 * The project tree's file operations for local folders: rename, move, copy,
 * paste and delete. Each updates the tree and the index afterwards and returns
 * the new paths, so the view can follow a renamed or moved open file.
 */
export class FileOps {
  private constructor(
    private readonly session: RepoSession,
    private readonly root: LocalRoot,
  ) {}

  static async for(session: RepoSession): Promise<FileOps | null> {
    if (session.repo.owner !== "~" || !(await session.canEdit())) return null;
    const { root } = await rootFor(session.repo.commitSha).catch(() => ({ root: null }));
    return root?.rename ? new FileOps(session, root) : null;
  }

  /** The system pasteboard (Mac app); browsers only have the copy and paste events. */
  get clipboard() {
    return this.root.clipboard;
  }

  /** Browsers ask once per folder before a page may change files in it. */
  private async writable(): Promise<void> {
    if (!(await requestWriteAccess(this.session.repo.commitSha))) throw new AppError("local-access", "Changing files needs your permission for this folder. Your browser asks once.");
  }

  private need<K extends keyof LocalRoot>(k: K): NonNullable<LocalRoot[K]> {
    const fn = this.root[k];
    if (!fn) throw new AppError("local-access", "This browser cannot change files in this folder.");
    return (typeof fn === "function" ? fn.bind(this.root) : fn) as NonNullable<LocalRoot[K]>;
  }

  /**
   * New File / New Folder in `dir`. The name may name folders on the way, like
   * WebStorm (`foo/bla.txt` creates foo and the file in it). Returns the new path.
   */
  async create(dir: string, name: string, kind: "file" | "dir"): Promise<string> {
    const parts = name.trim().split("/").map((p) => p.trim()).filter(Boolean);
    if (!parts.length) throw new AppError("local-access", "Enter a name.");
    if (parts.some((p) => p === "." || p === "..")) throw new AppError("local-access", "Names cannot be . or ..");
    const path = [dir, ...parts].filter(Boolean).join("/");
    await this.writable();
    try {
      return await this.need("create")(path, kind);
    } finally {
      // The folder it went into, and every folder created on the way.
      const dirs = [dir];
      for (let i = 1; i < parts.length; i++) dirs.push([dir, ...parts.slice(0, i)].filter(Boolean).join("/"));
      await this.session.applyFileChanges([], dirs);
    }
  }

  async rename(path: string, name: string): Promise<string> {
    await this.writable();
    const next = await this.need("rename")(path, name);
    await this.session.applyFileChanges([path], [parentPath(path)], [next]);
    return next;
  }

  /** What would be copied or moved into `dir`, and what clashes there. Nothing is changed yet. */
  async plan(source: TransferSource, dir: string, move: boolean): Promise<Transfer> {
    await this.writable();
    const src = source.kind === "paths" ? { ...source, project: source.project === this.session.repo.commitSha ? undefined : source.project, paths: topLevel(source.paths) } : source;
    return this.need("transfer")(src, dir, move);
  }

  /**
   * Runs a plan: `decide` says per item what happens (undefined skips it). One
   * item's failure does not stop the others. `onProgress` may return false to stop.
   */
  async transfer(
    plan: Transfer,
    dir: string,
    move: boolean,
    decide: (index: number) => "keep" | "replace" | "skip",
    onProgress?: (done: number, total: number) => boolean,
  ): Promise<TransferResult> {
    const out: TransferResult = { created: [], moves: [], replaced: [], problems: [], stopped: false, undo: null };
    const todo: number[] = [];
    plan.items.forEach((it, i) => {
      if (it.problem) out.problems.push(it.problem);
      else if (!(move && it.sameFolder) && decide(i) !== "skip") todo.push(i);
    });
    try {
      for (const [n, i] of todo.entries()) {
        if (onProgress && !onProgress(n, todo.length)) {
          out.stopped = true;
          break;
        }
        const it = plan.items[i];
        const replace = decide(i) === "replace";
        try {
          const to = await plan.run(i, replace);
          out.created.push(to);
          if (replace) out.replaced.push(to);
          if (move && it.from) out.moves.push([it.from, to]);
        } catch (e) {
          out.problems.push(e instanceof Error ? e.message : String(e));
        }
      }
    } finally {
      await this.session.applyFileChanges([...out.moves.map(([from]) => from), ...out.replaced], [dir, ...out.moves.map(([from]) => parentPath(from))], out.created);
    }
    const undo = out.created.length ? plan.undo() : null;
    if (undo) {
      out.undo = async () => {
        try {
          await undo();
        } finally {
          const back = out.moves.map(([from]) => from);
          await this.session.applyFileChanges(out.created, [dir, ...back.map(parentPath)], [...back, ...out.replaced]);
        }
      };
    }
    return out;
  }

  async remove(paths: string[]): Promise<{ removed: string[]; problems: string[]; undo: (() => Promise<void>) | null }> {
    await this.writable();
    const r = await this.need("remove")(topLevel(paths));
    const dirs = r.removed.map(parentPath);
    await this.session.applyFileChanges(r.removed, dirs);
    const { undo } = r;
    return {
      ...r,
      undo: undo
        ? async () => {
            try {
              await undo();
            } finally {
              await this.session.applyFileChanges([], dirs, r.removed);
            }
          }
        : null,
    };
  }
}

export interface TransferResult {
  /** The new paths. */
  created: string[];
  /** [old, new] of files moved within this project. */
  moves: [string, string][];
  replaced: string[];
  problems: string[];
  stopped: boolean;
  undo: (() => Promise<void>) | null;
}

/** Drops paths inside other selected folders: moving the folder moves them too. */
export function topLevel(paths: string[]): string[] {
  const set = [...new Set(paths)];
  return set.filter((p) => !set.some((q) => q !== p && p.startsWith(q + "/")));
}

/** Where a path ends up after `from` was renamed or moved to `to` (unchanged when outside it). */
export function followPath(path: string, from: string, to: string): string {
  if (path === from) return to;
  return path.startsWith(from + "/") ? to + path.slice(from.length) : path;
}
