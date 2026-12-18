import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RepoSession } from "@/lib/session";
import { FileTypeIcon } from "./FileTypeIcon";
import { cn } from "@/lib/utils";

/** Files opened in each project, most recent first (WebStorm's ⌘E list); kept across restarts. */
const recent = new Map<string, string[]>();
const storeKey = (key: string) => `ci.recent.${key}`;

function listFor(key: string): string[] {
  if (!recent.has(key)) {
    try {
      recent.set(key, JSON.parse(localStorage.getItem(storeKey(key)) ?? "[]") as string[]);
    } catch {
      recent.set(key, []);
    }
  }
  return recent.get(key)!;
}

export function noteRecentFile(session: RepoSession, path: string) {
  const list = listFor(session.key).filter((p) => p !== path);
  list.unshift(path);
  recent.set(session.key, list.slice(0, 50));
  try {
    localStorage.setItem(storeKey(session.key), JSON.stringify(recent.get(session.key)));
  } catch {
    /* full or unavailable */
  }
}

/**
 * ⌘E: the recently opened files; typing filters, ↑↓ and ⏎ open one, a second
 * ⌘E moves down the list (like WebStorm, the current file comes first, so ⌘E ⏎
 * switches to the previous one).
 */
export function RecentFiles({ session, onOpen, onClose }: Readonly<{ session: RepoSession; onOpen: (path: string) => void; onClose: () => void }>) {
  const ref = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState("");
  const all = listFor(session.key);
  const shown = useMemo(() => all.filter((p) => p.toLowerCase().includes(q.trim().toLowerCase())), [all, q]);
  const [active, setActive] = useState(all.length > 1 ? 1 : 0);
  useEffect(() => setActive(q ? 0 : Math.min(1, shown.length - 1)), [q]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);

  const open = (p: string | undefined) => {
    onClose();
    if (p) onOpen(p);
  };

  return (
    <dialog
      ref={ref}
      aria-label="Recent files"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => e.target === ref.current && onClose()}
      className="fixed top-[12vh] mx-auto w-[min(560px,92vw)] rounded-xl border border-border bg-surface p-0 text-foreground shadow-pop backdrop:bg-black/20"
    >
      <div className="border-b border-border px-3 py-2">
        <p className="mb-1.5 text-[12px] font-medium text-subtle-foreground">Recent Files</p>
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Type to filter"
          aria-label="Filter recent files"
          onKeyDown={(e) => {
            const down = e.key === "ArrowDown" || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "e");
            if (down || e.key === "ArrowUp") {
              e.preventDefault();
              const n = shown.length || 1;
              setActive((a) => (a + (down ? 1 : -1) + n) % n);
            } else if (e.key === "Enter") {
              e.preventDefault();
              open(shown[active]);
            }
          }}
          className="w-full bg-transparent text-[13.5px] outline-none placeholder:text-subtle-foreground"
        />
      </div>
      <ul className="max-h-[50vh] overflow-y-auto p-1">
        {shown.length === 0 ? <li className="px-2 py-2 text-[13px] text-subtle-foreground">No recent files{q ? ` match “${q}”` : " yet"}.</li> : null}
        {shown.map((p, i) => (
          <li key={p}>
            <button
              type="button"
              onMouseMove={() => setActive(i)}
              onClick={() => open(p)}
              className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left cursor-pointer", i === active && "bg-accent-soft")}
            >
              <FileTypeIcon name={p.split("/").pop()!} path={p} />
              <span className="text-[13px]">{p.split("/").pop()}</span>
              <span className="ml-auto truncate pl-3 font-mono text-[11.5px] text-subtle-foreground">{p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ""}</span>
            </button>
          </li>
        ))}
      </ul>
    </dialog>
  );
}
