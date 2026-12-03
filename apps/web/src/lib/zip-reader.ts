// Minimal ZIP central-directory reader for photo thumbnails (T-087). Runs in the browser only; the ZIP is never
// uploaded for the preview. Defensive: entry count, declared sizes and inflated sizes are all capped, and anything
// unexpected (ZIP64, encryption, odd methods, no DecompressionStream) means "no thumbnail", never an error.

export const MAX_ZIP_ENTRIES = 5000;
export const MAX_THUMB_BYTES = 5 * 1024 * 1024;

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
  encrypted: boolean;
}

const EOCD = 0x06054b50;
const CEN = 0x02014b50;
const LOC = 0x04034b50;

/** Lists the entries (files only). Returns [] for anything that is not a plain ZIP. */
export function readZipIndex(buf: ArrayBuffer, maxEntries = MAX_ZIP_ENTRIES): ZipEntry[] {
  const v = new DataView(buf);
  const len = buf.byteLength;
  if (len < 22) return [];
  let eocd = -1;
  for (let i = len - 22; i >= Math.max(0, len - 22 - 65535); i--) {
    if (v.getUint32(i, true) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return [];
  const total = v.getUint16(eocd + 10, true);
  const cdOffset = v.getUint32(eocd + 16, true);
  if (total === 0xffff || cdOffset === 0xffffffff) return []; // ZIP64: not supported here
  const out: ZipEntry[] = [];
  let p = cdOffset;
  const dec = new TextDecoder('utf-8');
  for (let n = 0; n < total && n < maxEntries; n++) {
    if (p + 46 > len || v.getUint32(p, true) !== CEN) break;
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const compressedSize = v.getUint32(p + 20, true);
    const size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const offset = v.getUint32(p + 42, true);
    if (p + 46 + nameLen > len) break;
    const name = dec.decode(new Uint8Array(buf, p + 46, nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    out.push({ name, method, compressedSize, size, offset, encrypted: (flags & 1) === 1 });
  }
  return out;
}

/** Last path segment, lower case, without the extension: the ID a photo is named by. */
export function photoKey(name: string): string {
  const base = name.split('/').pop() ?? name;
  const dot = base.lastIndexOf('.');
  return (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
}

function isPhotoName(name: string): boolean {
  if (name.startsWith('__MACOSX/') || (name.split('/').pop() ?? '').startsWith('.')) return false;
  return /\.jpe?g$/i.test(name);
}

/** Photo entries by lower-case key (first one wins). Used for the photo count and the lookup. */
export function indexPhotos(entries: ZipEntry[]): Map<string, ZipEntry> {
  const m = new Map<string, ZipEntry>();
  for (const e of entries) if (isPhotoName(e.name) && !m.has(photoKey(e.name))) m.set(photoKey(e.name), e);
  return m;
}

/** Finds the entry for a ZIP file name the API reported (exact name first, then by key). */
export function findPhoto(entries: ZipEntry[], index: Map<string, ZipEntry>, fileName: string): ZipEntry | undefined {
  return entries.find((e) => e.name === fileName && isPhotoName(e.name)) ?? index.get(photoKey(fileName));
}

/** Bytes of one entry, or null when it cannot be read safely (too big, encrypted, unsupported, no inflate). */
export async function extractEntry(buf: ArrayBuffer, e: ZipEntry, maxBytes = MAX_THUMB_BYTES): Promise<Uint8Array | null> {
  try {
    if (e.encrypted || e.size > maxBytes || e.compressedSize > maxBytes) return null;
    const v = new DataView(buf);
    if (e.offset + 30 > buf.byteLength || v.getUint32(e.offset, true) !== LOC) return null;
    const start = e.offset + 30 + v.getUint16(e.offset + 26, true) + v.getUint16(e.offset + 28, true);
    if (start + e.compressedSize > buf.byteLength) return null;
    const raw = new Uint8Array(buf, start, e.compressedSize);
    if (e.method === 0) return raw.slice();
    if (e.method !== 8 || typeof DecompressionStream === 'undefined') return null;
    const stream = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

/** Loaded ZIP: the index plus a lookup that never throws. */
export interface PhotoZip {
  buf: ArrayBuffer;
  entries: ZipEntry[];
  index: Map<string, ZipEntry>;
  /** Number of JPEG photos in the ZIP. */
  photoCount: number;
}

export async function openPhotoZip(file: Blob): Promise<PhotoZip | null> {
  try {
    const buf = await file.arrayBuffer();
    const entries = readZipIndex(buf);
    const index = indexPhotos(entries);
    return { buf, entries, index, photoCount: index.size };
  } catch {
    return null;
  }
}

export async function photoBytes(zip: PhotoZip, fileName: string): Promise<Uint8Array | null> {
  const e = findPhoto(zip.entries, zip.index, fileName);
  return e ? extractEntry(zip.buf, e) : null;
}
