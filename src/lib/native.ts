/**
 * The CoderImpact Mac app (macos/): a native window around this web app. It
 * defines window.coderimpactNative before the app starts, for folder picking
 * and file access without the browser's File System Access API.
 */
interface NativeHost {
  platform: "mac";
  version: string;
  call(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
}

declare global {
  interface Window {
    coderimpactNative?: NativeHost;
  }
}

export function nativeHost(): NativeHost | null {
  return typeof window !== "undefined" ? (window.coderimpactNative ?? null) : null;
}

/** True inside the Mac app. */
export const IS_NATIVE = nativeHost() !== null;

export async function nativeCall<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const host = nativeHost();
  if (!host) throw new Error("Not running in the CoderImpact app.");
  return (await host.call(cmd, args)) as T;
}

/** URL of a file inside an opened folder, served by the app (bytes plus X-Size and X-Last-Modified). */
export function nativeFileUrl(root: string, path: string): string {
  return `/__fs/read?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`;
}
