import {
  Ban, Binary, File, FileArchive, FileAudio, FileCode2, FileImage, FileLock2, FileText, FileVideo, KeyRound, Scale, Settings2, SquareTerminal, Type,
} from "lucide-react";
import { languageLabel } from "@/lib/util/files";
import { cn } from "@/lib/utils";
import { ICONS, tooDarkForDarkMode } from "./LanguageBadge";

const ext = (name: string) => /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";

const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "icns", "svg", "tif", "tiff", "psd", "apng"]);
const ARCHIVES = new Set(["zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "jar", "war", "phar"]);
const AUDIO = new Set(["mp3", "wav", "ogg", "flac", "m4a", "aac"]);
const VIDEO = new Set(["mp4", "mov", "avi", "webm", "mkv"]);
const FONTS = new Set(["woff", "woff2", "ttf", "otf", "eot"]);
const BINARIES = new Set(["wasm", "exe", "dll", "so", "dylib", "a", "o", "obj", "bin", "class", "pyc", "dat", "sqlite", "db"]);
const LOCKS = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "composer.lock", "cargo.lock", "gemfile.lock", "go.sum", "poetry.lock", "bun.lockb"]);
const IGNORES = new Set([".gitignore", ".dockerignore", ".npmignore", ".prettierignore", ".eslintignore", ".gitattributes"]);
const CONFIG = new Set(["ini", "cfg", "conf", "properties", "editorconfig", "env"]);

/** A Lucide icon for the kinds of files without a language mark, with its color. */
function genericIcon(name: string): { Icon: typeof File; color: string } | null {
  const lower = name.toLowerCase();
  const e = ext(lower);
  if (IGNORES.has(lower)) return { Icon: Ban, color: "text-subtle-foreground" };
  if (lower === ".env" || lower.startsWith(".env.")) return { Icon: KeyRound, color: "text-[#b58a1b]" };
  if (LOCKS.has(lower)) return { Icon: FileLock2, color: "text-subtle-foreground" };
  if (/^(license|licence|copying)(\..*)?$/.test(lower)) return { Icon: Scale, color: "text-subtle-foreground" };
  if (e === "pdf") return { Icon: FileText, color: "text-[#e5252a]" };
  if (IMAGES.has(e)) return { Icon: FileImage, color: "text-[#8b5cf6]" };
  if (ARCHIVES.has(e)) return { Icon: FileArchive, color: "text-[#b7791f]" };
  if (AUDIO.has(e)) return { Icon: FileAudio, color: "text-[#db2777]" };
  if (VIDEO.has(e)) return { Icon: FileVideo, color: "text-[#db2777]" };
  if (FONTS.has(e)) return { Icon: Type, color: "text-subtle-foreground" };
  if (BINARIES.has(e)) return { Icon: Binary, color: "text-subtle-foreground" };
  if (CONFIG.has(e) || lower.startsWith(".") ) return { Icon: Settings2, color: "text-subtle-foreground" };
  if (["sh", "bash", "zsh", "fish", "command"].includes(e)) return { Icon: SquareTerminal, color: "text-subtle-foreground" };
  if (["txt", "log", "csv", "tsv", "rst", "adoc"].includes(e) || !e) return { Icon: FileText, color: "text-subtle-foreground" };
  return null;
}

/** The icon of a file in the tree: the language's mark in its brand color, or a file-type icon. */
export function FileTypeIcon({ name, path, className }: Readonly<{ name: string; path: string; className?: string }>) {
  const special = genericIcon(name);
  // Shell scripts and README-style text read better with the generic icons; languages get their marks.
  const label = special && special.Icon !== FileText ? null : languageLabel(path);
  const icon = label && label !== "Shell" ? ICONS[label] : undefined;
  if (icon) {
    return (
      <svg
        viewBox="0 0 24 24"
        aria-hidden
        className={cn("size-3.5 shrink-0 fill-[var(--lang)] mx-px", tooDarkForDarkMode(icon.hex) && "dark:fill-foreground", className)}
        style={{ "--lang": `#${icon.hex}` } as React.CSSProperties}
      >
        <path d={icon.path} />
      </svg>
    );
  }
  const { Icon, color } = special ?? { Icon: label && label !== "plain text" ? FileCode2 : File, color: "text-subtle-foreground" };
  return <Icon className={cn("size-4 shrink-0", color, className)} strokeWidth={1.75} />;
}
