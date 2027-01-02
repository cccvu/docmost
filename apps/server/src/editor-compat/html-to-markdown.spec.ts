import { htmlToMarkdown } from '@docmost/editor-ext';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import * as ts from 'typescript';
import { jsonToHtml, jsonToMarkdown } from '../collaboration/collaboration.util';
import { sourceFiles } from '../authz/route-guard/ast-sink-scan';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';

/**
 * #699 — `htmlToMarkdownReleasingDom` is `htmlToMarkdown` without the leaked jsdom window. Fork-owned.
 * Output parity over the shapes the export produces, and the memory property with an anti-vacuity control.
 */

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
/**
 * Heap after a full GC, WITHOUT yielding to the event loop: an unclosed jsdom window is released only at a later
 * macrotask turn, and the export converts page after page with only microtask awaits in between (zipPages).
 */
function heapAfterGc(): number {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}

const MiB = 1024 * 1024;

const SNIPPETS: Record<string, string> = {
  headings: '<h1>Title</h1><h2>Sub <em>it</em></h2><h3>Three</h3>',
  marks: '<p><strong><em>bi</em></strong> <s>gone</s> <code>x = 1</code> <mark>hi</mark> <a href="https://e.org/a?b=1">link</a></p>',
  whitespace: '<p>  lots   of\n\n   space  </p><p>a<br>b<br/>c</p>',
  entities: '<p>&lt;tag&gt; &amp; &quot;q&quot; &#39;s&#39; [brackets] *stars* _under_ \\back</p>',
  lists: '<ul><li><p>one</p><ul><li><p>nested</p></li></ul></li><li><p>two</p></li></ul><ol start="3"><li><p>three</p></li><li><p>four</p></li></ol>',
  tasks:
    '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked></label><div><p>done</p></div></li>' +
    '<li data-type="taskItem" data-checked="false"><label><input type="checkbox"></label><div><p>todo</p></div></li></ul>',
  table:
    '<table><tbody><tr><th><p>H1</p></th><th><p>H2</p></th></tr><tr><td><p>a | pipe</p></td><td><p>b</p></td></tr></tbody></table>',
  code: '<pre><code class="language-typescript">const a = 1;\n  if (a) {\n    return `x`;\n  }</code></pre>',
  quote: '<blockquote><p>quoted</p><p>twice</p></blockquote><hr>',
  callout: '<div data-type="callout" data-callout-type="warning"><p>careful</p></div>',
  details: '<details><summary>More</summary><div data-type="detailsContent"><p>hidden</p></div></details>',
  math: '<p>inline <span data-type="mathInline" data-katex="true">x^2</span></p><div data-type="mathBlock" data-katex="true">E=mc^2</div>',
  media:
    '<img src="/api/files/0000/a b.png" alt="alt [x]" width="100"><video src="/api/files/v/clip.mp4"></video>' +
    '<iframe src="https://www.youtube.com/embed/x" data-type="embed"></iframe>',
};

/** A deterministic realistic page, through the real ProseMirror → HTML path the export uses. */
function realisticDoc(blocks: number, seed = 7): unknown {
  const words = 'the of and to in is that for it as was with be by on not this are or from at which but have an they'.split(' ');
  let s = seed;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const w = () => words[Math.floor(rnd() * words.length)];
  const text = (n: number) => Array.from({ length: n }, w).join(' ');
  const para = () => ({
    type: 'paragraph',
    content: [
      { type: 'text', text: text(12) + ' ' },
      { type: 'text', text: text(2), marks: [{ type: 'bold' }] },
      { type: 'text', text: ' ' + text(6), marks: rnd() < 0.3 ? [{ type: 'link', attrs: { href: `https://e.org/${w()}` } }] : [] },
    ],
  });
  const content: unknown[] = [];
  for (let i = 0; i < blocks; i++) {
    // One line: the Node string path (no DOMParser) collapses a block formula's line breaks, the node path keeps them.
    if (i % 50 === 25) content.push({ type: 'mathBlock', attrs: { text: String.raw`\frac{a}{b} + x^2` } });
    const r = rnd();
    if (r < 0.6) content.push(para());
    else if (r < 0.75) content.push({ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: text(4) }] });
    else if (r < 0.9) content.push({ type: 'bulletList', content: [1, 2, 3].map(() => ({ type: 'listItem', content: [para()] })) });
    else
      content.push({
        type: 'table',
        content: [1, 2].map(() => ({ type: 'tableRow', content: [1, 2, 3].map(() => ({ type: 'tableCell', content: [para()] })) })),
      });
  }
  return { type: 'doc', content };
}

describe('htmlToMarkdownReleasingDom (#699)', () => {
  // The upstream controls' unclosed windows stay alive until the event loop turns: release them between tests, so
  // one test's controls never count against the next test's heap.
  afterEach(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    gc();
  });

  it.each(Object.entries(SNIPPETS))('same Markdown as htmlToMarkdown: %s', (_name, html) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(htmlToMarkdown(html));
  });

  it('same Markdown as htmlToMarkdown on realistic pages from the real ProseMirror → HTML path', () => {
    for (const seed of [1, 2, 3]) {
      const html = jsonToHtml(realisticDoc(200, seed));
      expect(htmlToMarkdownReleasingDom(html)).toBe(htmlToMarkdown(html));
    }
  });

  // Block math takes the `keepMathBlockSource` pre-pass, which clones the root before Turndown does.
  it.each([
    ['<p>a <strong>b</strong></p>', 'a **b**'],
    ['<p>p</p><div data-type="mathBlock" data-katex="true">a + b % comment\n+ c</div>', 'p\n\n$$\na + b % comment\n+ c\n$$'],
  ])('hands Turndown a root whose clone is itself, so the conversion never holds a second copy of the DOM: %j', (html, markdown) => {
    // The exact Turndown editor-ext loads (the helper resolves jsdom through the same path).
    const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
    const Turndown = fromEditorExt('@joplin/turndown') as { prototype: { turndown: (input: unknown) => string } };
    const seen: unknown[] = [];
    // #716 M10: how Turndown calls the root's clone, counted on the very node it is handed (before it can clone it).
    const clones: Array<boolean | undefined> = [];
    const real = Turndown.prototype.turndown;
    const spy = jest.spyOn(Turndown.prototype, 'turndown').mockImplementation(function (this: unknown, input: unknown) {
      seen.push(input);
      if (input && typeof input === 'object') {
        const node = input as { cloneNode: (deep?: boolean) => unknown };
        const override = node.cloneNode;
        node.cloneNode = (deep?: boolean) => {
          clones.push(deep);
          return override.call(node, deep);
        };
      }
      return real.call(this, input);
    });
    try {
      expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
    } finally {
      spy.mockRestore();
    }
    const root = seen[0] as { cloneNode(deep: boolean): unknown; nodeType: number };
    expect(typeof root).toBe('object'); // a node, not a string (RootNode clones a node it is given)
    expect(root.nodeType).toBe(1);
    // Turndown 4.0.82's RootNode clones its input exactly once, deep: the override is what it reaches. A bump that
    // stops cloning (the override dead) or clones another way turns this red.
    expect(clones).toEqual([true]);
    expect(root.cloneNode(true)).toBe(root); // the override: the clone IS the root
    // Control (#716 M10): a plain element from the same jsdom (resolved through the same chain as the helper) clones
    // to a NEW node, so the line above tests the override, not jsdom.
    const fromTurndown = createRequire(fromEditorExt.resolve('@joplin/turndown/package.json'));
    const { JSDOM } = fromTurndown('jsdom') as {
      JSDOM: new (html: string) => { window: { document: { getElementById(id: string): { cloneNode(deep: boolean): unknown } }; close(): void } };
    };
    const dom = new JSDOM('<div id="plain"><p>x</p></div>');
    try {
      const plain = dom.window.document.getElementById('plain');
      expect(plain.cloneNode(true)).not.toBe(plain);
    } finally {
      dom.window.close();
    }
  });

  it('keeps no DOM after it returns, where htmlToMarkdown keeps one per call until the event loop turns (control)', () => {
    const html = jsonToHtml(realisticDoc(1500)); // ~0.3 MiB of HTML
    const runs = 4;
    expect(html.length).toBeGreaterThan(MiB / 5);

    let before = heapAfterGc();
    for (let i = 0; i < runs; i++) htmlToMarkdownReleasingDom(html);
    const ours = heapAfterGc() - before;

    before = heapAfterGc();
    for (let i = 0; i < runs; i++) htmlToMarkdown(html);
    const upstream = heapAfterGc() - before;

    console.log(
      `#699 markdown: ${runs} × ${(html.length / MiB).toFixed(2)} MiB HTML — retained ${(ours / MiB).toFixed(1)} MiB ` +
        `(releasing) vs ${(upstream / MiB).toFixed(1)} MiB (htmlToMarkdown)`,
    );
    expect(upstream).toBeGreaterThan(runs * html.length * 20); // the leak this replaces: ~150× the HTML per call
    expect(ours).toBeLessThan(upstream / 10);
  }, 120_000);

  it('jsonToMarkdown (page info/update/create in markdown, the MCP reads) is byte-identical to upstream', () => {
    for (const seed of [4, 5]) {
      const doc = realisticDoc(150, seed);
      expect(jsonToMarkdown(doc)).toBe(htmlToMarkdown(jsonToHtml(doc)));
    }
  });

  it('jsonToMarkdown keeps no DOM after it returns (seam #61), where the upstream composition keeps one per call', () => {
    const doc = realisticDoc(1500, 9);
    const html = jsonToHtml(doc);
    const runs = 4;

    let before = heapAfterGc();
    for (let i = 0; i < runs; i++) jsonToMarkdown(doc);
    const ours = heapAfterGc() - before;

    before = heapAfterGc();
    for (let i = 0; i < runs; i++) htmlToMarkdown(jsonToHtml(doc));
    const upstream = heapAfterGc() - before;

    console.log(
      `#699 jsonToMarkdown: ${runs} × ${(html.length / MiB).toFixed(2)} MiB HTML — retained ${(ours / MiB).toFixed(1)} MiB ` +
        `vs ${(upstream / MiB).toFixed(1)} MiB (upstream composition)`,
    );
    expect(upstream).toBeGreaterThan(runs * html.length * 20);
    expect(ours).toBeLessThan(upstream / 10);
  }, 120_000);

  it('no server code calls editor-ext htmlToMarkdown except this helper (every path releases its DOM)', () => {
    const SRC = join(__dirname, '..');
    const offenders: string[] = [];
    for (const full of sourceFiles(SRC)) {
      const rel = full.slice(SRC.length + 1).split('\\').join('/');
      const sf = ts.createSourceFile(rel, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node): void => {
        // a named import of htmlToMarkdown, or a property access `x.htmlToMarkdown`, from anywhere
        if (ts.isImportSpecifier(n) && (n.propertyName ?? n.name).text === 'htmlToMarkdown') offenders.push(`${rel}: import`);
        if (ts.isPropertyAccessExpression(n) && n.name.text === 'htmlToMarkdown') offenders.push(`${rel}: ${n.getText(sf)}`);
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    // The DOM-growth testkit converts its own jsdom DOM and closes that window when it returns.
    expect(offenders).toEqual([
      'editor-compat/html-to-markdown.ts: import',
      'editor-compat/markdown-dom-growth.testkit.ts: import',
    ]);
  });
});
