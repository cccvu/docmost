jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase().replace(/\s+/g, '-') }));

import { readdirSync, readFileSync } from 'fs';
import * as path from 'path';
import { load } from 'cheerio';
import { htmlToJson, jsonToHtml } from '../../collaboration/collaboration.util';
import { formatImportHtml, normalizeImportHtml } from '../../integrations/import/utils/import-formatter';
import { loadImportHtml } from './bounded-html';
import { anchorIdFor, applyImportAnchors, decodeFragment, githubSlug, targetIdFor } from './import-anchors';
import { runImportFormat } from './import-prepass';

/**
 * wiki-v2 issue 1053 (bug 3): an imported page's `#anchor` links resolve. Headings and paragraphs keep (or get) ids
 * a link can scroll to, same-page links point at them and are internal, and a link to another page's anchor carries
 * the id that page gives it (import-anchors.ts, internal-link-path.ts, the §329 rewrite).
 *
 * Fixture ids are never exactly 12 lowercase letters except where the editor's own form is the point: the golden
 * normalizer masks those.
 */

const FIXTURES = path.join(__dirname, '__fixtures__', 'import-golden');
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,127}$/;

/** The body after the anchor pass alone. */
function anchored(body: string, passes = 1) {
  const $ = loadImportHtml(`<html><body>${body}</body></html>`);
  for (let i = 0; i < passes; i++) applyImportAnchors($);
  return $;
}
const dataIds = ($: ReturnType<typeof load>) => $('[data-id]').toArray().map((el) => $(el).attr('data-id'));
const linkOf = ($: ReturnType<typeof load>, text: string) => {
  const $a = $('a').filter((_, el) => $(el).text() === text).first();
  return { href: $a.attr('href'), internal: $a.attr('data-internal') };
};

describe('anchorIdFor / targetIdFor / githubSlug', () => {
  it('keeps a safe id, folds diacritics, hashes what still does not fit', () => {
    expect(anchorIdFor('Install-Guide_2.x:a')).toBe('Install-Guide_2.x:a');
    expect(anchorIdFor('café-menü')).toBe('cafe-menu');
    const cjk = anchorIdFor('日本語');
    expect(cjk).toMatch(/^u-[0-9a-z]+$/);
    expect(anchorIdFor('日本語')).toBe(cjk); // deterministic
    expect(anchorIdFor('日本')).not.toBe(cjk);
    expect(anchorIdFor('a"b<c')).toMatch(/^u-[0-9a-z]+$/);
    expect(anchorIdFor('has space')).toMatch(/^u-/);
    expect(anchorIdFor('x'.repeat(120))).toBe('x'.repeat(120));
    expect(anchorIdFor('x'.repeat(121))).toMatch(/^u-/);
  });

  it('prefixes every id but the editor form and an id it assigned already', () => {
    expect(targetIdFor('Section-2')).toBe('anchor-Section-2');
    expect(targetIdFor('mention')).toBe('anchor-mention');
    expect(targetIdFor('qwertyuiopas')).toBe('qwertyuiopas'); // the editor's own 12-letter form
    expect(targetIdFor('anchor-Section-2')).toBe('anchor-Section-2');
    expect(targetIdFor('日本語')).toBe(`anchor-${anchorIdFor('日本語')}`);
  });

  it("slugs a heading GitHub's way", () => {
    expect(githubSlug('Getting Started!')).toBe('getting-started');
    expect(githubSlug('  C++ & Rust  ')).toBe('c--rust');
    expect(githubSlug('Café Menü')).toBe('café-menü');
    expect(githubSlug('日本語の見出し')).toBe('日本語の見出し');
    expect(githubSlug('snake_case\nline')).toBe('snake_case-line');
    expect(githubSlug('!!!')).toBe('');
  });
});

describe('applyImportAnchors: element ids', () => {
  it('copies an explicit id on a heading or paragraph into data-id, prefixed', () => {
    const $ = anchored('<h2 id="Install-Guide">Install</h2><p id="para-1">x</p><div id="box-1">y</div>');
    expect($('h2').attr('data-id')).toBe('anchor-Install-Guide');
    expect($('p').attr('data-id')).toBe('anchor-para-1');
    expect($('div').attr('data-id')).toBeUndefined(); // no editor node keeps it
  });

  it('keeps an existing data-id and an editor-form id verbatim', () => {
    const $ = anchored('<h2 data-id="keep_me-1" id="Other-1">a</h2><h3 id="qwertyuiopas">b</h3><p data-id="anchor-Old-2">c</p>');
    expect(dataIds($)).toEqual(['keep_me-1', 'qwertyuiopas', 'anchor-Old-2']);
  });

  it('slugs id-less headings, deduplicated with -1/-2', () => {
    const $ = anchored('<h2>Notes</h2><h2>Notes</h2><h3>Notes</h3><p>Notes</p>');
    expect(dataIds($)).toEqual(['anchor-notes', 'anchor-notes-1', 'anchor-notes-2']);
  });

  it('duplicate explicit ids: the first keeps it, the later one gets none (the editor gives it a random one)', () => {
    const $ = anchored('<h2 id="Dup-1">a</h2><h2 id="Dup-1">b</h2><p data-id="same_1">c</p><p data-id="same_1">d</p>');
    expect($('h2').eq(0).attr('data-id')).toBe('anchor-Dup-1');
    expect($('h2').eq(1).attr('data-id')).toBeUndefined();
    expect($('p').eq(0).attr('data-id')).toBe('same_1');
    expect($('p').eq(1).attr('data-id')).toBeUndefined();
  });

  it('a slug never takes an explicit id: the heading moves to -1', () => {
    const $ = anchored('<h2>Intro</h2><h2 id="intro">Explicit</h2><p><a href="#intro">to explicit</a> <a href="#intro-1">to slug</a></p>');
    expect(dataIds($)).toEqual(['anchor-intro-1', 'anchor-intro']);
    expect(linkOf($, 'to explicit').href).toBe('#anchor-intro');
    expect(linkOf($, 'to slug').href).toBe('#anchor-intro-1');
  });

  it('a heading slug of the editor\'s 12-letter form gets the id a link from another page computes', () => {
    const $ = anchored('<h2>Installation</h2><h2>Anchor foo</h2><p><a href="#installation">same</a></p>');
    expect(dataIds($)).toEqual([targetIdFor('installation'), targetIdFor('anchor-foo')]);
    expect(dataIds($)).toEqual(['installation', 'anchor-foo']);
    expect(linkOf($, 'same').href).toBe('#installation');
    expect(anchored('<h2>Installation</h2><h2>Anchor foo</h2>', 2).html()).toBe(anchored('<h2>Installation</h2><h2>Anchor foo</h2>').html());
  });

  it('a heading "Mention" never becomes id="mention" (the client uses that DOM id)', () => {
    const $ = anchored('<h1>Mention</h1><h2 id="mention">x</h2>');
    expect(dataIds($)).not.toContain('mention');
    expect(dataIds($)).toEqual(['anchor-mention-1', 'anchor-mention']);
  });

  it('unsafe ids never reach an id or a link verbatim', () => {
    const $ = anchored('<h2 id="a&quot;b<c">x</h2><p><a href="#a%22b%3Cc">link</a></p>');
    const id = $('h2').attr('data-id')!;
    expect(id).toMatch(/^anchor-u-[0-9a-z]+$/);
    expect(linkOf($, 'link').href).toBe(`#${id}`);
  });

  it('Unicode and CJK headings get ASCII ids their fragments resolve to', () => {
    const $ = anchored(
      '<h2>Café Menü</h2><h2>日本語</h2><h2 id="見出し">z</h2>' +
        '<p><a href="#caf%C3%A9-men%C3%BC">cafe</a> <a href="#%E6%97%A5%E6%9C%AC%E8%AA%9E">ja</a> <a href="#%E8%A6%8B%E5%87%BA%E3%81%97">explicit</a></p>',
    );
    const [cafe, ja, explicit] = dataIds($);
    expect(cafe).toBe('anchor-cafe-menu');
    expect(ja).toBe(`anchor-${anchorIdFor('日本語')}`);
    expect(explicit).toBe(`anchor-${anchorIdFor('見出し')}`);
    expect(linkOf($, 'cafe').href).toBe(`#${cafe}`);
    expect(linkOf($, 'ja').href).toBe(`#${ja}`);
    expect(linkOf($, 'explicit').href).toBe(`#${explicit}`);
    for (const id of dataIds($)) expect(id).toMatch(SAFE_ID);
  });
});

describe('applyImportAnchors: same-page links', () => {
  it('resolves to the explicit id first, then to the slug of the fragment, and marks the link internal', () => {
    const $ = anchored(
      '<h2 id="Install-Guide">Install</h2><h2>Getting Started</h2><h2 data-id="kept_2" id="Src-2">k</h2>' +
        '<p><a href="#Install-Guide">a</a> <a href="#getting-started">b</a> <a href="#Getting%20Started">c</a> <a href="#Src-2">d</a> <a href="#kept_2">e</a></p>',
    );
    expect(linkOf($, 'a')).toEqual({ href: '#anchor-Install-Guide', internal: 'true' });
    expect(linkOf($, 'b')).toEqual({ href: '#anchor-getting-started', internal: 'true' });
    expect(linkOf($, 'c')).toEqual({ href: '#anchor-getting-started', internal: 'true' });
    expect(linkOf($, 'd')).toEqual({ href: '#kept_2', internal: 'true' });
    expect(linkOf($, 'e')).toEqual({ href: '#kept_2', internal: 'true' });
  });

  it('an unresolved fragment is an internal no-op (never https://#x), with a safe id', () => {
    const $ = anchored('<p><a href="#nowhere-9">a</a> <a href="#bad%E0%A4%A">b</a> <a href="#">c</a> <a href="#box-1">d</a></p><div id="box-1"></div>');
    expect(linkOf($, 'a')).toEqual({ href: '#anchor-nowhere-9', internal: 'true' });
    expect(linkOf($, 'b').internal).toBe('true');
    expect(linkOf($, 'b').href).toMatch(/^#anchor-u-[0-9a-z]+$/); // malformed escape: the raw text, hashed
    expect(linkOf($, 'c')).toEqual({ href: '#', internal: 'true' });
    expect(linkOf($, 'd')).toEqual({ href: '#anchor-box-1', internal: 'true' }); // a div id is no target
  });

  it('never marks a javascript:, absolute or other-page link with a fragment internal', () => {
    const hrefs = ['javascript:alert(1)#x', 'https://example.com/p#x', 'http://example.com/#x', 'mailto:a@example.com#x', 'Other.html#x', '/s/sp/p/slug#x'];
    const $ = anchored(`<h2 id="x">t</h2><p>${hrefs.map((h, i) => `<a href="${h}">l${i}</a>`).join(' ')}</p>`);
    hrefs.forEach((h, i) => expect(linkOf($, `l${i}`)).toEqual({ href: h, internal: undefined }));
  });

  it('is idempotent: a second pass changes nothing', () => {
    const body =
      '<h2>Intro</h2><h2 id="intro">E</h2><h2>Intro</h2><h2 id="Dup-1">a</h2><h2 id="Dup-1">b</h2><p data-id="same_1">c</p><p data-id="same_1">d</p><h2>日本語</h2>' +
      '<p><a href="#intro">a</a> <a href="#intro-2">b</a> <a href="#nowhere-9">c</a> <a href="#%E6%97%A5%E6%9C%AC%E8%AA%9E">d</a> <a href="#bad%E0%A4%A">e</a> <a href="#">f</a></p>';
    expect(anchored(body, 2).html()).toBe(anchored(body, 1).html());
  });
});

// ───────────────────────────── cross-page: the §329 rewrite ─────────────────────────────

describe('cross-page anchors (formatImportHtml, rewriteInternalLinksToMentionHtml)', () => {
  const pages = new Map([
    ['docs/Other.html', { id: 'p-other', title: 'Other', slugId: 'slug1' }],
    ['docs/a#b.html', { id: 'p-hash', title: 'Hash Name', slugId: 'slug2' }],
  ]);
  async function format(body: string, spaceSlug: string | null = 'sp') {
    const out = await formatImportHtml({
      html: `<html><body>${body}</body></html>`,
      currentFilePath: 'docs/Current.html',
      filePathToPageMetaMap: pages,
      creatorId: 'u1',
      sourcePageId: 'p-current',
      workspaceId: 'w1',
      spaceSlug: spaceSlug ?? undefined,
    });
    return { $: load(out.html), backlinks: out.backlinks };
  }

  it('a title-text link becomes a mention carrying the target id as data-anchor-id', async () => {
    const { $, backlinks } = await format('<p><a href="Other.html#Install-Guide">Other</a> <a href="Other.html#getting-started">Other</a></p>');
    const anchors = $('span[data-type="mention"]').toArray().map((el) => $(el).attr('data-anchor-id'));
    expect(anchors).toEqual(['anchor-Install-Guide', 'anchor-getting-started']);
    expect(backlinks).toEqual([{ sourcePageId: 'p-current', targetPageId: 'p-other', workspaceId: 'w1' }]);
  });

  it('other link text becomes an internal link to the page, with the target id as its hash', async () => {
    const { $ } = await format('<p><a href="Other.html#Install-Guide">read on</a> <a href="Other.html">plain</a></p>', 'sp');
    expect(linkOf($, 'read on')).toEqual({ href: '/s/sp/p/other-slug1#anchor-Install-Guide', internal: 'true' });
    expect(linkOf($, 'plain')).toEqual({ href: '/s/sp/p/other-slug1', internal: 'true' });
    const { $: $n } = await format('<p><a href="Other.html#Install-Guide">read on</a></p>', null);
    expect(linkOf($n, 'read on').href).toBe('/p/other-slug1#anchor-Install-Guide');
  });

  it('an escaped %23 stays in the file name; only the first raw # starts the fragment', async () => {
    const { $ } = await format('<p><a href="a%23b.html#sec-1">Hash Name</a></p>');
    const $m = $('span[data-type="mention"]');
    expect($m.attr('data-entity-id')).toBe('p-hash');
    expect($m.attr('data-anchor-id')).toBe('anchor-sec-1');
  });

  it('an editor-form fragment is carried verbatim; a malformed one is hashed from its raw text', async () => {
    const { $ } = await format('<p><a href="Other.html#qwertyuiopas">Other</a> <a href="Other.html#bad%E0%A4%A">Other</a></p>');
    const anchors = $('span[data-type="mention"]').toArray().map((el) => $(el).attr('data-anchor-id'));
    expect(anchors[0]).toBe('qwertyuiopas');
    expect(anchors[1]).toBe(`anchor-${anchorIdFor('bad%E0%A4%A')}`);
  });

  it('a same-page #x is left to the anchor pass (no self mention, no self backlink)', async () => {
    const { $, backlinks } = await format('<p><a href="#x-1">x</a></p>');
    expect(linkOf($, 'x').href).toBe('#x-1');
    expect(backlinks).toEqual([]);
  });

  it("the id a cross-page link carries is the id the target page's pre-pass gives that heading", async () => {
    const target = await runImportFormat({
      html: '<html><body><h2 id="Install-Guide">Install</h2><h2>Getting Started</h2><h2>日本語</h2><h2>Installation</h2><h2>Anchor foo</h2></body></html>',
      maxChars: 1_000_000,
    });
    const targetIds = dataIds(load(target.html));
    expect(targetIds).toHaveLength(5);
    const { $ } = await format(
      '<p><a href="Other.html#Install-Guide">Other</a> <a href="Other.html#getting-started">Other</a> <a href="Other.html#%E6%97%A5%E6%9C%AC%E8%AA%9E">Other</a>' +
        ' <a href="Other.html#installation">Other</a> <a href="Other.html#anchor-foo">Other</a></p>',
    );
    const anchors = $('span[data-type="mention"]').toArray().map((el) => $(el).attr('data-anchor-id'));
    expect(anchors).toEqual(targetIds);
  });
});

// ───────────────────────────── the pre-pass, end to end ─────────────────────────────

describe('the import pre-pass applies the anchors (single-file and zip page)', () => {
  it('single-file: ids and same-page links survive into the document', async () => {
    const out = await runImportFormat({
      html: '<html><body><h2 id="Install-Guide">Install</h2><p>See <a href="#Install-Guide">install</a>.</p></body></html>',
      maxChars: 1_000_000,
    });
    const doc = htmlToJson(out.html);
    expect(doc.content[0]).toMatchObject({ type: 'heading', attrs: { id: 'anchor-Install-Guide' } });
    const mark = doc.content[1].content.find((n: any) => n.marks?.length).marks[0];
    expect(mark).toMatchObject({ type: 'link', attrs: { href: '#anchor-Install-Guide', internal: true } });
  });

  it('zip page: the same-page pass runs after the link rewrite, once in effect', async () => {
    const out = await runImportFormat({
      html: '<html><body><h2>Section A</h2><p><a href="#section-a">here</a> <a href="Other.html#Install-Guide">Other</a></p></body></html>',
      zip: {
        currentFilePath: 'docs/Current.html',
        links: [['docs/Other.html', { id: 'p-other', title: 'Other', slugId: 'slug1' }]],
        creatorId: 'u1',
        sourcePageId: 'p-current',
        workspaceId: 'w1',
        spaceSlug: 'sp',
      },
      maxChars: 1_000_000,
    });
    const $ = load(out.html);
    expect($('h2').attr('data-id')).toBe('anchor-section-a');
    expect(linkOf($, 'here')).toEqual({ href: '#anchor-section-a', internal: 'true' });
    expect($('span[data-type="mention"]').attr('data-anchor-id')).toBe('anchor-Install-Guide');
    expect(out.backlinks).toEqual([{ sourcePageId: 'p-current', targetPageId: 'p-other', workspaceId: 'w1' }]);
  });

  it('round trip: an editor document rendered to HTML and imported keeps its ids and its anchor links', async () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2, id: 'qwertyuiopas' }, content: [{ type: 'text', text: 'First' }] },
        { type: 'heading', attrs: { level: 3, id: 'anchor-Imported_2' }, content: [{ type: 'text', text: 'Second' }] },
        {
          type: 'paragraph',
          attrs: { id: 'zxcvbnmasdfg' },
          content: [
            { type: 'text', text: 'jump', marks: [{ type: 'link', attrs: { href: '#qwertyuiopas', internal: true } }] },
            { type: 'text', text: ' and ' },
            { type: 'text', text: 'back', marks: [{ type: 'link', attrs: { href: '#anchor-Imported_2', internal: true } }] },
            { type: 'text', text: ' ' },
            {
              type: 'mention',
              attrs: { id: 'm-1', label: 'Elsewhere', entityType: 'page', entityId: 'p-9', slugId: 'slug9', creatorId: 'u1', anchorId: 'asdfghjklqwe' },
            },
          ],
        },
      ],
    };
    const html = jsonToHtml(doc);
    const out = await runImportFormat({ html, maxChars: 1_000_000 });
    const back = htmlToJson(out.html);
    expect(back.content.map((n: any) => n.attrs.id)).toEqual(['qwertyuiopas', 'anchor-Imported_2', 'zxcvbnmasdfg']);
    const inline = back.content[2].content;
    expect(inline[0].marks[0].attrs).toMatchObject({ href: '#qwertyuiopas', internal: true });
    expect(inline[2].marks[0].attrs).toMatchObject({ href: '#anchor-Imported_2', internal: true });
    expect(inline.find((n: any) => n.type === 'mention').attrs.anchorId).toBe('asdfghjklqwe');
  });
});

// ───────────────────────────── properties over the golden fixture pages ─────────────────────────────

/** Every golden fixture page as HTML (zip pages as the converter receives them). */
function goldenHtmlPages(): Array<{ name: string; html: string }> {
  const pages: Array<{ name: string; html: string }> = [];
  for (const fixture of ['zip-generic', 'zip-notion', 'zip-notion-wrapped']) {
    const stages = JSON.parse(readFileSync(path.join(FIXTURES, 'expected', `${fixture}.stages.json`), 'utf8'));
    for (const st of stages) pages.push({ name: `${fixture}/${st.filePath}`, html: st.inputHtml });
  }
  for (const dir of ['single', 'format', 'confluence-style']) {
    for (const f of readdirSync(path.join(FIXTURES, dir)).filter((n) => n.endsWith('.html'))) {
      pages.push({ name: `${dir}/${f}`, html: readFileSync(path.join(FIXTURES, dir, f), 'utf8') });
    }
  }
  return pages;
}

describe('properties on every golden fixture page', () => {
  const pages = goldenHtmlPages();

  it('covers the fixtures (not vacuous)', () => {
    expect(pages.length).toBeGreaterThan(15);
  });

  it.each(pages.map((p) => [p.name, p.html]))('%s: unique data-ids, resolvable fragments resolve, idempotent', (_, html) => {
    const $ = loadImportHtml(html as string);
    normalizeImportHtml($, $.root());
    // what a same-page fragment could name before the pass: an id on a heading or paragraph, or a heading's slug
    const targets = new Set<string>();
    $('h1, h2, h3, h4, h5, h6, p').each((_, el) => {
      const id = $(el).attr('id');
      if (id) targets.add(id);
      else if (/^h/.test((el as any).tagName)) targets.add(githubSlug($(el).text()));
    });
    const fragments = $('a[href^="#"]').toArray().map((el) => decodeFragment($(el).attr('href')!.slice(1)));

    applyImportAnchors($);
    const once = $.html();
    const ids = dataIds($);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(SAFE_ID);
    const links = $('a[href^="#"]').toArray();
    links.forEach((el, i) => {
      expect($(el).attr('data-internal')).toBe('true');
      if (targets.has(fragments[i]) || targets.has(githubSlug(fragments[i]))) {
        expect(ids).toContain($(el).attr('href')!.slice(1));
      }
    });

    applyImportAnchors($);
    expect($.html()).toBe(once);
  });
});
