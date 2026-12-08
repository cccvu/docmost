/**
 * wiki-v2 issue 1035: one zip import's upload budget (import-budget.ts) and the import caps it shares with the
 * extractor and the tree build (import-bounds.ts).
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MAX_ENTRIES } from '../../integrations/import/utils/file.utils';
import { ImportTaskFailure } from '../content-parse/import-limits';
import { drawioSvgStream } from './drawio-svg';
import {
  attachmentBytesFromEnv,
  drawioSvgMaxBytes,
  ImportBudget,
  importUploadByteCap,
} from './import-budget';
import {
  MAX_IMPORT_METADATA_ENTRIES,
  MAX_IMPORT_PAGES,
  MAX_IMPORT_UPLOAD_BYTES,
  MAX_IMPORT_UPLOADS,
} from './import-bounds';
import type { CheckedImportUpload } from './import-replies';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

const refusal = (fn: () => unknown): ImportTaskFailure => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ImportTaskFailure);
    return err as ImportTaskFailure;
  }
  throw new Error('expected a refusal');
};

describe('wiki-v2 #1035 the import caps', () => {
  it('are the documented numbers', () => {
    expect(MAX_IMPORT_PAGES).toBe(10_000);
    expect(MAX_IMPORT_UPLOADS).toBe(25_000);
    expect(MAX_IMPORT_UPLOAD_BYTES).toBe(2 * GiB);
    expect(MAX_IMPORT_METADATA_ENTRIES).toBe(50_000);
  });

  it("the metadata entry cap IS the extractor's entry cap (upstream file.utils.ts keeps its own literal)", () => {
    expect(MAX_ENTRIES).toBe(MAX_IMPORT_METADATA_ENTRIES);
  });
});

describe('wiki-v2 #1035 attachmentBytesFromEnv (FILE_UPLOAD_SIZE_LIMIT, the editor upload limit)', () => {
  it.each([
    [undefined, 50 * MiB],
    ['50mb', 50 * MiB],
    ['10mb', 10 * MiB],
    ['1gb', GiB],
    ['2048', 2048],
  ])('%p → %p bytes', (raw, want) => {
    expect(attachmentBytesFromEnv(raw)).toBe(want);
  });

  it.each(['', 'lots', '0', '0mb', '-5mb', 'NaN', '99999999999999999999tb'])(
    'an invalid value %p fails closed to 50 MiB, never open',
    (raw) => {
      expect(attachmentBytesFromEnv(raw)).toBe(50 * MiB);
    },
  );
});

describe('wiki-v2 #1035 importUploadByteCap: min(2 GiB, max(256 MiB, 4 × the extracted bytes))', () => {
  it.each([
    [0, 256 * MiB],
    [10 * MiB, 256 * MiB],
    [64 * MiB, 256 * MiB],
    [100 * MiB, 400 * MiB],
    [512 * MiB, 2 * GiB],
    [5 * GiB, 2 * GiB],
  ])('%p extracted → %p', (extracted, want) => {
    expect(importUploadByteCap(extracted)).toBe(want);
  });

  it('a missing or invalid count takes the floor', () => {
    expect(importUploadByteCap(Number.NaN)).toBe(256 * MiB);
    expect(importUploadByteCap(-1)).toBe(256 * MiB);
  });
});

describe('wiki-v2 #1035 ImportBudget.charge', () => {
  const file = (name: string, bytes: number) => ({ name, bytes });

  it('uploads per import: the 25,000th passes, the 25,001st refuses naming the limit and the page', () => {
    const budget = new ImportBudget({ maxAttachmentBytes: 50 * MiB });
    const many = (n: number) => Array.from({ length: n }, (_, i) => file(`a/${i}.png`, 0));
    budget.charge('docs/one.md', many(MAX_IMPORT_UPLOADS - 1));
    budget.charge('docs/two.md', many(1)); // exactly at the limit
    const err = refusal(() => budget.charge('docs/three.md', many(1)));
    expect(err.message).toBe(
      "Import failed: 'docs/three.md' would take this import past 25,000 attachment uploads; an import is limited to " +
        '25,000 attachment uploads, and a file referenced from several pages is uploaded once for each page. Split the ' +
        'export into smaller exports and import them one at a time.',
    );
  });

  it('bytes per import: up to the cap passes, one byte more refuses naming the cap and that repeats count per page', () => {
    const budget = new ImportBudget({ extractedBytes: 0, maxAttachmentBytes: 256 * MiB });
    budget.charge('a.md', [file('logo.png', 200 * MiB)]);
    budget.charge('b.md', [file('logo.png', 56 * MiB)]); // 256 MiB: exactly at the cap
    const err = refusal(() => budget.charge('c.md', [file('logo.png', 1)]));
    // wiki-v2 issue 1080: the cap is named once, with how it was set
    expect(err.message).toBe(
      "Import failed: 'c.md' would take this import's attachments past 256 MB (4 times the archive's unpacked size, " +
        'at least 256 MB and at most 2 GB); a file referenced from several pages counts once for each page. Split the ' +
        'export into smaller exports and import them one at a time.',
    );
  });

  it('bytes per import: the cap follows what the archive held', () => {
    const budget = new ImportBudget({ extractedBytes: 100 * MiB, maxAttachmentBytes: 400 * MiB });
    budget.charge('a.md', [file('a.bin', 400 * MiB)]);
    expect(refusal(() => budget.charge('b.md', [file('b.bin', 1)])).message).toContain("attachments past 400 MB (4 times the archive's");
  });

  it('bytes per attachment: at the limit passes; one byte more refuses the whole import, naming up to 3 files', () => {
    const budget = new ImportBudget({ maxAttachmentBytes: 50 * MiB });
    budget.charge('a.md', [file('docs/ok.mp4', 50 * MiB)]);
    const err = refusal(() =>
      budget.charge('docs/b.md', [
        file('docs/v1.mp4', 50 * MiB + 1),
        file('docs/fine.png', 10),
        file('docs/v2.mp4', 70 * MiB),
        file('docs/v3.mp4', 80 * MiB),
        file('docs/v4.mp4', 90 * MiB),
      ]),
    );
    expect(err.message).toBe(
      "Import failed: 'docs/b.md' attaches 'docs/v1.mp4' (50.1 MB), 'docs/v2.mp4' (70 MB), 'docs/v3.mp4' (80 MB), and " +
        '1 more; each attachment in an import is limited to 50 MB',
    );
  });

  it('a refused page is not charged (nothing of it is counted against the next check)', () => {
    const budget = new ImportBudget({ maxAttachmentBytes: 10 });
    refusal(() => budget.charge('a.md', [file('x', 5), file('big', 11)]));
    budget.charge('b.md', Array.from({ length: MAX_IMPORT_UPLOADS }, () => file('x', 0)));
  });

  it('names only archive paths, with control characters removed and long names shortened', () => {
    const budget = new ImportBudget({ maxAttachmentBytes: 1 });
    const err = refusal(() => budget.charge('p\u0000.md', [file(`${'d/'.repeat(100)}x\u0007.png`, 2)]));
    expect(err.message).not.toMatch(/[\u0000-\u001f]/);
    expect(err.message).toContain("'p.md'");
    expect(err.message).toContain("'…");
  });
});

describe('wiki-v2 #1035 ImportBudget.chargeUploads: sizes from the extracted files', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'import-budget-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const upload = (rel: string): CheckedImportUpload => ({
    kind: 'file',
    abs: join(dir, rel),
    storageFilePath: `ws/files/id/${rel}`,
    attachmentId: 'id',
    fileNameWithExt: rel,
    ext: '.bin',
  });

  it('a file is charged its size on disk, named by its path in the archive', async () => {
    writeFileSync(join(dir, 'big.bin'), Buffer.alloc(11));
    const budget = new ImportBudget({ maxAttachmentBytes: 10 });
    const err = await budget.chargeUploads('p.md', dir, [upload('big.bin')]).catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toContain("'big.bin' (11 bytes)");
  });

  it('a file that cannot be read is charged nothing here (its upload fails and names it)', async () => {
    const budget = new ImportBudget({ maxAttachmentBytes: 10 });
    await expect(budget.chargeUploads('p.md', dir, [upload('missing.bin')])).resolves.toBeUndefined();
  });

  it('a Draw.io SVG is charged its upper bound: 4 × .drawio + base64 of the PNG + 1 KiB', () => {
    expect(drawioSvgMaxBytes(0, 0)).toBe(1024);
    expect(drawioSvgMaxBytes(10, 0)).toBe(40 + 1024);
    expect(drawioSvgMaxBytes(0, 1)).toBe(4 + 1024);
    expect(drawioSvgMaxBytes(3, 3)).toBe(12 + 4 + 1024);
    expect(drawioSvgMaxBytes(1000, 1000)).toBe(4000 + 1336 + 1024);
  });

  it('an all-0xFF .drawio (every byte becomes U+FFFD, 3 bytes) stores no more than its charge', async () => {
    for (const [d, p] of [
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 5],
      [65_537, 100_000],
    ]) {
      writeFileSync(join(dir, 'd.drawio'), Buffer.alloc(d, 0xff));
      writeFileSync(join(dir, 'd.png'), Buffer.alloc(p, 0xff));
      const svg = drawioSvgStream(join(dir, 'd.drawio'), join(dir, 'd.png'));
      for await (const _ of svg.stream); // eslint-disable-line @typescript-eslint/no-unused-vars
      expect(svg.bytes()).toBeGreaterThan(4 * d); // the bound is tight on the .drawio part
      expect(svg.bytes()).toBeLessThanOrEqual(drawioSvgMaxBytes(d, p));
    }
  });

  it('a Draw.io pair is checked at its bound against the per-attachment limit, named by its .drawio', async () => {
    writeFileSync(join(dir, 'd.drawio'), Buffer.alloc(100));
    writeFileSync(join(dir, 'd.png'), Buffer.alloc(30));
    const drawio: CheckedImportUpload = {
      kind: 'drawio-svg',
      drawioAbs: join(dir, 'd.drawio'),
      pngAbs: join(dir, 'd.png'),
      storageFilePath: 'ws/files/id/diagram.drawio.svg',
      attachmentId: 'id',
      fileName: 'diagram.drawio.svg',
    };
    const bound = drawioSvgMaxBytes(100, 30);
    await new ImportBudget({ maxAttachmentBytes: bound }).chargeUploads('p.md', dir, [drawio]);
    const err = await new ImportBudget({ maxAttachmentBytes: bound - 1 }).chargeUploads('p.md', dir, [drawio]).catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toContain("'d.drawio' (up to 1.5 KB as a diagram image)");
    // a missing preview counts nothing for it
    const noPng = { ...drawio, pngAbs: join(dir, 'none.png') };
    await new ImportBudget({ maxAttachmentBytes: drawioSvgMaxBytes(100, 0) }).chargeUploads('p.md', dir, [noPng]);
  });
});
