import { promises as fs, existsSync } from 'fs';
import { tmpdir } from 'os';
import { dirname } from 'path';
import {
  createImportPageSpill,
  disposeImportPageSpill,
  ImportPageSpill,
  IMPORT_SPILL_MAX_BYTES,
  ImportSpillCorruptError,
  insertSpilledImportPages,
} from './import-page-spill';
import { ImportTaskFailure } from '../content-parse/import-limits';

/**
 * wiki-v2 #1051: the zip import's page spill (seam #176). Pages converted outside any transaction are appended here
 * and read back, in order, by the one short insert transaction. These pin what the import's all-or-nothing rests on:
 * the rows read back are exactly the rows written (bytes of `ydoc` included), in order, and a short, truncated or
 * reordered file is refused, never read as a shorter import. The seam itself is pinned in import-limits.seams.spec.ts,
 * the transaction on real Postgres in import-spill.pg.spec.ts.
 *
 * `IMPORT_SPILL_BENCH=1` also prints the write/read cost of a large spill (no assertion on time).
 */
const logger = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });
const pathOf = (spill: ImportPageSpill): string => (spill as unknown as { path: string }).path;

const page = (i: number, extra: Record<string, unknown> = {}) =>
  ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    slugId: `slug${i}`,
    title: `Page ${i} — “quoted”\nwith a newline and   a separator`,
    icon: null,
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `line\n${i}` }] }] },
    textContent: `line\n${i}`,
    ydoc: Buffer.from([0, 10, 13, 255, i & 0xff, 0x0a]),
    position: `a${i}`,
    spaceId: 'space-1',
    workspaceId: 'ws-1',
    creatorId: 'user-1',
    lastUpdatedById: 'user-1',
    parentPageId: i > 0 ? `00000000-0000-4000-8000-${String(i - 1).padStart(12, '0')}` : null,
    ...extra,
  }) as any;

async function readAll(spill: ImportPageSpill) {
  const out: Array<{ filePath: string; page: any }> = [];
  for await (const row of spill.read()) out.push(row);
  return out;
}

describe('import page spill (wiki-v2 #1051)', () => {
  it('reads back every row in the order written, ydoc bytes and every field intact', async () => {
    const log = logger();
    const spill = await createImportPageSpill(log);
    try {
      const pages = [page(0), page(1), page(2, { icon: '📄', ydoc: null })];
      for (const [i, p] of pages.entries()) await spill.append(`docs/p${i}.html`, p);
      expect(spill.written).toBe(3);
      const rows = await readAll(spill);
      expect(rows.map((r) => r.filePath)).toEqual(['docs/p0.html', 'docs/p1.html', 'docs/p2.html']);
      rows.forEach((r, i) => {
        const { ydoc, ...rest } = r.page;
        const { ydoc: want, ...wantRest } = pages[i];
        expect(rest).toEqual(wantRest);
        if (want === null) expect(ydoc).toBeNull();
        else {
          expect(Buffer.isBuffer(ydoc)).toBe(true);
          expect(Buffer.compare(ydoc, want)).toBe(0);
        }
      });
      expect(log.log).toHaveBeenCalledWith(expect.stringMatching(/^IMPORT_SPILL rows=3 bytes=\d+ writeMs=\d+ readMs=\d+$/));
    } finally {
      await spill.dispose();
    }
  });

  it('lives in its own temporary file (mode 0600, in the OS temp directory), removed by dispose', async () => {
    const spill = await createImportPageSpill(logger());
    await spill.append('a.html', page(0));
    const file = pathOf(spill);
    expect(await fs.realpath(dirname(file))).toBe(await fs.realpath(tmpdir()));
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    await spill.dispose();
    expect(existsSync(file)).toBe(false);
    await spill.dispose(); // idempotent
  });

  it('rows spanning many read chunks (a page of several MiB) read back whole', async () => {
    const spill = await createImportPageSpill(logger());
    try {
      const big = Buffer.alloc(3 * 1024 * 1024 + 17, 0x0a); // newline bytes: base64 carries none
      await spill.append('big.html', page(0, { ydoc: big, textContent: 'x'.repeat(2 * 1024 * 1024) }));
      await spill.append('small.html', page(1));
      const rows = await readAll(spill);
      expect(rows).toHaveLength(2);
      expect(Buffer.compare(rows[0].page.ydoc, big)).toBe(0);
      expect(rows[0].page.textContent).toHaveLength(2 * 1024 * 1024);
    } finally {
      await spill.dispose();
    }
  });

  it('a truncated spill (the last row without its end) is refused, never read as a shorter import', async () => {
    const spill = await createImportPageSpill(logger());
    try {
      for (let i = 0; i < 3; i++) await spill.append(`p${i}.html`, page(i));
      await (spill as any).writer.close();
      (spill as any).writer = null;
      const { size } = await fs.stat(pathOf(spill));
      await fs.truncate(pathOf(spill), size - 5);
      await expect(readAll(spill)).rejects.toThrow(new ImportSpillCorruptError('row 2 has no end'));
    } finally {
      await spill.dispose();
    }
  });

  it('a spill missing whole rows is refused (rows read must equal rows written)', async () => {
    const spill = await createImportPageSpill(logger());
    try {
      for (let i = 0; i < 3; i++) await spill.append(`p${i}.html`, page(i));
      await (spill as any).writer.close();
      (spill as any).writer = null;
      const text = await fs.readFile(pathOf(spill), 'utf8');
      await fs.writeFile(pathOf(spill), text.split('\n').slice(0, 2).join('\n') + '\n'); // exactly one row gone
      await expect(readAll(spill)).rejects.toThrow(new ImportSpillCorruptError('read 2 rows, wrote 3'));
    } finally {
      await spill.dispose();
    }
  });

  it('a reordered or damaged row is refused', async () => {
    for (const damage of [
      (lines: string[]) => [lines[1], lines[0], lines[2]], // out of sequence
      (lines: string[]) => [lines[0], '{"seq":1,', lines[2]], // not JSON
      (lines: string[]) => [lines[0], JSON.stringify({ ...JSON.parse(lines[1]), ydoc: 7 }), lines[2]], // malformed ydoc
    ]) {
      const spill = await createImportPageSpill(logger());
      try {
        for (let i = 0; i < 3; i++) await spill.append(`p${i}.html`, page(i));
        await (spill as any).writer.close();
        (spill as any).writer = null;
        const lines = (await fs.readFile(pathOf(spill), 'utf8')).split('\n').filter(Boolean);
        await fs.writeFile(pathOf(spill), damage(lines).join('\n') + '\n');
        await expect(readAll(spill)).rejects.toBeInstanceOf(ImportSpillCorruptError);
      } finally {
        await spill.dispose();
      }
    }
  });

  it('wiki-v2 #1066: a row rewritten in place (well-formed, in sequence) is refused by the running hash, after the rows read', async () => {
    const spill = await createImportPageSpill(logger());
    try {
      for (let i = 0; i < 3; i++) await spill.append(`p${i}.html`, page(i));
      await (spill as any).writer.close();
      (spill as any).writer = null;
      const lines = (await fs.readFile(pathOf(spill), 'utf8')).split('\n').filter(Boolean);
      const other = JSON.parse(lines[1]);
      other.page = { ...other.page, workspaceId: 'ws-other', spaceId: 'space-other' };
      await fs.writeFile(pathOf(spill), [lines[0], JSON.stringify(other), lines[2]].join('\n') + '\n');
      const seen: string[] = [];
      const err = await (async () => {
        for await (const row of spill.read()) seen.push(row.page.workspaceId);
      })().catch((e) => e);
      expect(err).toEqual(new ImportSpillCorruptError('the rows differ from the rows written'));
      expect(seen).toEqual(['ws-1', 'ws-other', 'ws-1']); // refused at the end, where the caller's COMMIT is still ahead
    } finally {
      await spill.dispose();
    }
  });

  it('wiki-v2 #1066: past its byte cap the spill refuses the append with a worded failure, and writes nothing more', async () => {
    const spill = await createImportPageSpill(logger(), { maxBytes: 1_000 });
    try {
      await spill.append('a.html', page(0));
      const { size } = await fs.stat(pathOf(spill));
      const err = await spill.append('b.html', page(1, { title: 'x'.repeat(1_000) })).catch((e) => e);
      expect(err).toBeInstanceOf(ImportTaskFailure);
      expect(err.message).toBe(
        'Import failed: the converted pages of this archive are larger than an import may hold (1000 bytes). ' +
          'Split the export into smaller exports and import them one at a time.',
      );
      expect(spill.written).toBe(1);
      expect((await fs.stat(pathOf(spill))).size).toBe(size);
      expect(IMPORT_SPILL_MAX_BYTES).toBe(4 * 1024 ** 3);
    } finally {
      await spill.dispose();
    }
  });

  it('wiki-v2 #1066: the cap is inclusive: a spill of exactly maxBytes is accepted, one byte over is refused', async () => {
    const probe = await createImportPageSpill(logger());
    let rowBytes: number;
    try {
      await probe.append('a.html', page(0));
      rowBytes = (await fs.stat(pathOf(probe))).size;
    } finally {
      await probe.dispose();
    }
    const exact = await createImportPageSpill(logger(), { maxBytes: rowBytes });
    try {
      await exact.append('a.html', page(0));
      expect(exact.written).toBe(1);
      expect((await fs.stat(pathOf(exact))).size).toBe(rowBytes);
    } finally {
      await exact.dispose();
    }
    const under = await createImportPageSpill(logger(), { maxBytes: rowBytes - 1 });
    try {
      const err = await under.append('a.html', page(0)).catch((e) => e);
      expect(err).toBeInstanceOf(ImportTaskFailure);
      expect(err.message).toContain(`(${rowBytes - 1} bytes)`);
      expect(under.written).toBe(0);
    } finally {
      await under.dispose();
    }
  });

  it('wiki-v2 #1066: the production cap names itself in GB', async () => {
    const spill = await createImportPageSpill(logger());
    try {
      // The bytes already held, set rather than written: the wording is the case, not 4 GiB of disk.
      (spill as any).bytes = IMPORT_SPILL_MAX_BYTES - 1;
      const err = await spill.append('a.html', page(0)).catch((e) => e);
      expect(err).toBeInstanceOf(ImportTaskFailure);
      expect(err.message).toContain('larger than an import may hold (4 GB).');
      expect(spill.written).toBe(0);
    } finally {
      await spill.dispose();
    }
  });

  it('is read once, and refuses appends once read', async () => {
    const spill = await createImportPageSpill(logger());
    try {
      await spill.append('a.html', page(0));
      await readAll(spill);
      await expect(spill.append('b.html', page(1))).rejects.toThrow(/no longer writable/);
      await expect(readAll(spill)).rejects.toThrow(/read once/);
    } finally {
      await spill.dispose();
    }
  });

  it('an empty spill reads nothing', async () => {
    const spill = await createImportPageSpill(logger());
    expect(await readAll(spill)).toEqual([]);
    await spill.dispose();
  });

  it('dispose never throws: a failing close or unlink is logged', async () => {
    const log = logger();
    const spill = await createImportPageSpill(log);
    await spill.append('a.html', page(0));
    const writer = (spill as any).writer;
    const realClose = writer.close.bind(writer);
    writer.close = async () => {
      await realClose(); // the descriptor is released (an unclosed FileHandle is an error at garbage collection)
      throw new Error('EIO on close');
    };
    (spill as any).cleanup = async () => {
      throw new Error('EBUSY on unlink');
    };
    await expect(spill.dispose()).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('IMPORT_SPILL_CLEANUP_FAILED step=close'));
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('IMPORT_SPILL_CLEANUP_FAILED step=unlink'));
    await fs.rm(pathOf(spill), { force: true });
  });

  it('disposeImportPageSpill never throws, even for a spill whose dispose does, and accepts none', async () => {
    const log = logger();
    await disposeImportPageSpill(undefined, log);
    await disposeImportPageSpill({ dispose: async () => Promise.reject(new Error('boom')) } as any, log);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('IMPORT_SPILL_CLEANUP_FAILED step=dispose: boom'));
  });

  describe('insertSpilledImportPages', () => {
    const fakeTrx = () => {
      const inserted: any[] = [];
      return { inserted, trx: { insertInto: (t: string) => ({ values: (v: any) => ({ execute: async () => void inserted.push({ t, ...v }) }) }) } as any };
    };

    it('inserts in spill order, rebuilding the root chain from the in-transaction position and keeping child positions', async () => {
      const spill = await createImportPageSpill(logger());
      try {
        const roots = [page(10, { parentPageId: null, position: 'a0' }), page(11, { parentPageId: null, position: 'a1' })];
        const child = page(12, { parentPageId: roots[0].id, position: 'Zz' });
        for (const p of [roots[0], roots[1], child]) await spill.append(`${p.slugId}.html`, p);
        const { inserted, trx } = fakeTrx();
        const files: string[] = [];
        const n = await insertSpilledImportPages(trx, spill, {
          rootPages: [roots[1], roots[0]], // the sorted sibling order decides the chain, not the spill order
          firstRootPosition: async () => 'a5',
          onFile: (f) => files.push(f),
        });
        expect(n).toBe(3);
        expect(inserted.map((r) => r.id)).toEqual([roots[0].id, roots[1].id, child.id]);
        expect(inserted.every((r) => r.t === 'pages')).toBe(true);
        const pos = new Map(inserted.map((r) => [r.id, r.position]));
        expect(pos.get(roots[1].id)).toBe('a5'); // first in sibling order
        expect(pos.get(roots[0].id) > 'a5').toBe(true); // after it
        expect(pos.get(child.id)).toBe('Zz'); // as spilled
        expect(files).toEqual(['slug10.html', 'slug11.html', 'slug12.html']);
      } finally {
        await spill.dispose();
      }
    });

    it('asks for the first root position only when there are root pages', async () => {
      const spill = await createImportPageSpill(logger());
      try {
        await spill.append('c.html', page(5));
        const first = jest.fn(async () => 'a5');
        await insertSpilledImportPages(fakeTrx().trx, spill, { rootPages: [], firstRootPosition: first, onFile: () => undefined });
        expect(first).not.toHaveBeenCalled();
      } finally {
        await spill.dispose();
      }
    });

    it('a spill that yields fewer rows than were written fails (nothing may commit)', async () => {
      const real = await createImportPageSpill(logger());
      try {
        for (let i = 0; i < 2; i++) await real.append(`p${i}.html`, page(i));
        const short: ImportPageSpill = {
          append: (f, p) => real.append(f, p),
          get written() {
            return real.written;
          },
          read: async function* () {
            for await (const row of real.read()) {
              yield row;
              return; // stops after one row
            }
          },
          dispose: () => real.dispose(),
        };
        await expect(
          insertSpilledImportPages(fakeTrx().trx, short, { rootPages: [], firstRootPosition: async () => 'a0', onFile: () => undefined }),
        ).rejects.toThrow(new ImportSpillCorruptError('inserted 1 rows, wrote 2'));
      } finally {
        await real.dispose();
      }
    });
  });

  (process.env.IMPORT_SPILL_BENCH === '1' ? it : it.skip)('bench: 40,000 pages of about 11 KiB each', async () => {
    const spill = await createImportPageSpill(logger());
    try {
      const body = 'lorem ipsum dolor sit amet '.repeat(150);
      const t0 = performance.now();
      for (let i = 0; i < 40_000; i++) {
        await spill.append(`p${i}.html`, page(i, { textContent: body, content: { type: 'doc', content: [{ type: 'text', text: body }] }, ydoc: Buffer.alloc(2048, i & 0xff) }));
      }
      const t1 = performance.now();
      let n = 0;
      for await (const _row of spill.read()) n++;
      const t2 = performance.now();
      const { size } = await fs.stat(pathOf(spill));
      // eslint-disable-next-line no-console
      console.log(`IMPORT_SPILL_BENCH rows=${n} bytes=${size} writeMs=${Math.round(t1 - t0)} readMs=${Math.round(t2 - t1)}`);
      expect(n).toBe(40_000);
    } finally {
      await spill.dispose();
    }
  }, 300_000);
});
