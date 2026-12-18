import { useEffect, useRef } from "react";
import { highlightClient } from "./highlight/client";
import { codeTheme, codeThemeStyle } from "./highlight/themes";
import { IS_NATIVE, nativeCall } from "./native";

/**
 * Printing the open document (⌘P, File > Print, the Print buttons): code with
 * colors and line numbers, Markdown as rendered, images, and PDFs as they are.
 * Not the app page: the editor only keeps the visible lines on the page.
 */

const PRINT_THEME = "catppuccin-latte";

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** The open document's print action; the view showing it registers one. */
let current: { current: (() => Promise<void>) | null } | null = null;

/** Registers the open document's print action (null while it is still loading). */
export function usePrintable(fn: (() => Promise<void>) | null) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    current = ref;
    return () => {
      if (current === ref) current = null;
    };
  }, []);
}

/** Prints the open document; false when nothing printable is open. */
export function printCurrent(): boolean {
  const run = current?.current;
  if (!run) return false;
  run().catch((e) => window.alert(`Could not print: ${e instanceof Error ? e.message : String(e)}`));
  return true;
}

/** An HTML document: the Mac app's print panel, or the browser's print dialog through a hidden frame. */
async function printHtml(title: string, html: string): Promise<void> {
  if (IS_NATIVE) {
    await nativeCall("printHTML", { title, html });
    return;
  }
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  frame.srcdoc = html;
  document.body.appendChild(frame);
  await new Promise<void>((r) => (frame.onload = () => r()));
  // Images inside have to be ready.
  await Promise.all([...(frame.contentDocument?.images ?? [])].map((img) => (img.complete ? null : new Promise((r) => (img.onload = img.onerror = r)))));
  frame.contentWindow?.focus();
  frame.contentWindow?.print();
  window.setTimeout(() => frame.remove(), 60_000);
}

function page(title: string, head: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>${head}</head><body>${body}</body></html>`;
}

/** Source code: syntax colors (a light theme), line numbers, long lines wrapped. */
export async function printCode(path: string, text: string, lang: string): Promise<void> {
  const theme = codeTheme(PRINT_THEME);
  const lines = text.split("\n");
  let tokens: [string, string?, number?][][] | null = null;
  try {
    tokens = (await highlightClient.highlight(`print:${path}:${text.length}`, text, lang, theme.shiki)).lines;
  } catch {
    tokens = null;
  }
  const width = String(lines.length).length;
  const rows = lines
    .map((line, i) => {
      const cells = tokens?.[i]
        ? tokens[i]
            .map(([content, color, style]) => {
              const css = [color ? `color:${color}` : "", style && style & 1 ? "font-style:italic" : "", style && style & 2 ? "font-weight:bold" : ""].filter(Boolean).join(";");
              return css ? `<span style="${css}">${esc(content)}</span>` : esc(content);
            })
            .join("")
        : esc(line);
      return `<tr><td class="n">${i + 1}</td><td class="c">${cells || " "}</td></tr>`;
    })
    .join("");
  const head = `<style>
    @page { margin: 14mm 12mm; }
    body { margin: 0; font: 8.5pt/1.45 ui-monospace, "SF Mono", Menlo, monospace; color: ${theme.vars.fg}; }
    h1 { font: 600 10pt -apple-system, system-ui, sans-serif; margin: 0 0 8pt; padding-bottom: 4pt; border-bottom: 0.5pt solid #ccc; }
    table { border-collapse: collapse; width: 100%; }
    td { vertical-align: top; padding: 0; }
    td.n { width: ${width + 1}ch; padding-right: 1.2ch; text-align: right; color: #9a9caa; user-select: none; }
    td.c { white-space: pre-wrap; overflow-wrap: anywhere; }
    tr { break-inside: avoid; }
  </style>`;
  await printHtml(path, page(path, head, `<h1>${esc(path)}</h1><table>${rows}</table>`));
}

async function dataUrl(src: string): Promise<string> {
  const blob = await (await fetch(src)).blob();
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/** The app's own styles, so rendered Markdown prints as it looks (in the light theme). */
function appStyles(): string {
  let css = "";
  for (const sheet of [...document.styleSheets]) {
    try {
      css += [...sheet.cssRules].map((r) => r.cssText).join("\n");
    } catch {
      /* another origin */
    }
  }
  return css;
}

/** Rendered Markdown: the article as shown, with its images embedded. */
export async function printRendered(title: string, article: HTMLElement): Promise<void> {
  const copy = article.cloneNode(true) as HTMLElement;
  await Promise.all(
    [...copy.querySelectorAll("img")].map(async (img) => {
      try {
        img.src = await dataUrl(img.src);
      } catch {
        /* leave it */
      }
    }),
  );
  const vars = Object.entries(codeThemeStyle(codeTheme(PRINT_THEME)))
    .map(([k, v]) => `${k}:${v}`)
    .join(";");
  const head = `<style>${appStyles()}</style><style>
    @page { margin: 16mm 14mm; }
    html, body { background: #fff !important; color: #111; height: auto; overflow: visible; }
    body { margin: 0; }
    article { max-width: none !important; margin: 0 !important; padding: 0 !important; }
    pre, tr, img { break-inside: avoid; }
  </style>`;
  await printHtml(title, page(title, head, `<div style="${vars}">${copy.outerHTML}</div>`));
}

/** An image, fitted to the page. */
export async function printImage(title: string, src: string): Promise<void> {
  const url = await dataUrl(src);
  const head = `<style>@page { margin: 12mm; } body { margin: 0; display: flex; justify-content: center; } img { max-width: 100%; max-height: 100vh; object-fit: contain; }</style>`;
  await printHtml(title, page(title, head, `<img src="${url}" alt="${esc(title)}">`));
}

/** A PDF as it is: the Mac app hands it to the system print panel; browsers print it from a hidden frame. */
export async function printPdf(title: string, url: string): Promise<void> {
  if (IS_NATIVE) {
    const data = (await dataUrl(url)).replace(/^data:[^,]*,/, "");
    await nativeCall("printPDF", { title, data });
    return;
  }
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  frame.src = url;
  document.body.appendChild(frame);
  await new Promise<void>((r) => (frame.onload = () => r()));
  frame.contentWindow?.focus();
  frame.contentWindow?.print();
  window.setTimeout(() => frame.remove(), 60_000);
}
