import { useEffect, useRef, useState } from "react";
import type { RepoSession } from "../session";
import { IS_NATIVE, nativeCall } from "../native";
import { getProject } from "./projects";

/** M changed, A added, N new (untracked), U conflict, I ignored by .gitignore. */
export type GitCode = "M" | "A" | "N" | "U" | "I";

export interface GitStatus {
  /** Status of a file or folder (folders: the strongest change inside them). */
  of(path: string): GitCode | undefined;
}

const RANK: Record<GitCode, number> = { U: 4, M: 3, A: 2, N: 1, I: 0 };

function build(entries: [string, GitCode][]): GitStatus {
  const byPath = new Map<string, GitCode>();
  const ignoredDirs: string[] = [];
  for (const [raw, code] of entries) {
    if (code === "I" && raw.endsWith("/")) {
      ignoredDirs.push(raw.slice(0, -1));
      byPath.set(raw.slice(0, -1), "I");
      continue;
    }
    byPath.set(raw.replace(/\/$/, ""), code);
    if (code === "I") continue;
    // Folders show the strongest change below them, like an IDE's project view.
    const parts = raw.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const had = byPath.get(dir);
      const mark: GitCode = code === "U" ? "U" : "M";
      if (!had || RANK[mark] > RANK[had]) byPath.set(dir, mark);
    }
  }
  return {
    of(path) {
      const hit = byPath.get(path);
      if (hit) return hit;
      for (const d of ignoredDirs) if (path.startsWith(d + "/")) return "I";
      return undefined;
    },
  };
}

const EMPTY: GitStatus = { of: () => undefined };

/**
 * Git status of a local folder in the Mac app (the browser cannot run Git):
 * read when the folder opens, after its files change, and when the window
 * gets focus again (commits and checkouts happen in other tools).
 */
export function useGitStatus(session: RepoSession): GitStatus {
  const [status, setStatus] = useState<GitStatus>(EMPTY);
  const version = session.version;
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    if (!IS_NATIVE) return;
    const onFocus = () => setFocusTick((n) => n + 1);
    window.addEventListener("focus", onFocus);
    // Live: a commit, stage or checkout (the Mac app's watcher) refreshes the colors too.
    window.addEventListener("coderimpact-fs", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("coderimpact-fs", onFocus);
    };
  }, []);
  // At most one `git status` a second (the session's version changes often while indexing), and once more after the last change.
  const last = useRef(0);
  const timer = useRef(0);
  useEffect(() => {
    if (!IS_NATIVE || session.repo.owner !== "~") return;
    const run = async () => {
      last.current = Date.now();
      const project = await getProject(session.repo.commitSha);
      if (!project?.nativePath) return;
      const json = await nativeCall<string>("gitStatus", { root: project.nativePath }).catch(() => null);
      if (live.current !== session || !json) return;
      const r = JSON.parse(json) as { repo: boolean; entries?: [string, GitCode][] };
      setStatus(r.repo && r.entries ? build(r.entries) : EMPTY);
    };
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(run, Math.max(0, 1000 - (Date.now() - last.current)));
  }, [session, version, focusTick]);
  // Results of a run that finishes after the view moved to another project (or closed) are dropped.
  const live = useRef<RepoSession | null>(session);
  useEffect(() => {
    live.current = session;
    return () => {
      live.current = null;
      window.clearTimeout(timer.current);
    };
  }, [session]);
  return status;
}

/** Tree name colors (WebStorm conventions): blue changed, green new, red conflict, olive ignored. */
export const GIT_CLASS: Record<GitCode, string> = {
  M: "text-[#2f6fdb] dark:text-[#7aa7ff]",
  A: "text-[#2e8b3e] dark:text-[#7cc68a]",
  N: "text-[#2e8b3e] dark:text-[#7cc68a]",
  U: "text-[#d1242f] dark:text-[#ff7b72]",
  I: "text-[#8a6d1f] dark:text-[#c9a64f]",
};

export const GIT_LABEL: Record<GitCode, string> = {
  M: "changed",
  A: "added",
  N: "new, not in Git yet",
  U: "merge conflict",
  I: "ignored by .gitignore",
};
