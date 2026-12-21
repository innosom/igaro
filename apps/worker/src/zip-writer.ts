// Minimal ZIP writer for the institution export (T-123, ADR 0080): deflate or stored entries, UTF-8 names, no ZIP64.
// The export is built in memory, so the caller caps entries and total bytes well below the classic ZIP limits.
import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipFileInput {
  /** Forward-slash path inside the archive. Built by the exporter from ids and fixed names, never from user text. */
  path: string;
  data: Buffer;
  /** Already-compressed data (photos) is stored instead of deflated. */
  store?: boolean;
}

export const ZIP_MAX_ENTRIES = 60_000;
export const ZIP_MAX_BYTES = 1024 * 1024 * 1024;

export function writeZip(files: readonly ZipFileInput[], modified: Date): Buffer {
  if (files.length > ZIP_MAX_ENTRIES) throw new RangeError('too many entries for a ZIP');
  const t = modified.getTime();
  const d = new Date(Number.isFinite(t) && t >= Date.UTC(1980, 0, 1) ? t : Date.UTC(1980, 0, 1));
  const dosTime = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1);
  const dosDate = ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.path, 'utf8');
    const method = f.store ? 0 : 8;
    const body = method === 8 ? deflateRawSync(f.data) : f.data;
    const crc = crc32(f.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x800, 6); // UTF-8 names
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const local = Buffer.concat([lh, name, body]);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(dosTime, 12);
    ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([ch, name]));
    locals.push(local);
    offset += local.length;
    if (offset > 0xfff00000) throw new RangeError('archive too large for a ZIP');
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
