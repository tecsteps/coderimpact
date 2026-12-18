import { useEffect, useState } from "react";
import { Download, ExternalLink, FileWarning, Loader2, Printer } from "lucide-react";
import { printCurrent, printPdf, usePrintable } from "@/lib/print";
import type { RepoSession } from "@/lib/session";
import { formatBytes } from "@/lib/util/files";
import { IS_NATIVE, nativeCall } from "@/lib/native";
import { getProject } from "@/lib/local/projects";
import { Button } from "../ui/button";

/**
 * The PDF as a blob URL typed application/pdf, so the viewer shows it instead
 * of downloading it (GitHub serves PDFs as plain bytes). Tries each candidate
 * URL (raw, then Git LFS); null while loading, "" when none worked.
 */
function usePdfUrl(session: RepoSession, path: string): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let created = "";
    setUrl(null);
    (async () => {
      const candidates = await session.imageUrls(path).catch(() => [] as string[]);
      for (const c of candidates) {
        try {
          const r = await fetch(c);
          if (!r.ok) continue;
          const bytes = await r.arrayBuffer();
          // An LFS pointer is text, not a PDF: try the next source.
          if (new TextDecoder().decode(new Uint8Array(bytes, 0, Math.min(5, bytes.byteLength))) !== "%PDF-") continue;
          created = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
          break;
        } catch {
          /* next candidate */
        }
        finally {
          if (c.startsWith("blob:")) URL.revokeObjectURL(c);
        }
      }
      if (alive) setUrl(created);
      else if (created) URL.revokeObjectURL(created);
    })();
    return () => {
      alive = false;
      if (created) URL.revokeObjectURL(created);
    };
  }, [session, path]);
  return url;
}

/** A PDF file: the built-in PDF viewer, with ways to open it outside CoderImpact. */
export function PdfView({ session, path, local }: Readonly<{ session: RepoSession; path: string; local: boolean }>) {
  const url = usePdfUrl(session, path);
  const name = path.split("/").pop() ?? path;
  usePrintable(url ? () => printPdf(name, url) : null);
  const size = session.tree.get(path)?.size;

  const openInPreview = async () => {
    const project = await getProject(session.repo.commitSha);
    if (project?.nativePath) await nativeCall("open", { root: project.nativePath, path });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border bg-surface pl-3 pr-1.5">
        <span className="rounded bg-[#e5252a] px-1.5 py-px text-[10.5px] font-semibold tracking-wide text-white">PDF</span>
        <p className="min-w-0 flex-1 truncate text-[12px] text-subtle-foreground">{size ? formatBytes(size) : null}</p>
        {url ? (
          <Button size="sm" variant="ghost" onClick={() => printCurrent()}>
            <Printer /> Print
          </Button>
        ) : null}
        {IS_NATIVE && local ? (
          <Button size="sm" variant="ghost" onClick={openInPreview}>
            <ExternalLink /> Open in Preview
          </Button>
        ) : null}
        {!IS_NATIVE && url ? (
          <>
            <Button size="sm" variant="ghost" asChild>
              <a href={url} target="_blank" rel="noreferrer">
                <ExternalLink /> Open in new tab
              </a>
            </Button>
            <Button size="sm" variant="ghost" asChild>
              <a href={url} download={name}>
                <Download /> Download
              </a>
            </Button>
          </>
        ) : null}
      </div>
      {url === null ? (
        <output className="flex flex-1 items-center justify-center gap-2 text-[13px] text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Loading {name}…
        </output>
      ) : url === "" ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-[13.5px] text-muted-foreground">
          <FileWarning className="size-6 text-subtle-foreground" strokeWidth={1.5} />
          {name} could not be shown here.
        </div>
      ) : (
        <iframe key={url} src={url} title={name} className="min-h-0 w-full flex-1 border-0 bg-surface-2" />
      )}
    </div>
  );
}
