import * as path from 'path';
import { NotionFolderIndex } from './notion-folder-index';
import { extractNotionPartialId, stripNotionID } from '../../integrations/import/utils/import.utils';

/**
 * wiki-v2 issue 1032: the Notion zip import's folder-to-page matching (notion-folder-index.ts) against upstream's own
 * loop (copied below, verbatim but for the counter): the SAME pages claimed, the SAME `pagesMap` keys, order and
 * `filePath`s, over seeded random archives (duplicate names, partial ids, nested and top-level folders, claims of an
 * already moved page, placeholders that later folders match) — and linear: O(1) bucket operations per folder where
 * upstream scanned every page. The golden zip-notion fixtures pin it through the real service
 * (import-golden.spec.ts).
 */

type Page = { name: string; filePath: string; id: number };

/** Upstream's loop body for one folder (file-import-task.service.ts before wiki-v2 issue 1032), on `pagesMap`. */
function upstreamClaim(pagesMap: Map<string, Page>, folderPath: string, counter: { steps: number }): boolean {
  const mdPath = `${folderPath}.md`;
  const folderName = path.basename(folderPath);
  const parentDir = path.dirname(folderPath);
  const partialId = extractNotionPartialId(folderName);
  const strippedFolderName = stripNotionID(folderName);
  const isSameDir = (fileDir: string) => fileDir === parentDir || (parentDir === '.' && !fileDir.includes('/'));
  for (const [filePath, page] of pagesMap.entries()) {
    counter.steps++;
    if (!isSameDir(path.dirname(filePath))) continue;
    if (page.name !== strippedFolderName) continue;
    if (partialId) {
      const fileBase = path.basename(filePath, path.extname(filePath));
      const fullIdMatch = fileBase.match(/[a-f0-9]{32}$/i);
      if (!fullIdMatch) continue;
      const fullId = fullIdMatch[0].toLowerCase();
      if (!fullId.startsWith(partialId.prefix) || !fullId.endsWith(partialId.suffix)) {
        continue;
      }
    }
    pagesMap.delete(filePath);
    page.filePath = mdPath;
    pagesMap.set(mdPath, page);
    return true;
  }
  return false;
}

/** The service's folder loop, with either matcher; returns the claimed folders in order. */
function runFolders(
  pagesMap: Map<string, Page>,
  folders: string[],
  matcher: 'upstream' | 'index',
  counter = { steps: 0 },
): { claimed: string[]; index?: NotionFolderIndex<Page> } {
  const index = matcher === 'index' ? new NotionFolderIndex(pagesMap) : undefined;
  const claimed: string[] = [];
  let nextId = 100_000;
  for (const folderPath of folders) {
    const mdPath = `${folderPath}.md`;
    if (pagesMap.has(mdPath) || pagesMap.has(`${folderPath}.html`)) continue;
    const folderName = path.basename(folderPath);
    const matched = index
      ? index.claim({
          parentDir: path.dirname(folderPath),
          strippedName: stripNotionID(folderName),
          partialId: extractNotionPartialId(folderName),
          mdPath,
        })
      : upstreamClaim(pagesMap, folderPath, counter);
    if (matched) claimed.push(folderPath);
    else (index ?? pagesMap).set(mdPath, { name: stripNotionID(folderName), filePath: mdPath, id: nextId++ });
  }
  return { claimed, index };
}

/** A small seeded PRNG (mulberry32). */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomArchive(seed: number) {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
  const dirs = ['.', 'A', 'A/B', 'C', 'A/B/C'];
  const names = ['Notes', 'Journal', 'Reports', 'Ghost'];
  // a few id shapes so partial ids match some files and not others
  const heads = ['9f8e', '1a2b', 'ffff', 'AbCd'];
  const tails = ['7a6b', '3c4d', '0000', 'EfEf'];
  const fullId = () => `${pick(heads)}${'0'.repeat(24)}${pick(tails)}`;
  const pagesMap = new Map<string, Page>();
  let id = 0;
  const nFiles = 5 + Math.floor(r() * 40);
  for (let i = 0; i < nFiles; i++) {
    const dir = pick(dirs);
    const name = pick(names);
    const shape = r();
    const base = shape < 0.6 ? `${name} ${fullId()}` : shape < 0.8 ? `${name}-${fullId()}` : name;
    const rel = `${dir === '.' ? '' : `${dir}/`}${base}.${r() < 0.5 ? 'html' : 'md'}`;
    if (pagesMap.has(rel)) continue;
    pagesMap.set(rel, { name: stripNotionID(path.basename(rel, path.extname(rel))), filePath: rel, id: id++ });
  }
  const folders: string[] = [];
  const nFolders = 3 + Math.floor(r() * 30);
  for (let i = 0; i < nFolders; i++) {
    const dir = pick(dirs);
    const name = pick(names);
    const partial = r() < 0.5 ? ` ${pick(heads).toLowerCase()}-${pick(tails).toLowerCase()}` : r() < 0.1 ? ' ABCD-EFEF' : '';
    folders.push(`${dir === '.' ? '' : `${dir}/`}${name}${partial}`);
  }
  // as the service sorts them: partial ids first (a stable sort)
  folders.sort((a, b) => (extractNotionPartialId(path.basename(a)) ? 0 : 1) - (extractNotionPartialId(path.basename(b)) ? 0 : 1));
  return { pagesMap, folders };
}

const snapshot = (m: Map<string, Page>) => [...m].map(([k, p]) => `${k}|${p.filePath}|${p.id}|${p.name}`);

describe('wiki-v2 issue 1032: NotionFolderIndex is upstream’s matching, exactly', () => {
  it.each(Array.from({ length: 400 }, (_, i) => i + 1))('random archive #%i: same claims, same pagesMap', (seed) => {
    const a = randomArchive(seed);
    const b = randomArchive(seed);
    const up = runFolders(a.pagesMap, a.folders, 'upstream');
    const ix = runFolders(b.pagesMap, b.folders, 'index');
    expect(ix.claimed).toEqual(up.claimed);
    expect(snapshot(b.pagesMap)).toEqual(snapshot(a.pagesMap));
  });

  it('the random archives exercise every branch (not a vacuous comparison)', () => {
    let claims = 0;
    let partialClaims = 0;
    let placeholders = 0;
    let rootFolderClaimsInSubdir = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const { pagesMap, folders } = randomArchive(seed);
      const before = new Map([...pagesMap].map(([k, p]) => [p, k]));
      const { claimed } = runFolders(pagesMap, folders, 'upstream');
      claims += claimed.length;
      partialClaims += claimed.filter((f) => extractNotionPartialId(path.basename(f))).length;
      placeholders += [...pagesMap.values()].filter((p) => p.id >= 100_000).length;
      for (const [p, k] of before) if (path.dirname(p.filePath) === '.' && path.dirname(k) !== '.' && k !== p.filePath) rootFolderClaimsInSubdir++;
    }
    expect(claims).toBeGreaterThan(200);
    expect(partialClaims).toBeGreaterThan(50);
    expect(placeholders).toBeGreaterThan(200);
    expect(rootFolderClaimsInSubdir).toBeGreaterThan(5);
  });

  it('the pinned cases: a claimed page moves to the end; a plain folder takes the remaining file, then the moved one', () => {
    const files = ['Notes 1a2b0000000000000000000000003c4d.html', 'Notes 9f8e0000000000000000000000007a6b.html'];
    const make = () => new Map(files.map((f, i) => [f, { name: 'Notes', filePath: f, id: i }] as [string, Page]));
    for (const folders of [
      ['Notes 9f8e-7a6b', 'Notes'], // partial first: the plain folder takes the OTHER file
      ['Notes 9f8e-7a6b', 'Other/Notes', 'Notes'],
      ['Notes'], // the first in pagesMap order
    ]) {
      const a = make();
      const b = make();
      expect(runFolders(b, folders, 'index').claimed).toEqual(runFolders(a, folders, 'upstream').claimed);
      expect(snapshot(b)).toEqual(snapshot(a));
    }
    // a page already moved to `X.md` is claimed again by a later plain folder `X` in the same directory
    const a = new Map<string, Page>([['Solo 9f8e0000000000000000000000007a6b.html', { name: 'Solo', filePath: 'x', id: 0 }]]);
    const b = new Map<string, Page>([['Solo 9f8e0000000000000000000000007a6b.html', { name: 'Solo', filePath: 'x', id: 0 }]]);
    const folders = ['Solo 9f8e-7a6b', 'Solo'];
    expect(runFolders(b, folders, 'index').claimed).toEqual(runFolders(a, folders, 'upstream').claimed);
    expect(snapshot(b)).toEqual(['Solo.md|Solo.md|0|Solo']);
    expect(snapshot(b)).toEqual(snapshot(a));
  });

  it('a root folder matches files at the root AND in any top-level folder (upstream’s isSameDir)', () => {
    const make = () =>
      new Map<string, Page>([
        ['Deep/X/Loose 4444.html', { name: 'Loose 4444', filePath: '', id: 0 }],
        ['Top/Loose.html', { name: 'Loose', filePath: '', id: 1 }],
      ]);
    const a = make();
    const b = make();
    runFolders(a, ['Loose'], 'upstream');
    runFolders(b, ['Loose'], 'index');
    expect(snapshot(b)).toEqual(snapshot(a));
    expect([...b.keys()]).toEqual(['Deep/X/Loose 4444.html', 'Loose.md']);
  });

  it('inputs the import never produces are refused, never answered: a key already present, a partial id not 4 + 4', () => {
    const pagesMap = new Map<string, Page>([['A/Note 0123456789abcdef0123456789abcdef.html', { name: 'Note', filePath: '', id: 0 }]]);
    const index = new NotionFolderIndex(pagesMap);
    expect(() => index.set('A/Note 0123456789abcdef0123456789abcdef.html', { name: 'Note', filePath: '', id: 1 })).toThrow(
      /already in pagesMap/,
    );
    expect(() =>
      index.claim({ parentDir: 'A', strippedName: 'Note', partialId: { prefix: '012', suffix: 'cdef' }, mdPath: 'A/Note.md' }),
    ).toThrow(/4 \+ 4/);
    expect(() =>
      index.claim({ parentDir: 'A', strippedName: 'Note', partialId: null, mdPath: 'A/Note 0123456789abcdef0123456789abcdef.html' }),
    ).toThrow(/already in pagesMap/);
    expect([...pagesMap.keys()]).toEqual(['A/Note 0123456789abcdef0123456789abcdef.html']); // nothing changed
  });
});

describe('wiki-v2 issue 1053: a claimed page remembers the archive file it was read from', () => {
  it('sourceOf is the page’s original key; unclaimed pages and placeholders have none', () => {
    const pagesMap = new Map<string, Page>([
      ['A 0123456789abcdef0123456789abcdef.html', { name: 'A', filePath: 'A 0123456789abcdef0123456789abcdef.html', id: 0 }],
      ['Other 0123456789abcdef0123456789abcdef.html', { name: 'Other', filePath: 'Other 0123456789abcdef0123456789abcdef.html', id: 1 }],
    ]);
    const [a, other] = [...pagesMap.values()];
    const { index } = runFolders(pagesMap, ['A', 'Ghost'], 'index');
    expect(a.filePath).toBe('A.md'); // the tree key is unchanged (upstream's)
    expect(index!.sourceOf(a)).toBe('A 0123456789abcdef0123456789abcdef.html');
    expect(index!.sourceOf(other)).toBeUndefined();
    expect(index!.sourceOf(pagesMap.get('Ghost.md')!)).toBeUndefined();
  });

  it('a page claimed again keeps its FIRST source (the file on disk), never an earlier claim’s .md path', () => {
    const file = 'Solo 9f8e0000000000000000000000007a6b.html';
    const pagesMap = new Map<string, Page>([[file, { name: 'Solo', filePath: file, id: 0 }]]);
    const { index, claimed } = runFolders(pagesMap, ['Solo 9f8e-7a6b', 'Solo'], 'index');
    expect(claimed).toEqual(['Solo 9f8e-7a6b', 'Solo']);
    const page = pagesMap.get('Solo.md')!;
    expect(index!.sourceOf(page)).toBe(file);
  });

  it('a placeholder page a later root folder claims still has no source (it has no file)', () => {
    const pagesMap = new Map<string, Page>();
    const { index, claimed } = runFolders(pagesMap, ['A/Notes', 'Notes'], 'index');
    expect(claimed).toEqual(['Notes']); // the root folder claimed the placeholder `A/Notes.md` (upstream's isSameDir)
    expect([...pagesMap.keys()]).toEqual(['Notes.md']);
    expect(index!.sourceOf(pagesMap.get('Notes.md')!)).toBeUndefined();
  });

  it('over the random archives: every moved page’s source is its original key, and every other page has none', () => {
    let moved = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const { pagesMap, folders } = randomArchive(seed);
      const originalKey = new Map([...pagesMap].map(([k, p]) => [p, k]));
      const { index } = runFolders(pagesMap, folders, 'index');
      for (const page of pagesMap.values()) {
        const original = originalKey.get(page);
        if (original !== undefined && original !== page.filePath) {
          moved++;
          expect(index!.sourceOf(page)).toBe(original);
        } else {
          expect(index!.sourceOf(page)).toBeUndefined();
        }
      }
    }
    expect(moved).toBeGreaterThan(200); // not vacuous
  });
});

describe('wiki-v2 issue 1032: NotionFolderIndex is linear', () => {
  /** n files named `Notes <full id>` at the root, and n partial-id folders that match none of them. */
  function worstCase(n: number) {
    const pagesMap = new Map<string, Page>();
    for (let i = 0; i < n; i++) {
      const hex = i.toString(16).padStart(8, '0');
      const rel = `Notes 1111${hex}${'0'.repeat(16)}2222.html`;
      pagesMap.set(rel, { name: 'Notes', filePath: rel, id: i });
    }
    const folders = Array.from({ length: n }, (_, i) => `Notes ffff-${i.toString(16).padStart(4, '0')}`);
    return { pagesMap, folders };
  }

  it.each([1_000, 4_000])('%i pages and folders: O(1) bucket operations per folder; upstream scanned every page', (n) => {
    const a = worstCase(n);
    const counter = { steps: 0 };
    runFolders(a.pagesMap, a.folders, 'upstream', counter);
    const b = worstCase(n);
    const { index } = runFolders(b.pagesMap, b.folders, 'index');
    expect(snapshot(b.pagesMap)).toEqual(snapshot(a.pagesMap)); // same answer
    expect(counter.steps).toBeGreaterThanOrEqual(n * n); // quadratic: every folder scans every page
    expect(index!.ops).toBeLessThanOrEqual(8 * 2 * n); // linear: a bounded number of bucket operations per entry
  });

  it('the operation count grows linearly (4× the input, ≤ 4.5× the operations)', () => {
    const ops = (n: number) => {
      const b = worstCase(n);
      return runFolders(b.pagesMap, b.folders, 'index').index!.ops;
    };
    expect(ops(8_000) / ops(2_000)).toBeLessThanOrEqual(4.5);
  });
});
