/**
 * wiki-v2 issue 1035: upstream `extractZip` (integrations/import/utils/file.utils.ts, UPSTREAM_MODIFICATIONS §336):
 * the entry cap is 50,000 and its refusal names it (shown to the user as is), the extracted byte count is returned
 * (it bounds what the import may upload, import-budget.ts), and a nested inner zip is removed whether or not its
 * extraction succeeds.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
import * as JSZip from 'jszip';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { extractZip, MAX_ENTRIES } from '../../integrations/import/utils/file.utils';
import { importTaskError } from '../content-parse/import-limits';

jest.setTimeout(180_000);

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'extract-zip-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const zipOf = async (files: Record<string, string | Buffer>, folders = 0): Promise<Buffer> => {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  for (let i = 0; i < folders; i++) zip.folder(`d${i}`);
  return zip.generateAsync({ type: 'nodebuffer' });
};
const writeZip = (name: string, buf: Buffer) => {
  const p = join(dir, name);
  writeFileSync(p, buf);
  return p;
};

describe('wiki-v2 #1035 extractZip', () => {
  it('resolves to the bytes it extracted', async () => {
    const src = writeZip('a.zip', await zipOf({ 'docs/a.md': '# a', 'img/x.bin': Buffer.alloc(1000) }));
    const out = join(dir, 'out');
    await expect(extractZip(src, out)).resolves.toBe(3 + 1000);
  });

  it('a nested zip counts its own size and its contents, and is removed once extracted', async () => {
    const inner = await zipOf({ 'a.md': '# a' });
    const src = writeZip('a.zip', await zipOf({ 'inner.zip': inner }));
    const out = join(dir, 'out');
    await expect(extractZip(src, out)).resolves.toBe(inner.length + 3);
    expect(existsSync(join(dir, 'a.inner.zip'))).toBe(false);
    expect(readdirSync(out)).toEqual(['a.md']);
  });

  it('a nested zip whose extraction fails is removed too', async () => {
    const src = writeZip('a.zip', await zipOf({ 'inner.zip': 'not a zip at all' }));
    await expect(extractZip(src, join(dir, 'out'))).rejects.toThrow();
    expect(existsSync(join(dir, 'a.inner.zip'))).toBe(false);
  });

  it('a nested zip past the entry cap is refused and removed', async () => {
    const inner = await zipOf({}, MAX_ENTRIES + 1);
    const src = writeZip('a.zip', await zipOf({ 'inner.zip': inner }));
    await expect(extractZip(src, join(dir, 'out'))).rejects.toThrow('more than 50,000 files and folders');
    expect(existsSync(join(dir, 'a.inner.zip'))).toBe(false);
  });

  it('50,000 entries are extracted; 50,001 are refused before extraction, worded for the user with the limit', async () => {
    expect(MAX_ENTRIES).toBe(50_000);
    const atCap = writeZip('cap.zip', await zipOf({}, MAX_ENTRIES));
    await expect(extractZip(atCap, join(dir, 'cap'))).resolves.toBe(0);

    const over = writeZip('over.zip', await zipOf({}, MAX_ENTRIES + 1));
    const err = await extractZip(over, join(dir, 'over')).catch((e) => e);
    expect(err.message).toBe('Import archive has more than 50,000 files and folders; an import is limited to 50,000');
    expect(existsSync(join(dir, 'over'))).toBe(false); // nothing was extracted
    const logger = { error: jest.fn() };
    expect(importTaskError(err, { logger }).message).toBe(`Import failed: ${err.message}`);
    expect(logger.error).not.toHaveBeenCalled(); // an authored message, never the generic one
  });
});

/**
 * wiki-v2 issue 1035: the import's deadline (import-deadline.ts) reaches the extraction as a plain `AbortSignal`
 * (file.utils.ts takes no fork import): an abort closes the archive, destroys the entry being written, reads no further
 * entry, and rejects with the signal's reason (the worded deadline failure).
 */
describe('wiki-v2 #1035 extractZip stops at the import deadline', () => {
  const BIG = 96 * 1024 * 1024; // zeros: a small archive that takes a while to write out
  /** Resolves once `file` exists under `out` (polled on every turn, so the abort lands while it is being written). */
  const deflated = async (files: Record<string, string | Buffer>): Promise<Buffer> => {
    const zip = new JSZip();
    for (const [name, content] of Object.entries(files)) zip.file(name, content);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  };
  const whenWriting = async (file: string): Promise<void> => {
    while (!existsSync(file)) await new Promise((r) => setImmediate(r));
  };

  it('an abort mid-entry: rejected with the reason, the entry left unfinished, no later entry extracted', async () => {
    const src = writeZip('a.zip', await deflated({ 'a-big.bin': Buffer.alloc(BIG), 'z-after.md': '# after' }));
    const out = join(dir, 'out');
    const controller = new AbortController();
    const reason = new Error('the import took longer than 30 minutes');
    const extracting = extractZip(src, out, controller.signal);
    await whenWriting(join(out, 'a-big.bin'));
    controller.abort(reason);
    await expect(extracting).rejects.toBe(reason);
    const at = statSync(join(out, 'a-big.bin')).size;
    expect(at).toBeLessThan(BIG);
    await new Promise((r) => setTimeout(r, 500));
    expect(statSync(join(out, 'a-big.bin')).size).toBe(at); // its streams were destroyed: nothing more is written
    expect(existsSync(join(out, 'z-after.md'))).toBe(false);
  });

  it('a signal that already aborted extracts nothing', async () => {
    const src = writeZip('a.zip', await zipOf({ 'a.md': '# a' }));
    const controller = new AbortController();
    controller.abort(new Error('spent'));
    await expect(extractZip(src, join(dir, 'out'), controller.signal)).rejects.toThrow('spent');
    expect(existsSync(join(dir, 'out'))).toBe(false);
  });

  it('an abort inside a nested zip: rejected with the reason, and the inner zip is removed', async () => {
    const inner = await deflated({ 'a-big.bin': Buffer.alloc(BIG), 'z-after.md': '# after' });
    const src = writeZip('a.zip', await zipOf({ 'inner.zip': inner }));
    const out = join(dir, 'out');
    const controller = new AbortController();
    const extracting = extractZip(src, out, controller.signal);
    await whenWriting(join(out, 'a-big.bin'));
    controller.abort(new Error('deadline'));
    await expect(extracting).rejects.toThrow('deadline');
    expect(existsSync(join(dir, 'a.inner.zip'))).toBe(false);
    expect(existsSync(join(out, 'z-after.md'))).toBe(false);
  });

  it('without an abort, the signal changes nothing', async () => {
    const src = writeZip('a.zip', await zipOf({ 'docs/a.md': '# a', 'b.md': '# b' }));
    await expect(extractZip(src, join(dir, 'out'), new AbortController().signal)).resolves.toBe(6);
  });
});
