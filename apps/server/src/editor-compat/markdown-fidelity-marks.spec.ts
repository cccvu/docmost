/**
 * CCC #145 — Markdown round-trip fidelity: marks. Fork-owned.
 * Split from markdown-fidelity.spec.ts by area so no single file holds a jest worker near its heap limit; put new
 * specs in their own file.
 *
 * These pin, through the real server paths (`jsonToMarkdown`, `htmlToJson`), that:
 *  - `==text==` reads back as a highlight, and ordinary `==` in text and code does not;
 *  - underline stays lossy on Markdown (ADR 0012 §4).
 *
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import { createRequire } from 'node:module';
import { htmlToMarkdown, markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string; marks?: Json[] };

const text = (t: string, marks?: Json[]): Json => (marks ? { type: 'text', text: t, marks } : { type: 'text', text: t });
const para = (...content: Json[]): Json => ({ type: 'paragraph', content });
const doc = (...content: Json[]): Json => ({ type: 'doc', content });
const md = (markdown: string): string => markdownToHtml(markdown) as string;

/** Every node of a type in a ProseMirror JSON tree. */
function findAll(node: Json, type: string, out: Json[] = []): Json[] {
  if (node.type === type) out.push(node);
  for (const child of node.content ?? []) findAll(child, type, out);
  return out;
}

describe('==highlight== re-import (#145)', () => {
  it.each([
    ['==hi==', '<mark>hi</mark>'],
    ['say ==hi== there', 'say <mark>hi</mark> there'],
    ['(==hi==)', '(<mark>hi</mark>)'],
    ['==two words==', '<mark>two words</mark>'],
    ['==**b** [l](https://e.org/x)==', '<mark><strong>b</strong> <a href="https://e.org/x">l</a></mark>'],
    ['**==b==**', '<strong><mark>b</mark></strong>'],
    ['==a `b==` c==', '<mark>a <code>b==</code> c</mark>'],
    ['==x== and ==y==', '<mark>x</mark> and <mark>y</mark>'],
    ['==a \\== b==', '<mark>a == b</mark>'], // an escaped `==` does not close
    ['==a`==`` b', '<mark>a`</mark>`` b'], // a longer backtick run does not close a shorter one
    ['==a ==b==', '==a <mark>b</mark>'], // the closer search stops at the next opener
  ])('%s highlights', (input, html) => {
    expect(md(input)).toBe(`<p>${html}</p>\n`);
  });

  it('inside a table cell', () => {
    expect(md('| h |\n| --- |\n| ==z== |')).toContain('<td><mark>z</mark></td>');
  });

  it.each([
    'a == b',
    'if a==b and c==d',
    'a==b==',
    'foo==bar==baz',
    '==x==y',
    '== x ==',
    '==x ==',
    '===',
    '====',
    'a === b === c',
    '===x===',
    '==x===',
    '\\==x==',
    '`a==b==c`',
    '`==x==`',
    '```\n==x==\n```',
    'para\n\n    ==x== indented code',
  ])('%j does not highlight', (input) => {
    expect(md(input)).not.toContain('<mark');
  });

  // #756: a code span's closing backtick runs are found by one forward scan per inline run, shared by every opener in
  // it, so the characters scanned for backticks never exceed the text's length. A scan to the end of the text per
  // opener costs O(L^1.5) (321 KB: ~2.2 s against stock marked's ~80 ms). Counted, not timed.
  describe('backtick runs are scanned once per inline run (#756)', () => {
    const highlightModule = createRequire(require.resolve('@docmost/editor-ext'))('./lib/ccc/markdown/highlight.marked') as {
      BacktickRuns: { prototype: { scanRun(src: string): number } };
    };
    const scannedWhile = (convert: () => string): { html: string; scanned: number } => {
      const real = highlightModule.BacktickRuns.prototype.scanRun;
      let scanned = 0;
      const spy = jest.spyOn(highlightModule.BacktickRuns.prototype, 'scanRun').mockImplementation(function (this: unknown, src: string) {
        const n = real.call(this, src);
        scanned += n;
        return n;
      });
      try {
        return { html: convert(), scanned };
      } finally {
        spy.mockRestore();
      }
    };
    const runs = (from: number, unit: (n: number) => string): string =>
      Array.from({ length: from }, (_, i) => unit(from - i)).join('');

    it.each([
      ['one opener, then runs of strictly shrinking length', '==a' + runs(300, (n) => '`'.repeat(n) + 'x')],
      ['an opener before each run, shrinking', runs(300, (n) => '==a ' + '`'.repeat(n) + ' ')],
    ])('%s: at most one pass over the text', (_name, input) => {
      const { html, scanned } = scannedWhile(() => md(input));
      expect(scanned).toBeGreaterThan(0); // the shared scan really ran (anti-vacuity)
      expect(scanned).toBeLessThanOrEqual(input.length);
      expect(html).not.toContain('<mark');
    });

    it('still matches a closing run of exactly the same length, past shorter and longer ones', () => {
      expect(md('==a `b`` ``` c` d==')).toBe('<p><mark>a <code>b`` ``` c</code> d</mark></p>\n');
      expect(md('==a ``b` ``` c`` d==')).toBe('<p><mark>a <code>b` ``` c</code> d</mark></p>\n');
    });
  });

  it('round-trips through the real paths; the colour is lossy (ADR 0012 §4)', () => {
    const colored = doc(para(text('a '), text('hi', [{ type: 'highlight', attrs: { color: '#ffd43b' } }]), text(' b')));
    const markdown = jsonToMarkdown(colored);
    expect(markdown).toBe('a ==hi== b');
    const back = htmlToJson(md(markdown)) as Json;
    const hi = findAll(back, 'text').find((t) => t.text === 'hi');
    expect(hi?.marks?.map((m) => m.type)).toEqual(['highlight']);
    expect(hi?.marks?.[0].attrs?.color || null).toBeNull(); // no colour comes back (null or '')
  });
});

describe('underline stays lossy on Markdown (ADR 0012 §4, owner decision #145)', () => {
  it('<u>x</u> exports as plain x — no HTML-in-Markdown', () => {
    expect(htmlToMarkdown('<p><u>x</u></p>')).toBe('x');
    const markdown = jsonToMarkdown(doc(para(text('under', [{ type: 'underline' }]))));
    expect(markdown).toBe('under');
    expect(markdown).not.toContain('<u>');
  });
});
