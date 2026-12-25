jest.mock('@sindresorhus/slugify', () => ({
  __esModule: true,
  default: (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, ''),
}));

import { readdirSync, readFileSync, statSync } from 'fs';
import * as path from 'path';
import { load } from 'cheerio';
import type { AnyNode } from 'domhandler';
import {
  IMPORT_HTML_LIMITS,
  ImportBoundError,
  importHtmlBoundDetail,
  importHtmlBudget,
  loadImportHtml,
} from './bounded-html';
import { normalizeImportHtml } from '../../integrations/import/utils/import-formatter';

/**
 * wiki-v2 issue 1032: the import pre-pass's bounded HTML loader (bounded-html.ts).
 *   - byte-identical to cheerio's `load(html)` + `$.html()` on honest input (the golden corpus and synthetic samples
 *     of every tree-construction quirk), also after the formatters' fragment parses;
 *   - each cap (elements, depth, characters) refuses at exactly its limit, with its detail;
 *   - fragment parses made through `$` charge the same budget, and the depth counter starts over for each parse;
 *   - every node's parent/prev/next agree with its parent's children (serialization reads no sibling link).
 */

const FIXTURES = path.join(__dirname, '__fixtures__', 'import-golden');

function fixtureHtml(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (name.endsWith('.html')) out.push([path.relative(FIXTURES, abs), readFileSync(abs, 'utf8')]);
    }
  };
  walk(FIXTURES);
  // The HTML each zip page's formatter saw (the attachment pass's output), from the captured stages.
  for (const name of ['zip-generic', 'zip-notion', 'zip-notion-wrapped']) {
    const stages = JSON.parse(readFileSync(path.join(FIXTURES, 'expected', `${name}.stages.json`), 'utf8'));
    for (const s of stages) out.push([`${name}:${s.filePath}:attachments`, s.attachments.html]);
  }
  return out;
}

const SYNTHETIC: Array<[string, string]> = [
  ['misnested formatting', '<p><b>one <i>two</b> three</i> four</p><b><p>x</b>y</p>'],
  ['adoption agency', '<a href="1">a<div>b<a href="2">c</a>d</div>e</a><b>1<p>2</b>3</p>'],
  ['formatting reconstruction', '<b class="x"><i>t<p>one<p>two<p>three'],
  ['noah ark', '<b><b><b><b><b>deep</b></b></b></b></b><p>x</p>'],
  ['foster parenting', '<table>text<tr><td>a</td></tr>more<b>bold</b></table><table><tr>x<td>y</table>'],
  ['table quirks', '<table><caption>c</caption><colgroup><col span="2"></colgroup><tbody><tr><th>h<td>d</table>'],
  ['template', '<template><tr><td>cell</td></tr></template><template></template><p>after</p>'],
  ['svg and math', '<svg viewBox="0 0 1 1"><foreignObject><p>html</p></foreignObject><title>t</title><path d="M0"/></svg><math><mi>x</mi><annotation-xml encoding="text/html"><b>b</b></annotation-xml></math>'],
  ['entities', '<p title="a&amp;b &quot;q&quot; &copy=1 &notin; &#x26;">&lt;tag&gt; &amp; &nbsp; &notit; &#128512; &bogus;</p>'],
  ['raw text', '<script>if (a < b) { x = "</p>"; }</script><style>p > a { color: red }</style><textarea><b>x</b></textarea><title>&amp;</title><noscript><p>n</p></noscript>'],
  ['comments and doctype', '<!DOCTYPE html><!-- c --><html lang="en"><head><meta charset="utf-8"></head><body><!-- b --><p>x</p></body></html><!-- after -->'],
  ['duplicate html and body attributes', '<html a="1"><body b="1"><p>x</p><html a="2" c="3"><body b="2" d="4"></body></html>'],
  ['select and lists', '<select><option>a<option>b<optgroup><option>c</select><ul><li>1<li>2<ol><li>3</ol></ul><dl><dt>t<dd>d</dl>'],
  ['nul and newlines', 'a\u0000b\r\nc\rd<p title="x\r\ny">e</p>'],
  ['plaintext', '<p>before</p><plaintext><b>not a tag</b>'],
  ['frameset-ish', '<frameset><frame src="x"></frameset>'],
  ['links and embeds', '<p><a href="https://www.youtube.com/watch?v=abc">yt</a> <a href="docs/A%20B.md">doc</a></p><iframe src="https://example.com/x?a=1&amp;b=2"></iframe>'],
  ['literal documentmock', '<documentmock a="1">x<p>y</p></documentmock><template><documentmock>t</documentmock></template><table><documentmock>f</documentmock><tr><td>c</td></tr></table><svg><documentmock/></svg>'],
  ['notion-like', '<header><div class="page-header-icon"><span class="icon">🚀</span></div></header><div class="column-list"><div class="column"><p>a</p></div><div class="column"><p>b</p></div></div><ul class="to-do-list"><li><div class="checkbox checkbox-on"></div><span class="to-do-children-checked">done</span></li></ul><figure class="equation"><annotation encoding="application/x-tex">x^2</annotation></figure>'],
];

const catchErr = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
};

describe('loadImportHtml: byte-identical to cheerio load (wiki-v2 issue 1032)', () => {
  const corpus = [...fixtureHtml(), ...SYNTHETIC];

  it('has a corpus', () => {
    expect(corpus.length).toBeGreaterThan(40);
  });

  it.each(corpus)('%s: the document', (_name, html) => {
    expect(loadImportHtml(html).html()).toBe(load(html).html());
  });

  it.each(corpus)('%s: after normalizeImportHtml (fragment parses through $)', (_name, html) => {
    const plain = load(html);
    normalizeImportHtml(plain, plain.root());
    const bounded = loadImportHtml(html);
    normalizeImportHtml(bounded, bounded.root());
    expect(bounded.html()).toBe(plain.html());
  });
});

/** Parser inputs that move nodes: adoption agency (detach + re-append) and foster parenting (insert before). */
const RELINKING: Array<[string, string]> = [
  ['adoption agency: formatting closed inside a block', '<b><p>x</b>y</p>'],
  ['adoption agency: a link around a block', '<a><div>..</a>'],
  ['adoption agency: a furthest block with several children', '<b><p>one<i>two</i><!--c-->three</b>tail</p>'],
  ['adoption agency: elements between, more than one round', '<b><i><div><p>1</b>2</i>3'],
  ['adoption agency inside a table', '<table><b><div>x</b>y</table>'],
  ['foster parenting', '<div><table>text<tr><td>a</td></tr>more<b>bold</b>x<!--c--></table>tail</div>'],
];

/** Each parent/prev/next link that disagrees, by index, with the `children` array holding the node. */
function brokenLinks(node: AnyNode, at = ''): string[] {
  if (!('children' in node)) return [];
  return node.children.flatMap((child, i) => {
    const where = `${at}/${i}:${'name' in child ? child.name : child.type}`;
    const broken: string[] = [];
    if (child.parent !== node) broken.push(`${where} parent`);
    if (child.prev !== (node.children[i - 1] ?? null)) broken.push(`${where} prev`);
    if (child.next !== (node.children[i + 1] ?? null)) broken.push(`${where} next`);
    return broken.concat(brokenLinks(child, where));
  });
}

describe('loadImportHtml: tree links (wiki-v2 issue 1280)', () => {
  it('the walk reports a wrong link below the root', () => {
    const $ = load('<p><i>1</i><i>2</i></p>');
    $('i')[1].prev = null;
    expect(brokenLinks($.root()[0])).toEqual(['/0:html/1:body/0:p/1:i prev']);
  });

  it.each([...fixtureHtml(), ...SYNTHETIC, ...RELINKING])('%s: parent, prev and next match children', (_name, html) => {
    const $ = loadImportHtml(html);
    expect(brokenLinks($.root()[0])).toEqual([]);
    expect($.html()).toBe(load(html).html());
  });

  // The adoption agency detaches last children, so it never reaches the adapter's `indexOf` fallback. A `<frameset>`
  // replacing a `<body>` that a comment follows does: <body> is the middle one of head, body, comment.
  it('detaching a middle child relinks its neighbours', () => {
    const html = '</body><!--c--><frameset></frameset>';
    const $ = loadImportHtml(html);
    expect(brokenLinks($.root()[0])).toEqual([]);
    expect($('html').contents().toArray().map((n) => ('name' in n ? n.name : n.type))).toEqual([
      'head',
      'comment',
      'frameset',
    ]);
  });
});

describe('loadImportHtml: caps (wiki-v2 issue 1032)', () => {
  it('the limits are the documented numbers', () => {
    expect(IMPORT_HTML_LIMITS).toEqual({ maxElements: 200_000, maxDepth: 512, maxChars: 16 * 1024 * 1024 });
  });

  it('elements: exactly 200,000 load, one more is refused (html, head, body count)', () => {
    const $ = loadImportHtml('<br>'.repeat(200_000 - 3));
    expect(importHtmlBudget($)!.elements).toBe(200_000);
    const err = catchErr(() => loadImportHtml('<br>'.repeat(200_000 - 2)));
    expect(err).toBeInstanceOf(ImportBoundError); // a plain error in the child; the engine answers it 422
    expect(importHtmlBoundDetail(err)).toBe('nodes');
    expect((err as { getStatus?: unknown }).getStatus).toBeUndefined(); // not an HTTP exception: the child loads no Nest
  });

  it('elements: reconstructed formatting elements are charged', () => {
    // 50 distinct <b> inside a <p>; each new <p> closes them, and its text reconstructs all 50.
    let html = '<p>';
    for (let i = 0; i < 50; i++) html += `<b data-i="${i}">`;
    html += '<p>x'.repeat(100);
    const $ = loadImportHtml(html);
    expect(importHtmlBudget($)!.elements).toBeGreaterThan(50 * 100);
    expect($.html()).toBe(load(html).html());
  });

  it('elements: a bare <template> is charged, a fragment parse scaffolding is not', () => {
    const $ = loadImportHtml('<template></template><template></template>');
    expect(importHtmlBudget($)!.elements).toBe(3 + 2);
    const before = importHtmlBudget($)!.elements;
    $('<div>');
    $('<template></template>');
    $('<p><b>x</b></p>');
    expect(importHtmlBudget($)!.elements - before).toBe(1 + 1 + 2);
    expect(importHtmlBudget($)!.fragmentParses).toBe(3);
  });

  it('depth: 512 open elements load, 513 are refused (html and body count)', () => {
    const $ = loadImportHtml('<div>'.repeat(510));
    expect(importHtmlBudget($)!.maxDepthSeen).toBe(512);
    expect(importHtmlBoundDetail(catchErr(() => loadImportHtml('<div>'.repeat(511))))).toBe('depth');
  });

  it('depth: 190k nested <div> (inside the byte and tag caps) is refused fast', () => {
    const html = '<div>'.repeat(190_000);
    const started = performance.now();
    const err = catchErr(() => loadImportHtml(html));
    const ms = performance.now() - started;
    expect(importHtmlBoundDetail(err)).toBe('depth');
    expect(ms).toBeLessThan(1000); // upstream's unbounded parse of this took ~100 s
  });

  it('formatting reconstruction b=p=2000 is refused fast', () => {
    let deep = '<p>';
    for (let i = 0; i < 2000; i++) deep += `<b data-i="${i}">`;
    deep += '<p>x'.repeat(2000);
    let wide = '<p>';
    for (let i = 0; i < 400; i++) wide += `<b data-i="${i}">`;
    wide += '<p>x'.repeat(2000); // 400 × 2000 reconstructed elements
    for (const [html, detail] of [
      [deep, 'depth'],
      [wide, 'nodes'],
    ] as const) {
      const started = performance.now();
      const err = catchErr(() => loadImportHtml(html));
      expect(importHtmlBoundDetail(err)).toBe(detail);
      expect(performance.now() - started).toBeLessThan(2000); // upstream exceeded the memory limit
    }
  });

  it('foster parenting stays linear (the reference is found from the end) and byte-identical', () => {
    const small = '<div><table>' + 'x<b>y</b>'.repeat(500) + '<tr><td>c</td></tr></table>tail</div>';
    expect(loadImportHtml(small).html()).toBe(load(small).html());
    const html = '<div><table>' + 'x<b></b>'.repeat(100_000) + '</table></div>';
    const started = performance.now();
    loadImportHtml(html);
    expect(performance.now() - started).toBeLessThan(2000); // upstream's adapter: ~5 s (indexOf from the front)
  });

  it('adoption agency detaches from the end in O(1) and stays byte-identical', () => {
    const small = '<a href="1">a<div>b<a href="2">c</a><!--c--><b>d</b><!---->e</div>f</a><b>1<p>2</b>3</p>';
    expect(loadImportHtml(small).html()).toBe(load(small).html());
    const html = '<a><div>' + '<!---->'.repeat(300_000) + '</a>';
    const started = performance.now();
    loadImportHtml(html);
    expect(performance.now() - started).toBeLessThan(2000); // upstream's adapter: ~7.7 s (indexOf from the front)
  });

  it('chars: text, comments and attributes are charged; past 16 Mi is refused', () => {
    const $ = loadImportHtml('<p title="abc">hello</p><!--12345-->');
    expect(importHtmlBudget($)!.chars).toBe('title'.length + 'abc'.length + 'hello'.length + '12345'.length);
    const max = IMPORT_HTML_LIMITS.maxChars;
    expect(() => loadImportHtml('x'.repeat(max))).not.toThrow();
    expect(importHtmlBoundDetail(catchErr(() => loadImportHtml('x'.repeat(max + 1))))).toBe('chars');
    expect(importHtmlBoundDetail(catchErr(() => loadImportHtml(`<a href="${'h'.repeat(max)}">x</a>`)))).toBe('chars');
    expect(importHtmlBoundDetail(catchErr(() => loadImportHtml(`<!--${'c'.repeat(max + 1)}-->`)))).toBe('chars');
  });

  it('chars: attributes adopted onto <html>/<body> are charged', () => {
    const $ = loadImportHtml('<p>x</p><body data-a="12345">');
    expect(importHtmlBudget($)!.chars).toBe(1 + 'data-a'.length + 5);
  });
});

describe('loadImportHtml: fragment parses share the budget (wiki-v2 issue 1032)', () => {
  it('$(html), replaceWith, before, append, html(str) all charge the document budget', () => {
    const $ = loadImportHtml('<p id="a">x</p>', { maxElements: 3 + 1 + 5 });
    const b = () => importHtmlBudget($)!.elements;
    expect(b()).toBe(4);
    $('<i>');
    expect(b()).toBe(5);
    $('#a').append('<i>1</i>');
    expect(b()).toBe(6);
    $('#a').before('<i>2</i>');
    expect(b()).toBe(7);
    $('#a').html('<i>3</i>');
    expect(b()).toBe(8);
    $('#a').replaceWith('<i>4</i>');
    expect(b()).toBe(9);
    expect(importHtmlBoundDetail(catchErr(() => $('<i>')))).toBe('nodes');
  });

  it('the escaped-entity re-expansion is charged: markup decoded from attributes cannot grow the DOM past the cap', () => {
    // Each src decodes to markup; upstream re-parsed it through string building. Through $, every re-parse charges.
    const payload = '&quot;&gt;' + '&lt;b&gt;&lt;/b&gt;'.repeat(300);
    const html = `<iframe src="x${payload}"></iframe>`.repeat(1000);
    const $ = loadImportHtml(html);
    const err = catchErr(() => {
      $('iframe').each((_, el) => {
        $(el).replaceWith(`<div data-src="${$(el).attr('src')}"></div>`);
      });
    });
    expect(importHtmlBoundDetail(err)).toBe('nodes');
    expect(importHtmlBudget($)!.elements).toBe(IMPORT_HTML_LIMITS.maxElements + 1);
  });

  it('depth starts over for every fragment parse: 10,000 fragments never drift', () => {
    const $ = loadImportHtml('<p>x</p>', { maxDepth: 6 });
    for (let i = 0; i < 10_000; i++) $('<div><p><b>x</b></p></div>');
    // html (fake root) + div + p + b = 4 open at the deepest.
    expect(importHtmlBudget($)!.maxDepthSeen).toBe(4);
    expect(importHtmlBudget($)!.depth).toBeLessThanOrEqual(4);
    expect(importHtmlBudget($)!.fragmentParses).toBe(10_000);
  });

  it('depth is still enforced inside a fragment parse', () => {
    const $ = loadImportHtml('<p>x</p>', { maxDepth: 20 });
    expect(() => $('<div>'.repeat(19))).not.toThrow();
    expect(importHtmlBoundDetail(catchErr(() => $('<div>'.repeat(20))))).toBe('depth');
  });

  it('the budget belongs to one document: another load starts at zero', () => {
    const a = loadImportHtml('<p>x</p>');
    for (let i = 0; i < 100; i++) a('<i>');
    const b = loadImportHtml('<p>x</p>');
    expect(importHtmlBudget(b)!.elements).toBe(4);
    expect(importHtmlBudget(load('<p>x</p>'))).toBeUndefined();
  });
});

describe('loadImportHtml: a literal <documentmock> is an element like any other (wiki-v2 issue 1055)', () => {
  // parse5 names its fragment parse's root `documentmock` and never attaches it; one from the input is attached
  // right after it is created, so it is charged, and the depth carries on.
  it('depth carries on through it', () => {
    const html = '<div>'.repeat(400) + '<documentmock>' + '<div>'.repeat(400);
    expect(importHtmlBoundDetail(catchErr(() => loadImportHtml(html)))).toBe('depth');
  });

  it('it is charged as an element, with its attributes', () => {
    expect(importHtmlBoundDetail(catchErr(() => loadImportHtml('<documentmock></documentmock>'.repeat(50), { maxElements: 10 })))).toBe(
      'nodes',
    );
    const $ = loadImportHtml('<documentmock a="12345"></documentmock>');
    expect(importHtmlBudget($)!.elements).toBe(3 + 1);
    expect(importHtmlBudget($)!.chars).toBe(1 + 5);
    expect(importHtmlBudget($)!.fragmentParses).toBe(0);
  });

  it('a foster-parented one is charged too (inserted before the table)', () => {
    const $ = loadImportHtml('<table><documentmock></documentmock></table>');
    expect(importHtmlBudget($)!.elements).toBe(3 + 2);
    expect(importHtmlBoundDetail(catchErr(() => loadImportHtml('<table><documentmock></documentmock></table>', { maxElements: 4 })))).toBe(
      'nodes',
    );
  });

  it('a bare <template> before one is charged as well', () => {
    const $ = loadImportHtml('<template><documentmock></documentmock></template>');
    expect(importHtmlBudget($)!.elements).toBe(3 + 2);
  });

  it('inside a fragment parse: charged, depth carries on, and it is one fragment parse', () => {
    const $ = loadImportHtml('<p id="a">x</p>', { maxDepth: 20 });
    const before = importHtmlBudget($)!;
    const [elements, parses] = [before.elements, before.fragmentParses];
    $('#a').append('<documentmock></documentmock><i>1</i>');
    expect(importHtmlBudget($)!.elements - elements).toBe(2);
    expect(importHtmlBudget($)!.fragmentParses - parses).toBe(1);
    expect(importHtmlBoundDetail(catchErr(() => $('#a').append('<documentmock>' + '<div>'.repeat(30))))).toBe('depth');
    expect(importHtmlBudget($)!.fragmentParses - parses).toBe(2);
  });
});
