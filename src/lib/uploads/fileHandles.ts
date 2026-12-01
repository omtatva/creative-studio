/**
 * Remembering WHICH file on disk an upload came from, so an upload interrupted by a page reload can continue with one "Allow" click instead of
 * making the person find and pick a 36 GB file again.
 *
 * Chrome and Edge (File System Access API) give a FileSystemFileHandle when a file is picked with showOpenFilePicker() or dropped
 * (DataTransferItem.getAsFileSystemHandle()). The handle can be kept in IndexedDB; after a reload the page may read the file again only after the
 * person allows it (requestPermission needs a click). It grants READ access to that ONE file and nothing else, and is never sent anywhere.
 * Other browsers (Firefox, Safari) have no handles: everything falls back to the normal file input and the existing "select the same file" flow.
 */

export interface ReadableFileHandle {
  kind: "file";
  name: string;
  getFile(): Promise<File>;
  queryPermission?(opts: { mode: "read" }): Promise<PermissionState>;
  requestPermission?(opts: { mode: "read" }): Promise<PermissionState>;
}

/** Which handle produced which File object (only for files obtained through a handle). */
const registry = new WeakMap<File, ReadableFileHandle>();

export const fileHandleFor = (file: File): ReadableFileHandle | null => registry.get(file) ?? null;

type PickerWindow = Window & { showOpenFilePicker?: (opts: { multiple?: boolean; excludeAcceptAllOption?: boolean; types?: { description: string; accept: Record<string, string[]> }[] }) => Promise<ReadableFileHandle[]> };

export const canPickWithHandles = (): boolean => typeof window !== "undefined" && typeof (window as PickerWindow).showOpenFilePicker === "function" && window.isSecureContext && window.top === window;

/** ".mp4,.mov" -> one picker filter (the app still validates every file afterwards, exactly as with the input). */
function pickerTypes(accept: string | undefined) {
  const exts = (accept ?? "").split(",").map((e) => e.trim().toLowerCase()).filter((e) => /^\.[a-z0-9]+$/.test(e));
  return exts.length ? [{ description: "Creative files", accept: { "application/octet-stream": exts } }] : undefined;
}

/**
 * Opens the system file picker through the File System Access API and returns the picked files (each remembered with its handle).
 * Returns null when the API isn't available — the caller then opens its normal <input type="file">. Returns [] when the person cancelled.
 */
export async function pickFilesWithHandles(opts: { multiple: boolean; accept?: string }): Promise<File[] | null> {
  if (!canPickWithHandles()) return null;
  let handles: ReadableFileHandle[];
  try {
    handles = await (window as PickerWindow).showOpenFilePicker!({ multiple: opts.multiple, types: pickerTypes(opts.accept), excludeAcceptAllOption: false });
  } catch (err) {
    if ((err as { name?: string })?.name === "AbortError") return [];
    return null; // SecurityError etc. -> fall back to the input
  }
  return filesFromHandles(handles);
}

async function filesFromHandles(handles: ReadableFileHandle[]): Promise<File[]> {
  const files: File[] = [];
  for (const h of handles) {
    if (h?.kind !== "file") continue;
    const f = await h.getFile();
    registry.set(f, h);
    files.push(f);
  }
  return files;
}

/**
 * Files from a drop. Handles must be requested synchronously inside the drop event, so call this from the handler before any await.
 * Falls back to dataTransfer.files when handles aren't available (or a drop contains anything that isn't a plain file).
 */
export function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const plain = Array.from(dt.files ?? []);
  const items = Array.from(dt.items ?? []).filter((i) => i.kind === "file");
  const getHandle = (i: DataTransferItem) => (i as DataTransferItem & { getAsFileSystemHandle?: () => Promise<ReadableFileHandle | null> }).getAsFileSystemHandle;
  if (!items.length || !items.every((i) => typeof getHandle(i) === "function")) return Promise.resolve(plain);
  const pending = items.map((i) => getHandle(i)!.call(i).catch(() => null));
  return Promise.all(pending).then(async (handles) => {
    if (handles.some((h) => !h || h.kind !== "file")) return plain; // a folder or an unreadable item: keep the normal behaviour
    try {
      return await filesFromHandles(handles as ReadableFileHandle[]);
    } catch {
      return plain;
    }
  });
}

/**
 * After a reload: read the remembered file again. Asks the browser for permission (this needs a click — call it from a click handler).
 * Returns null when there is no handle, permission is refused, or the file is gone/moved — the caller then offers the normal picker.
 */
export async function reopenFromHandle(handle: ReadableFileHandle | null | undefined): Promise<File | null> {
  if (!handle || typeof handle.getFile !== "function") return null;
  try {
    let state: PermissionState = (await handle.queryPermission?.({ mode: "read" })) ?? "granted";
    if (state !== "granted" && handle.requestPermission) state = await handle.requestPermission({ mode: "read" });
    if (state !== "granted") return null;
    return await handle.getFile();
  } catch {
    return null;
  }
}
