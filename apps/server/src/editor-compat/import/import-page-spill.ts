/**
 * CCC integration — NOT upstream Docmost code (wiki-v2 #1051, seam #176).
 *
 * WHY. Converting inside the insert transaction would hold a transaction id for the whole conversion (minutes for a
 * large export). The authz change feed serves a row only once every older transaction has settled (`xact_id <
 * pg_snapshot_xmin`), so every access change committed during the import, revocations included, would wait for the
 * import and then sort behind its rows. So the import runs in two phases:
 *   1. In NO transaction: each page is converted and appended to this spill, a temporary file of its own.
 *   2. One short transaction: the rows are read back and inserted (`insertSpilledImportPages`), with the backlinks.
 * The import stays all-or-nothing (only phase 2 writes pages), and the transaction lasts only as long as the inserts.
 *
 * THE SPILL.
 *   - Its own `tmp.file()` in the OS temp directory, never inside the archive's extract directory.
 *   - Written and read with `fs.promises` FileHandles only, never a stream: every I/O error is a rejection the import
 *     catches, never an `error` event that could crash the process.
 *   - One NDJSON row per page, in the order appended (the import's level order: every parent before its children):
 *     `{"seq":<n>,"filePath":…,"page":{…},"ydoc":<base64|null>}\n`. JSON escapes every newline inside a string, so a
 *     newline byte ends a row (0x0A never occurs inside a multi-byte UTF-8 sequence).
 *   - Read back strictly: each row's `seq` must be the next one, a row without its newline (a truncated file) is
 *     refused, and the reader refuses unless it read exactly as many rows as were written AND their bytes hash to the
 *     running SHA-256 of what was written (wiki-v2 #1066: a row rewritten in place is refused, not inserted). A short,
 *     damaged or altered spill therefore fails the import before COMMIT; it can never become a partial import.
 *   - At most `IMPORT_SPILL_MAX_BYTES` (wiki-v2 #1066): an import past it fails in phase 1, naming the limit.
 *   - `dispose()` never throws (it logs): a throw from cleanup after COMMIT would mark a committed import as failed
 *     and invite a duplicate re-import.
 * No HTML parser is loaded here (import-prepass.fitness.spec.ts), and the only clock is `performance.now()`.
 */
import type { Logger } from '@nestjs/common';
import { createHash, type Hash } from 'crypto';
import { promises as fs } from 'fs';
import type { FileHandle } from 'fs/promises';
import * as tmp from 'tmp-promise';
import { generateJitteredKeyBetween } from 'fractional-indexing-jittered';
import type { InsertablePage } from '@docmost/db/types/entity.types';
import type { KyselyTransaction } from '@docmost/db/types/kysely.types';
import { ImportTaskFailure } from '../content-parse/import-limits';

/**
 * wiki-v2 #1066: the most bytes one import's spill may hold. Two imports run at once (`IMPORT_WORKER_CONCURRENCY`) in
 * the task's ephemeral storage beside their extracted archives; an honest import's spill is a few times its page files.
 */
export const IMPORT_SPILL_MAX_BYTES = 4 * 1024 * 1024 * 1024;

/** One spilled page: the row to insert and the archive path a failure names (the #643/#1032 per-file messages). */
export interface SpilledImportPage {
  filePath: string;
  page: InsertablePage;
}

export interface ImportPageSpill {
  /** Appends one page (phase 1). Refused once the spill is being read. */
  append(filePath: string, page: InsertablePage): Promise<void>;
  /** The rows appended so far. */
  readonly written: number;
  /** Closes the writer and yields every row in order (phase 2); throws on a damaged or short spill. Read once. */
  read(): AsyncGenerator<SpilledImportPage>;
  /** Closes and removes the file. Never throws. */
  dispose(): Promise<void>;
}

type SpillLogger = Pick<Logger, 'log' | 'warn' | 'error'>;

/** The spill did not read back exactly as written (a truncated, damaged or short file): nothing may commit. */
export class ImportSpillCorruptError extends Error {
  constructor(detail: string) {
    super(`the import's page spill did not read back as written (${detail})`);
    this.name = 'ImportSpillCorruptError';
  }
}

const READ_CHUNK_BYTES = 1 << 20;
const NEWLINE = 0x0a;
const NEWLINE_BYTE = Buffer.from([NEWLINE]);

interface SpillRow {
  seq: number;
  filePath: string;
  page: Omit<InsertablePage, 'ydoc'>;
  ydoc: string | null;
}

class FileImportPageSpill implements ImportPageSpill {
  private writer: FileHandle | null = null;
  private sealed = false;
  private disposed = false;
  private count = 0;
  private bytes = 0;
  private writeMs = 0;
  /** wiki-v2 #1066: the running SHA-256 of every row written, newline included; the reader must match it. */
  private readonly hash: Hash = createHash('sha256');

  constructor(
    private readonly path: string,
    private readonly cleanup: () => Promise<void>,
    private readonly logger: SpillLogger,
    private readonly maxBytes: number = IMPORT_SPILL_MAX_BYTES,
  ) {}

  get written(): number {
    return this.count;
  }

  async append(filePath: string, page: InsertablePage): Promise<void> {
    if (this.sealed || this.disposed) throw new Error('the import page spill is no longer writable');
    const started = performance.now();
    const { ydoc, ...rest } = page;
    const row: SpillRow = {
      seq: this.count,
      filePath,
      page: rest,
      ydoc: ydoc == null ? null : Buffer.from(ydoc as Uint8Array).toString('base64'),
    };
    const buf = Buffer.from(`${JSON.stringify(row)}\n`, 'utf8');
    if (this.bytes + buf.length > this.maxBytes) {
      const gib = Math.floor(this.maxBytes / 1024 ** 3);
      throw new ImportTaskFailure(
        `Import failed: the converted pages of this archive are larger than an import may hold (${gib > 0 ? `${gib} GB` : `${this.maxBytes} bytes`}). ` +
          'Split the export into smaller exports and import them one at a time.',
      );
    }
    if (!this.writer) this.writer = await fs.open(this.path, 'w', 0o600);
    // A FileHandle write may be short: loop until every byte is written (a zero-byte write is an error, never a spin).
    for (let off = 0; off < buf.length; ) {
      const { bytesWritten } = await this.writer.write(buf, off, buf.length - off, null);
      if (bytesWritten <= 0) throw new Error('the import page spill could not be written');
      off += bytesWritten;
    }
    this.hash.update(buf);
    this.count++;
    this.bytes += buf.length;
    this.writeMs += performance.now() - started;
  }

  /** `IMPORT_SPILL ... readMs=` spans the read-back AND the inserts: `insertSpilledImportPages` consumes this generator
   *  row by row, so the line is logged after the last insert. It is the insert phase's duration (the xid hold, less
   *  the backlinks and the re-check). */
  async *read(): AsyncGenerator<SpilledImportPage> {
    if (this.sealed) throw new Error('the import page spill is read once');
    this.sealed = true;
    if (this.writer) {
      const w = this.writer;
      this.writer = null;
      await w.close();
    }
    const started = performance.now();
    if (this.count === 0) return;
    const reader = await fs.open(this.path, 'r');
    const readHash = createHash('sha256');
    let seq = 0;
    try {
      const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      let pending: Buffer[] = [];
      for (;;) {
        const { bytesRead } = await reader.read(chunk, 0, READ_CHUNK_BYTES, null);
        if (bytesRead === 0) break;
        const view = chunk.subarray(0, bytesRead);
        let start = 0;
        for (let nl = view.indexOf(NEWLINE, start); nl !== -1; nl = view.indexOf(NEWLINE, start)) {
          // `chunk` is reused by the next read, so a line's bytes are copied out of it
          const line = pending.length ? Buffer.concat([...pending, view.subarray(start, nl)]) : Buffer.from(view.subarray(start, nl));
          pending = [];
          start = nl + 1;
          readHash.update(line).update(NEWLINE_BYTE);
          yield decodeRow(line, seq++);
        }
        if (start < view.length) pending.push(Buffer.from(view.subarray(start)));
      }
      if (pending.length) throw new ImportSpillCorruptError(`row ${seq} has no end`);
      if (seq !== this.count) throw new ImportSpillCorruptError(`read ${seq} rows, wrote ${this.count}`);
      if (!readHash.digest().equals(this.hash.copy().digest())) throw new ImportSpillCorruptError('the rows differ from the rows written');
    } finally {
      await reader.close().catch(() => undefined);
    }
    this.logger.log(
      `IMPORT_SPILL rows=${this.count} bytes=${this.bytes} writeMs=${Math.round(this.writeMs)} readMs=${Math.round(performance.now() - started)}`,
    );
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.sealed = true;
    try {
      if (this.writer) {
        const w = this.writer;
        this.writer = null;
        await w.close();
      }
    } catch (err) {
      this.logger.warn(`IMPORT_SPILL_CLEANUP_FAILED step=close: ${(err as Error)?.message ?? err}`);
    }
    try {
      await this.cleanup();
    } catch (err) {
      this.logger.warn(`IMPORT_SPILL_CLEANUP_FAILED step=unlink: ${(err as Error)?.message ?? err}`);
    }
  }
}

function decodeRow(line: Buffer, expectedSeq: number): SpilledImportPage {
  let row: SpillRow;
  try {
    row = JSON.parse(line.toString('utf8')) as SpillRow;
  } catch {
    throw new ImportSpillCorruptError(`row ${expectedSeq} is not JSON`);
  }
  if (!row || typeof row !== 'object' || row.seq !== expectedSeq || typeof row.filePath !== 'string' || !row.page || typeof row.page !== 'object') {
    throw new ImportSpillCorruptError(`row ${expectedSeq} is out of sequence or malformed`);
  }
  if (row.ydoc !== null && typeof row.ydoc !== 'string') throw new ImportSpillCorruptError(`row ${expectedSeq} has a malformed ydoc`);
  const page = { ...row.page, ydoc: row.ydoc === null ? null : Buffer.from(row.ydoc, 'base64') } as InsertablePage;
  return { filePath: row.filePath, page };
}

/** The production spill: a fresh `tmp.file()` (mode 0600, in the OS temp directory, never in the extract directory). */
export async function createImportPageSpill(logger: SpillLogger, opts: { maxBytes?: number } = {}): Promise<ImportPageSpill> {
  const { path, cleanup } = await tmp.file({ prefix: 'docmost-import-spill-', postfix: '.ndjson', discardDescriptor: true });
  return new FileImportPageSpill(path, cleanup, logger, opts.maxBytes);
}

/** Disposes the spill if one was made. Never throws (seam #176's `finally`). */
export async function disposeImportPageSpill(spill: ImportPageSpill | undefined, logger: SpillLogger): Promise<void> {
  if (!spill) return;
  try {
    await spill.dispose();
  } catch (err) {
    logger.warn(`IMPORT_SPILL_CLEANUP_FAILED step=dispose: ${(err as Error)?.message ?? err}`);
  }
}

/**
 * Phase 2, inside the import's one transaction: inserts every spilled page in spill order (parents first).
 *
 * The root pages' positions are rebuilt here, from `firstRootPosition()` (the space's next root position, read in this
 * transaction), in the order `rootPages` lists them (the import's sorted root siblings), exactly as the conversion
 * phase built them: the first takes that position, each next one a key after the previous. Pages that joined the space
 * root while the import was converting therefore sort before the import, never between its pages. Child positions are
 * the spilled ones. `onFile` is told each row's archive path before its insert (so a failure names the page).
 *
 * Returns the rows inserted, which equal the rows written or this throws (nothing commits).
 */
export async function insertSpilledImportPages(
  trx: KyselyTransaction,
  spill: ImportPageSpill,
  opts: {
    rootPages: ReadonlyArray<{ id: string }>;
    firstRootPosition: () => Promise<string>;
    onFile: (filePath: string) => void;
  },
): Promise<number> {
  const rootPositions = new Map<string, string>();
  if (opts.rootPages.length) {
    let prev: string | null = null;
    for (const [idx, root] of opts.rootPages.entries()) {
      const position: string = idx === 0 ? await opts.firstRootPosition() : generateJitteredKeyBetween(prev, null);
      rootPositions.set(root.id, position);
      prev = position;
    }
  }
  let inserted = 0;
  for await (const { filePath, page } of spill.read()) {
    opts.onFile(filePath);
    const position = rootPositions.get(page.id as string);
    await trx
      .insertInto('pages')
      .values(position === undefined ? page : { ...page, position })
      .execute();
    inserted++;
  }
  if (inserted !== spill.written) throw new ImportSpillCorruptError(`inserted ${inserted} rows, wrote ${spill.written}`);
  return inserted;
}
