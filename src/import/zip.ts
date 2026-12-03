/**
 * A minimal, read-only ZIP reader — just enough for NovaStar VMP `.nprj` projects.
 *
 * Handles stored (method 0) and deflated (method 8) entries, reading sizes from the
 * central directory so entries written with a data descriptor (flag bit 3, which VMP
 * uses) work too. Deflate goes through the platform's `DecompressionStream`, available
 * in every current browser and in Node 18+, so this adds no dependency.
 *
 * Not supported, and reported as an error rather than misread: ZIP64, encryption, and
 * any other compression method. CRCs are not checked.
 */

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  /** Offset of the entry's local file header. */
  localHeaderOffset: number;
}

export class ZipArchive {
  readonly entries: ZipEntry[];
  private readonly bytes: Uint8Array;
  private readonly view: DataView;

  constructor(data: ArrayBuffer | Uint8Array) {
    this.bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
    this.entries = this.readCentralDirectory();
  }

  has(name: string): boolean {
    return this.entries.some((e) => e.name === name);
  }

  find(name: string): ZipEntry | undefined {
    return this.entries.find((e) => e.name === name);
  }

  async read(name: string): Promise<Uint8Array> {
    const entry = this.find(name);
    if (!entry) throw new Error(`zip: no entry "${name}"`);
    return this.readEntry(entry);
  }

  async readText(name: string): Promise<string> {
    return new TextDecoder('utf-8').decode(await this.read(name));
  }

  async readEntry(entry: ZipEntry): Promise<Uint8Array> {
    const v = this.view;
    const at = entry.localHeaderOffset;
    if (at + 30 > this.bytes.length || v.getUint32(at, true) !== 0x04034b50) {
      throw new Error(`zip: bad local header for "${entry.name}"`);
    }
    const nameLen = v.getUint16(at + 26, true);
    const extraLen = v.getUint16(at + 28, true);
    const start = at + 30 + nameLen + extraLen;
    const raw = this.bytes.subarray(start, start + entry.compressedSize);
    if (raw.length !== entry.compressedSize) {
      throw new Error(`zip: "${entry.name}" is truncated`);
    }
    if (entry.method === 0) return raw;
    if (entry.method === 8) return inflateRaw(raw);
    throw new Error(`zip: "${entry.name}" uses unsupported compression method ${entry.method}`);
  }

  private readCentralDirectory(): ZipEntry[] {
    const v = this.view;
    const n = this.bytes.length;
    // End of central directory: 22 bytes plus a comment of up to 65,535.
    let eocd = -1;
    for (let i = n - 22; i >= Math.max(0, n - 22 - 0xffff); i--) {
      if (v.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('zip: not a zip file (no end-of-central-directory record)');

    const count = v.getUint16(eocd + 10, true);
    const cdOffset = v.getUint32(eocd + 16, true);
    if (count === 0xffff || cdOffset === 0xffffffff) {
      throw new Error('zip: ZIP64 archives are not supported');
    }

    const entries: ZipEntry[] = [];
    let p = cdOffset;
    for (let i = 0; i < count; i++) {
      if (p + 46 > n || v.getUint32(p, true) !== 0x02014b50) {
        throw new Error('zip: corrupt central directory');
      }
      const flags = v.getUint16(p + 8, true);
      const method = v.getUint16(p + 10, true);
      const compressedSize = v.getUint32(p + 20, true);
      const size = v.getUint32(p + 24, true);
      const nameLen = v.getUint16(p + 28, true);
      const extraLen = v.getUint16(p + 30, true);
      const commentLen = v.getUint16(p + 32, true);
      const localHeaderOffset = v.getUint32(p + 42, true);
      const name = new TextDecoder(flags & 0x800 ? 'utf-8' : 'latin1').decode(
        this.bytes.subarray(p + 46, p + 46 + nameLen),
      );
      if (flags & 0x1) throw new Error(`zip: "${name}" is encrypted`);
      if (compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
        throw new Error('zip: ZIP64 archives are not supported');
      }
      entries.push({ name, method, compressedSize, size, localHeaderOffset });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
