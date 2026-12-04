import { promises as fsp, mkdtempSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { drawioSvgStream } from './drawio-svg';

/**
 * wiki-v2 issue 1032: the Draw.io SVG stream (drawio-svg.ts) produces exactly upstream's `createDrawioSvg` buffer, in
 * constant memory.
 */

// Upstream's `ImportAttachmentService.createDrawioSvg` (before wiki-v2 issue 1032), its logger dropped, as the reference.
async function upstreamCreateDrawioSvg(drawioPath: string, pngPath?: string): Promise<Buffer> {
  const drawioContent = await fsp.readFile(drawioPath, 'utf-8');
  const drawioBase64 = Buffer.from(drawioContent).toString('base64');

  let imageElement = '';
  if (pngPath) {
    try {
      const pngBuffer = await fsp.readFile(pngPath);
      const pngBase64 = pngBuffer.toString('base64');

      imageElement = `<image href="data:image/png;base64,${pngBase64}" width="100%" height="100%"/>`;
    } catch {
      /* upstream logged a warning */
    }
  }

  // upstream's line ends in a space after the xmlns value (kept explicit, so no editor trims it)
  const TRAILING_SPACE = ' ';
  const svgContent = `<?xml version="1.0" encoding="UTF-8"?>
      <svg xmlns="http://www.w3.org/2000/svg"${TRAILING_SPACE}
      xmlns:xlink="http://www.w3.org/1999/xlink"
      width="600"
      height="400"
      viewBox="0 0 600 400"
      content="${drawioBase64}">${imageElement}</svg>`;

  return Buffer.from(svgContent, 'utf-8');
}

const DIR = mkdtempSync(path.join(os.tmpdir(), 'ccc-drawio-svg-'));
afterAll(() => fsp.rm(DIR, { recursive: true, force: true }));

async function streamed(drawio: string, png?: string) {
  const svg = drawioSvgStream(drawio, png);
  const chunks: Buffer[] = [];
  for await (const c of svg.stream) chunks.push(Buffer.from(c));
  return { bytes: Buffer.concat(chunks), length: svg.bytes(), previewMissing: svg.previewMissing() };
}

function file(name: string, bytes: Buffer | string): string {
  const abs = path.join(DIR, name);
  writeFileSync(abs, bytes);
  return abs;
}

describe('drawioSvgStream', () => {
  let seed = 1032;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const CHUNK = 64 * 1024;

  const contents: Array<[string, Buffer]> = [
    ['empty', Buffer.alloc(0)],
    ['ascii xml', Buffer.from('<mxfile><diagram>conf</diagram></mxfile>\n')],
    ['BOM', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<mxfile/>')])],
    // a 4-byte character straddling the 64 KiB read boundary, and one of 2 and 3 bytes after it
    ['split character', Buffer.concat([Buffer.alloc(CHUNK - 2, 0x61), Buffer.from('😀é€', 'utf8'), Buffer.alloc(10, 0x62)])],
    // invalid UTF-8 (lone continuation, truncated sequence, overlong), including at the boundary
    ['invalid bytes', Buffer.concat([Buffer.alloc(CHUNK - 1, 0x61), Buffer.from([0xf0, 0x9f]), Buffer.from([0x80, 0xc0, 0xaf, 0xe2, 0x28, 0xa1])])],
    ['random 300 KB', Buffer.from(Array.from({ length: 300_000 }, () => rand(256)))],
    ['random text 200 KB', Buffer.from(Array.from({ length: 50_000 }, () => ['a', 'é', '€', '😀', '\n'][rand(5)]).join(''), 'utf8')],
  ];

  it.each(contents)('%s: the same bytes and length as upstream, with and without a preview', async (_label, content) => {
    const drawio = file(`d-${_label}.drawio`, content);
    const png = file(`p-${_label}.png`, Buffer.from(Array.from({ length: 70_001 }, () => rand(256))));
    for (const preview of [png, undefined, path.join(DIR, 'missing.png'), DIR /* a directory */]) {
      const expected = await upstreamCreateDrawioSvg(drawio, preview);
      const got = await streamed(drawio, preview);
      expect(got.bytes.equals(expected)).toBe(true);
      expect(got.length).toBe(expected.length);
      expect(got.previewMissing).toBe(preview !== undefined && preview !== png);
    }
  });

  it('a .drawio file that cannot be opened fails the stream (the upload fails)', async () => {
    await expect(streamed(path.join(DIR, 'nope.drawio'))).rejects.toThrow();
  });

  it('memory stays flat: 64 MiB of diagram is never held at once', async () => {
    const big = path.join(DIR, 'big.drawio');
    const fh = await fsp.open(big, 'w');
    await fh.truncate(64 * 1024 * 1024);
    await fh.close();
    const svg = drawioSvgStream(big);
    let largest = 0;
    let total = 0;
    for await (const c of svg.stream) {
      largest = Math.max(largest, c.length);
      total += c.length;
    }
    expect(total).toBe(svg.bytes());
    expect(largest).toBeLessThanOrEqual(128 * 1024); // one read's base64, never the file's
  });
});
