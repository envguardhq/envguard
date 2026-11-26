/**
 * Files outside the database (docs/ANALYSIS.md → Prijaté rozhodnutia: "Súbory zo Sendu cez BlobStore, nie v databáze").
 * Self-hosted: a local directory. A cloud implementation (S3…) only has to implement the same three calls.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface BlobStore {
  put(id: string, bytes: Uint8Array): Promise<void>;
  /** The bytes, or null when there is no such blob. */
  get(id: string): Promise<Uint8Array<ArrayBuffer> | null>;
  /** Removes the blob; a missing blob is not an error. */
  delete(id: string): Promise<void>;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const safe = (id: string) => {
  if (!ID.test(id)) throw new Error('Blob id must be a lowercase UUID');
  return id;
};

/** `<ENVGUARD_DATA_DIR or ./data>/<sub>`; files are 0600 in a 0700 directory, written atomically (temp + fsync + rename). */
export class FileBlobStore implements BlobStore {
  readonly dir: string;
  constructor(dataDir: string | undefined, sub: string) {
    this.dir = resolve(dataDir || 'data', sub);
  }

  async put(id: string, bytes: Uint8Array): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const target = join(this.dir, safe(id));
    const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`;
    const fh = await open(tmp, 'wx', 0o600);
    try {
      await fh.writeFile(bytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      await rename(tmp, target);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  async get(id: string): Promise<Uint8Array<ArrayBuffer> | null> {
    try {
      return new Uint8Array(await readFile(join(this.dir, safe(id))));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async delete(id: string): Promise<void> {
    await rm(join(this.dir, safe(id)), { force: true });
  }
}
