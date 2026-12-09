import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertZipArchiveWithinBounds } from '../content-parse/import-limits';
import { buildAttachmentCandidates, collectMarkdownAndHtmlFiles } from '../../integrations/import/utils/import.utils';
import { ImportSlicer } from './import-slices';

/**
 * wiki-v2 issue 1032: the zip pre-flight's walks over the archive (upstream's `collectMarkdownAndHtmlFiles` and
 * `buildAttachmentCandidates`, UPSTREAM_MODIFICATIONS §335, and `assertZipArchiveWithinBounds`) pause once a slice's
 * budget is spent, with the same results: an archive may hold 50,000 entries (wiki-v2 issue 1035), and an unsliced
 * walk over a flat folder of 250,000 is one synchronous loop of ~0.1–0.25 s on a laptop.
 */
let dir: string;
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccc-import-walk-'));
  await fs.mkdir(path.join(dir, 'sub', 'deeper'), { recursive: true });
  const files = [
    ...Array.from({ length: 300 }, (_, i) => `p${i}.md`),
    ...Array.from({ length: 200 }, (_, i) => `sub/a${i}.png`),
    'sub/page.html',
    'sub/deeper/x.HTML',
    'sub/deeper/y.txt',
  ];
  await Promise.all(files.map((f) => fs.writeFile(path.join(dir, f), 'x')));
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

/** A slicer of `units` per slice whose pauses are counted (and still turn the event loop). */
const counting = (units: number) => new ImportSlicer(units);

describe('the archive walks run in slices, with the same results', () => {
  it('collectMarkdownAndHtmlFiles', async () => {
    const whole = await collectMarkdownAndHtmlFiles(dir, counting(1e9));
    const slicer = counting(16);
    const sliced = await collectMarkdownAndHtmlFiles(dir, slicer);
    expect(sliced).toEqual(whole);
    expect(whole).toHaveLength(302);
    expect(slicer.pauses).toBeGreaterThan(10);
    expect(slicer.maxSlice).toBeLessThanOrEqual(16);
  });

  it('buildAttachmentCandidates', async () => {
    const whole = await buildAttachmentCandidates(dir, counting(1e9));
    const slicer = counting(16);
    const sliced = await buildAttachmentCandidates(dir, slicer);
    expect([...sliced]).toEqual([...whole]);
    expect(whole.size).toBe(201);
    expect(slicer.pauses).toBeGreaterThan(10);
    expect(slicer.maxSlice).toBeLessThanOrEqual(16);
  });

  it('assertZipArchiveWithinBounds', async () => {
    const files = await collectMarkdownAndHtmlFiles(dir);
    const slicer = counting(16);
    await expect(assertZipArchiveWithinBounds(dir, files, slicer)).resolves.toBeUndefined();
    expect(slicer.pauses).toBeGreaterThan(10);
    expect(slicer.maxSlice).toBeLessThanOrEqual(16);
  });
});
