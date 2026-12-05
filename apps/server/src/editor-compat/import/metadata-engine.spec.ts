// `import-formatter` (loaded with the op table) pulls the ESM-only `@sindresorhus/slugify`, which jest does not transform.
jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase() }));

// The `import-metadata` op as the converter child dispatches it (the op table's own handler), in process, with the
// payload and the result structured-cloned as IPC does. import-golden.child.spec.ts covers the real child process.
jest.mock('../content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../content-parse/content-parse.service');
  return {
    ...actual,
    runImportOp: async (op: string, payload: unknown) => {
      const { IMPORT_PREPASS_OPS } = jest.requireActual('./import-prepass');
      const reply = await IMPORT_PREPASS_OPS[op]({ id: 1, op, payload: structuredClone(payload), maxChars: 1 << 30 });
      if (!reply.ok) {
        const { ContentTooComplexException } = actual;
        const { importBoundMessage } = jest.requireActual('./import-bounds');
        throw new ContentTooComplexException(importBoundMessage(reply.detail, reply.limit));
      }
      return structuredClone(reply.result);
    },
  };
});

import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { encodeFilePath, readDocmostMetadata } from '../../integrations/import/utils/import.utils';
import { MAX_IMPORT_METADATA_ENTRIES } from './import-bounds';
import { encodeImportPath } from './import-metadata';
import { readImportMetadata } from './metadata-engine';

/**
 * wiki-v2 issue 1032: a Docmost export's metadata is parsed in the converter child (import-metadata.ts) and the engine
 * rebuilds only the entries the zip import looks up (metadata-engine.ts). For every key the import reads — each page
 * file, and `<folder>.md` for each folder holding a page file — the answer is upstream's `readDocmostMetadata`'s.
 */
const QUEUE = { principal: 'user:u', waitMs: 1, batch: true } as any;
let dir: string;

async function archive(files: string[], metadata: unknown): Promise<string[]> {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccc-import-metadata-'));
  for (const f of files) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true });
    await fs.writeFile(path.join(dir, f), '<p>x</p>');
  }
  if (metadata !== undefined) {
    await fs.writeFile(path.join(dir, 'docmost-metadata.json'), typeof metadata === 'string' ? metadata : JSON.stringify(metadata));
  }
  return files.map((f) => path.join(dir, f));
}
afterEach(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

const entry = (icon: unknown, position: unknown) => ({ pageId: 'p', slugId: 's', icon, position, parentPath: null, createdAt: '', updatedAt: '' });

describe('readImportMetadata (the import-metadata op) reads what upstream read, for every key the import looks up', () => {
  const files = ['Home.md', 'Guide.md', 'Guide/Child Page.md', 'Folder/Only Child.md', 'Deep/a/b/Leaf é.md', 'Notes 100%.md'];
  const lookedUp = [
    ...files,
    // folders holding a page file: a placeholder page (or a Notion claim) reads `<folder>.md`
    'Guide.md', 'Folder.md', 'Deep.md', 'Deep/a.md', 'Deep/a/b.md',
  ].map(encodeFilePath);

  it('a Docmost export: icons and positions of pages and placeholder folders; nothing else crosses', async () => {
    const pages: Record<string, unknown> = {};
    lookedUp.forEach((k, i) => (pages[k] = entry(i % 2 ? '📄' : null, `a${i}`)));
    pages['Unrelated.md'] = entry('x', 'b0'); // no such page
    pages['Folder/Only%20Child.md'.replace('%20', ' ')] = entry('x', 'b1'); // not canonically encoded
    pages['Guide.html'] = entry('x', 'b2'); // never looked up
    const abs = await archive(files, { exportedAt: '', source: 'docmost', version: '1', pages });
    const ours = (await readImportMetadata(dir, abs, QUEUE))!;
    const theirs = (await readDocmostMetadata(dir))!;
    for (const key of lookedUp) {
      expect([key, ours.pages[key]?.icon ?? null, ours.pages[key]?.position]).toEqual([key, theirs.pages[key]?.icon ?? null, theirs.pages[key]?.position]);
    }
    expect(Object.keys(ours.pages).sort()).toEqual([...new Set(lookedUp)].sort());
  });

  it.each([
    ['no metadata file', undefined],
    ['not JSON', '{"source":"docmost","pages":'],
    ['not a Docmost export', { source: 'other', pages: { 'Home.md': entry('x', 'a') } }],
    ['no pages', { source: 'docmost' }],
  ])('%s: none, as upstream', async (_label, metadata) => {
    const abs = await archive(['Home.md'], metadata);
    expect(await readDocmostMetadata(dir)).toBeNull();
    expect(await readImportMetadata(dir, abs, QUEUE)).toBeNull();
  });

  it('a value that is not a string reads as absent (an export writes strings)', async () => {
    const abs = await archive(['Home.md'], { source: 'docmost', pages: { 'Home.md': entry({ a: 1 }, 7) } });
    expect((await readImportMetadata(dir, abs, QUEUE))!.pages['Home.md']).toEqual({ icon: null, position: null });
  });

  it('`pages` as an array or with prototype-like keys never reaches a prototype', async () => {
    const abs = await archive(['__proto__.md', 'constructor.md'], {
      source: 'docmost',
      pages: { '__proto__.md': entry('i', 'a'), 'toString.md': entry('j', 'b') },
    });
    const ours = (await readImportMetadata(dir, abs, QUEUE))!;
    expect(ours.pages['__proto__.md']).toEqual({ icon: 'i', position: 'a' });
    expect(ours.pages['constructor.md']).toBeUndefined();
    expect(Object.getPrototypeOf(ours.pages)).toBeNull();
    const arr = await archive(['Home.md'], { source: 'docmost', pages: [entry('x', 'a')] });
    expect((await readImportMetadata(dir, arr, QUEUE))!.pages).toEqual({});
  });

  it(`more than ${MAX_IMPORT_METADATA_ENTRIES.toLocaleString('en-US')} looked-up entries: refused, naming the limit`, async () => {
    const pages: Record<string, unknown> = {};
    const files: string[] = [];
    // one page file deep in a chain of folders: every folder of the chain is looked up (its placeholder)
    let folder = 'f';
    for (let i = 0; i < 60; i++) folder += `/${i}`;
    files.push(`${folder}/leaf.md`);
    const chain = folder.split('/');
    for (let i = 1; i <= chain.length; i++) pages[`${chain.slice(0, i).join('/')}.md`] = entry(null, 'a');
    const abs = await archive(files, { source: 'docmost', pages });
    // within the cap: read
    await expect(readImportMetadata(dir, abs, QUEUE)).resolves.not.toBeNull();
    // past it
    const big: Record<string, unknown> = {};
    const many = Array.from({ length: MAX_IMPORT_METADATA_ENTRIES + 1 }, (_, i) => `p${i}.md`);
    for (const f of many) big[f] = 0;
    await fs.writeFile(path.join(dir, 'docmost-metadata.json'), JSON.stringify({ source: 'docmost', pages: big }));
    const err = await readImportMetadata(dir, many.map((f) => path.join(dir, f)), QUEUE).catch((e) => e);
    expect(err.getStatus()).toBe(422);
    expect(err.getResponse().message).toContain("The export's metadata file describes more than 250,000 pages of this archive");
  });

  it('encodeImportPath is upstream’s encodeFilePath', () => {
    for (const p of ['a/b c.md', 'é/ü%.md', 'x?y#z/[q].html', '', '/lead', 'trail/']) expect(encodeImportPath(p)).toBe(encodeFilePath(p));
  });
});
