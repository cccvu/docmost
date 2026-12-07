jest.mock('@sindresorhus/slugify', () => ({
  __esModule: true,
  default: (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, ''),
}));

import { readFileSync } from 'fs';
import * as path from 'path';
import { load } from 'cheerio';
import { Logger } from '@nestjs/common';
import { importHtmlBoundDetail, loadImportHtml } from './bounded-html';
import { type ImportFormatRequest, type ImportLinkMeta, runImportFormat } from './import-prepass';
import { linkTargetsOf } from './import-refs';
import { pageLinkSubset } from './import-format-engine';
import { resolveInternalLinkPath } from './internal-link-path';
import { applyImportAnchors } from './import-anchors';
import { stripNotionID } from '../../integrations/import/utils/import.utils';
import { formatImportHtml, normalizeImportHtml } from '../../integrations/import/utils/import-formatter';

/**
 * wiki-v2 issue 1032: the `import-format` op (import-prepass.ts) and the link-target subset (import-refs.ts
 * `linkTargetsOf`, read from the attachment pass's DOM; the engine keeps the targets that are pages).
 *   - `runImportFormat` reproduces the captured goldens: the single-file pre-pass, and each zip page's
 *     `formatImportHtml` + pre-pass;
 *   - the subset of the page map built from the link targets gives byte-identical output to the whole map;
 *   - the link targets cover every `<a href>` the format op's own load of the serialized HTML has;
 *   - the output cap, the escaped embed URL, and the cases at the caps.
 */

/** The page-map subset the engine sends for a page whose attachment pass returned `html`. */
function linkTargetsSubset(html: string, currentFilePath: string, map: ReadonlyMap<string, ImportLinkMeta>) {
  return pageLinkSubset(linkTargetsOf(loadImportHtml(html), currentFilePath), map);
}

const FIXTURES = path.join(__dirname, '__fixtures__', 'import-golden');
const EXPECTED = path.join(FIXTURES, 'expected');
const golden = (name: string) => JSON.parse(readFileSync(path.join(EXPECTED, `${name}.json`), 'utf8'));
const MAX = 1 << 30;

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** The golden spec's id numbering (by first appearance), continuing after the `id-N` labels already in `seed`. */
function numberIds(seed: string) {
  let next = 1;
  for (const m of seed.matchAll(/(?<![A-Za-z0-9-])id-(\d+)/g)) next = Math.max(next, Number(m[1]) + 1);
  const seen = new Map<string, string>();
  return (s: string) =>
    s.replace(UUID_RE, (m) => {
      const key = m.toLowerCase();
      if (!seen.has(key)) seen.set(key, `id-${next++}`);
      return seen.get(key)!;
    });
}

const catchErr = async (fn: () => Promise<unknown>): Promise<unknown> => {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  return undefined;
};

/** Today's single-file pre-pass with plain cheerio (`ImportService.processHTML`'s first step; its anchors since #1053). */
function plainPrepass(html: string): string {
  const $ = load(html);
  normalizeImportHtml($, $.root());
  applyImportAnchors($);
  return $.html() || '';
}

/** `filePath` is the file the passes resolve the page's links from: its tree key, or its source file (#1053). */
type ZipPage = { name: string; filePath: string; page: string; formatInput: string; stage: any };

/** Every golden zip page: its formatter input, and the archive's page map (labels as ids, as the goldens print them). */
function zipCorpus(): { pages: ZipPage[]; maps: Map<string, Map<string, ImportLinkMeta>> } {
  const pages: ZipPage[] = [];
  const maps = new Map<string, Map<string, ImportLinkMeta>>();
  for (const name of ['zip-generic', 'zip-notion', 'zip-notion-wrapped']) {
    const final = golden(`${name}.final`);
    const map = new Map<string, ImportLinkMeta>();
    // `title` is the page's NAME, as FileImportTaskService builds the map (not the title its heading gives it)
    for (const p of final.pages) {
      const name = stripNotionID(path.basename(p.filePath, path.extname(p.filePath)));
      map.set(p.filePath, { id: p.page, title: name, slugId: p.page.replace('page', 'slug') });
    }
    const stages = golden(`${name}.stages`);
    // wiki-v2 #1053: a folder-claimed Notion page is also found by its source file (a real page's key wins)
    for (const s of stages) {
      if (s.sourcePath && !map.has(s.sourcePath)) map.set(s.sourcePath, map.get(s.filePath)!);
    }
    maps.set(name, map);
    for (const s of stages) {
      const filePath = s.sourcePath ?? s.filePath;
      pages.push({ name, filePath, page: s.page, formatInput: s.attachments.html, stage: s });
    }
  }
  return { pages, maps };
}

function zipRequest(p: ZipPage, links: Array<[string, ImportLinkMeta]>): ImportFormatRequest {
  return {
    html: p.formatInput,
    zip: {
      currentFilePath: p.filePath,
      links,
      creatorId: 'user-1',
      sourcePageId: p.page,
      workspaceId: 'workspace-1',
      spaceSlug: 'eng', // the doubles' space row
    },
    maxChars: MAX,
  };
}

beforeAll(() => {
  Logger.overrideLogger(false);
});

describe('runImportFormat reproduces the goldens (wiki-v2 issue 1032)', () => {
  it.each(['plain.html', 'notion.html', 'xwiki.html', 'tables.html', 'embeds.html'])('single-file %s', async (file) => {
    const html = readFileSync(path.join(FIXTURES, 'single', file), 'utf8');
    const out = await runImportFormat({ html, maxChars: MAX });
    expect(out.backlinks).toBeUndefined();
    expect(numberIds('')(out.html)).toBe(golden(`single-${file.replace(/\./g, '-')}`).prepassHtml);
    expect(out.html).toBe(plainPrepass(html));
  });

  it('single-file markdown.md (its converted HTML)', async () => {
    const g = golden('single-markdown-md');
    const out = await runImportFormat({ html: g.markdownHtml, maxChars: MAX });
    expect(out.html).toBe(g.prepassHtml);
  });

  const { pages, maps } = zipCorpus();

  it('has every zip page', () => {
    expect(pages.length).toBeGreaterThanOrEqual(25);
  });

  it.each(pages.map((p) => [`${p.name}: ${p.filePath}`, p] as const))(
    '%s: format + pre-pass, with the subset of the page map',
    async (_label, p) => {
      const map = maps.get(p.name)!;
      const out = await runImportFormat(zipRequest(p, linkTargetsSubset(p.formatInput, p.filePath, map)));
      // The goldens numbered the formatter's new (mention) ids after the attachment ids already in its input.
      const number = numberIds(p.formatInput);
      const html = number(out.html);
      expect(html).toBe(p.stage.prepassHtml);
      expect(out.backlinks).toEqual(p.stage.format.backlinks);
      expect(out.pageIcon ?? null).toEqual(p.stage.format.pageIcon ?? null);
    },
  );

  it.each(pages.map((p) => [`${p.name}: ${p.filePath}`, p] as const))(
    '%s: the subset gives byte-identical output to the whole map',
    async (_label, p) => {
      const map = maps.get(p.name)!;
      const subset = linkTargetsSubset(p.formatInput, p.filePath, map);
      const full = await runImportFormat(zipRequest(p, [...map]));
      const part = await runImportFormat(zipRequest(p, subset));
      expect(numberIds('')(part.html)).toBe(numberIds('')(full.html));
      expect(part.backlinks).toEqual(full.backlinks);
      expect(part.pageIcon).toEqual(full.pageIcon);
      expect(subset.length).toBeLessThanOrEqual(map.size);
    },
  );

  it('the zip stage equals formatImportHtml followed by the plain single-file pre-pass', async () => {
    const html = readFileSync(path.join(FIXTURES, 'format', 'internal-links.html'), 'utf8');
    const map = new Map<string, ImportLinkMeta>([
      ['docs/Target One.html', { id: 'p1', title: 'Target One', slugId: 's1' }],
      ['docs/sub/Target Two.md', { id: 'p2', title: 'Target Two ', slugId: 's2' }],
      ['Top.md', { id: 'p3', title: 'Top', slugId: 's3' }],
    ]);
    const zip = { currentFilePath: 'docs/Current.html', creatorId: 'u', sourcePageId: 'p0', workspaceId: 'w' };
    const ref = await formatImportHtml({ html, filePathToPageMetaMap: map, ...zip });
    const out = await runImportFormat({ html, zip: { ...zip, links: [...map] }, maxChars: MAX });
    expect(numberIds('')(out.html)).toBe(numberIds('')(plainPrepass(ref.html)));
    expect(out.backlinks).toEqual(ref.backlinks);
    // one backlink per target page
    expect(out.backlinks!.map((b) => b.targetPageId)).toEqual(['p1', 'p2', 'p3']);
  });
});

describe('runImportFormat: bounds and escaping (wiki-v2 issue 1032)', () => {
  it('refuses output past maxChars (detail chars), and accepts exactly maxChars', async () => {
    const html = '<p>hello</p>';
    const exact = plainPrepass(html).length;
    await expect(runImportFormat({ html, maxChars: exact })).resolves.toEqual({ html: plainPrepass(html) });
    const err = await catchErr(() => runImportFormat({ html, maxChars: exact - 1 }));
    expect(importHtmlBoundDetail(err)).toBe('chars');
    const zipErr = await catchErr(() =>
      runImportFormat({
        html,
        zip: { currentFilePath: 'a.html', links: [], creatorId: 'u', sourcePageId: 'p', workspaceId: 'w' },
        maxChars: exact - 1,
      }),
    );
    expect(importHtmlBoundDetail(zipErr)).toBe('chars');
  });

  it('an embed URL with markup in it stays one attribute value (data-src escaped)', async () => {
    const url = 'https://example.com/x"><b>bold</b><img src="y"><div data-type="embed" data-src="z';
    const yt = 'https://www.youtube.com/watch?v=abc"><script>alert(1)</script>';
    const html = `<p><iframe src="${url.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe></p>` +
      `<p><a href="${yt.replace(/"/g, '&quot;')}">video</a></p>`;
    const out = await runImportFormat({ html, maxChars: MAX });
    const $ = load(out.html);
    const embeds = $('div[data-type="embed"]');
    expect(embeds.length).toBe(2);
    expect(embeds.eq(0).attr('data-src')).toBe(url);
    expect(embeds.eq(0).attr('data-provider')).toBe('iframe');
    expect(embeds.eq(1).attr('data-src')).toBe(yt);
    expect(embeds.eq(1).attr('data-provider')).toBe('youtube');
    expect($('b, img, script').length).toBe(0);
    // same attributes, in upstream's order
    expect(Object.keys(embeds.get(0)!.attribs)).toEqual([
      'data-type', 'data-src', 'data-provider', 'data-align', 'data-width', 'data-height',
    ]);
  });

  it('nested <div> 190k is refused fast (depth)', async () => {
    const started = performance.now();
    const err = await catchErr(() => runImportFormat({ html: '<div>'.repeat(190_000), maxChars: MAX }));
    expect(importHtmlBoundDetail(err)).toBe('depth');
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('formatting reconstruction b=p=2000 is refused fast', async () => {
    let html = '<p>';
    for (let i = 0; i < 2000; i++) html += `<b data-i="${i}">`;
    html += '<p>x'.repeat(2000);
    const started = performance.now();
    const err = await catchErr(() => runImportFormat({ html, maxChars: MAX }));
    expect(importHtmlBoundDetail(err)).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('runImportFormat: post-parse passes at the caps (in the child, bounded by its deadline) (wiki-v2 issue 1032)', () => {
  // These run in the converter child, whose deadline (SIGKILL) and memory caps bound them; here they must complete or
  // be refused, never hang the suite. Their time is recorded for the issue (a laptop; Graviton is ~2-2.5x slower).
  it('a 20 KB nested Notion to-do list completes or is refused', async () => {
    const unit =
      '<ul class="to-do-list"><li><div class="checkbox checkbox-on"></div><span class="to-do-children-checked">t</span>';
    const html = unit.repeat(Math.floor(20_000 / unit.length));
    const started = performance.now();
    const err = await catchErr(() => runImportFormat({ html, maxChars: MAX }));
    const ms = Math.round(performance.now() - started);
    process.stdout.write(`notion to-do ${html.length} B: ${err ? 'refused ' + importHtmlBoundDetail(err) : 'completed'} in ${ms} ms\n`);
    if (err) expect(importHtmlBoundDetail(err)).not.toBeNull();
  }, 120_000);
});

describe('linkTargetsOf (wiki-v2 issue 1032)', () => {
  /** What the format op's link rewrite resolves: `a[href]` of the serialized HTML, loaded again. */
  const rewriteTargets = (html: string, currentFilePath: string) => {
    const $ = load(loadImportHtml(html).html());
    const out = new Set<string>();
    for (const el of $('a[href]').toArray()) {
      const resolved = resolveInternalLinkPath($(el).attr('href')!, currentFilePath);
      if (resolved !== null) out.add(resolved);
    }
    return out;
  };

  it('resolves with the rewrite resolution and de-duplicates', () => {
    const html = '<a href="b.md">1</a><a href="./b.md">2</a><a href="http://x">3</a><a href="/api/f">4</a><a href="c%20d.md">5</a><a href="bad%E0%A4%A.md">6</a>';
    expect(linkTargetsOf(loadImportHtml(html), 'docs/a.md')).toEqual(['docs/b.md', 'docs/c d.md', 'docs/bad%E0%A4%A.md']);
    expect(resolveInternalLinkPath('sub\\x.md', 'docs/a.md')).toBe('docs/sub/x.md');
    expect(resolveInternalLinkPath('https://x', 'docs/a.md')).toBeNull();
    expect(resolveInternalLinkPath('/api/files/1', 'docs/a.md')).toBeNull();
  });

  it('reads href as the parser decodes it (entities, quotes, NUL, newlines, duplicates)', () => {
    const html = [
      '<a href="a&amp;b">1</a>',
      '<a href=x&copy=1&notin;y>2</a>',
      "<a href='sq &quot; &#x41;&#66;'>3</a>",
      '<a href="line\r\nbreak\rcr">4</a>',
      '<a href="nul\u0000x">5</a>',
      '<a href="first" href="second">6</a>',
      '<a HREF="Upper">7</a>',
      '<a href="&notit; &amp &lt">9</a>',
    ].join('');
    expect(new Set(linkTargetsOf(loadImportHtml(html), 'x.md'))).toEqual(rewriteTargets(html, 'x.md'));
  });

  it('covers every link the format op resolves after a reload, on generated tag soup (5,000 cases)', () => {
    let seed = 1032;
    const rand = () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
    const atoms = [
      '<script>', '</script>', '<style>', '</style>', '<textarea>', '</textarea>', '<title>', '</title>', '<noscript>',
      '</noscript>', '<iframe>', '</iframe>', '<xmp>', '</xmp>', '<svg>', '</svg>', '<math>', '</math>', '<mi>', '</mi>',
      '<foreignObject>', '</foreignObject>', '<desc>', '</desc>', '<p>', '</p>', '<div>', '<b>', '</b>', '<table>',
      '<tr>', '<td>', '</table>', '<template>', '</template>', '<!--', '-->', '<![CDATA[', ']]>', '<!x', '>', '<?p',
      '"', "'", ' ', 'text', '<select>', '<option>', '</select>', '<font color=red>', '<annotation-xml encoding="text/html">',
      '<plaintext>', '<input>', '<keygen>', '</p>', '</br>', '<annotation-xml>', '</annotation-xml>', '<noembed>', '<noframes>', '</noembed>', '<frameset>', '<head>', '<body>',
      '</body>', '</html>', '<caption>', '<colgroup>', '<form>', '<frame>', '<image>', '<option>', '<optgroup>',
    ];
    let n = 0;
    for (let i = 0; i < 5000; i++) {
      let html = '';
      const k = 4 + Math.floor(rand() * 14);
      for (let j = 0; j < k; j++) html += rand() < 0.25 ? `<a href="h${n++}">a</a>` : pick(atoms);
      const found = new Set(linkTargetsOf(loadImportHtml(html), 'p.md'));
      const missed = [...rewriteTargets(html, 'p.md')].filter((t) => !found.has(t));
      expect({ html, missed }).toEqual({ html, missed: [] });
    }
  });
});
